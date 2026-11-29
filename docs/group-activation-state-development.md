# 群内机器人激活态（Activation State）开发文档

> 版本：v1.2（工程实现与自动化验收版）
> 日期：2026-11-28
> 适用仓库：`anthys`（钉钉智能体）
> 读者：研发、测试、运维、群管理员
> 范围声明：**代码、数据库迁移、控制台和自动化测试已实现；本轮不提交、不部署、不发送真实群消息。**
> 结论一句话：**可行并已实现。在现有 DWS 全量群消息链路上增加“群级激活态（5 分钟滑动窗口）+ LLM 指向判官（无关键词规则）”，@ 机器人或机器人每次成功回复都会刷新激活态；激活态内由模型自主判断非 @ 消息是否在对机器人说话并决定是否回复。判官默认复用 `proactiveModel`、关闭原生思考。功能默认关闭、按群开启；答疑模式生效时完全绕过激活态；非定向/低置信/异常时原样回退现有旁听漏斗。工程守卫提供跨来源原子去重、处理状态机、单群回复锁、owner-aware 释放、提交前策略复核、判官熔断、回复预算、影子模式和共享状态写锁。**

---

## 0. 可行性结论与边界

### 0.1 为什么可行

1. **非 @ 群消息已经能收到。** 机器人 Stream 回调只推 @ 消息，但仓库已接 DWS 个人事件 `user_im_message_receive_group_all`，能拿到群内全部非 @ 消息（[DwsGroupMessageListener.ts:227-231](../src/bystander/DwsGroupMessageListener.ts#L227)）。激活态不需要平台新增能力，只需要在现有入站编排里加一层状态与判定。
2. **“是否在对机器人说”可以交给模型。** 现有旁听 L2 判官已经证明“小模型 + JSON 分类 + 低温度”在这条链路上可用（[BystanderTriageEngine.ts:283-374](../src/bystander/BystanderTriageEngine.ts#L283)）。激活态判官复用同一调用模式，但 prompt 改为“指向/是否需要回复”，而不是“是否值得插话”。
3. **便宜/快模型已有角色位。** 旁听、调查、摘要、事实抽取都用 `runtimes.proactiveModel`（[memoryAndBystander.ts:218-237](../src/bootstrap/memoryAndBystander.ts#L218)）。激活态判官默认复用该角色，不新增供应商配置。
4. **快判路径已经存在，MVP 无需改模型层。** 现有旁听 L2 判官已经使用 `proactiveModel + enableNativeReasoning:false + temperature:0`（[BystanderTriageEngine.ts:323-332](../src/bystander/BystanderTriageEngine.ts#L323)）。激活态判官直接复用同一契约，减少回归面并缩短开发周期；只有灰测证明“关闭思考”漏判偏高时，才在 P3 增加可选 `thinking?: ThinkingMode` 按次 `low` 覆盖。
5. **回复点名有现成路径。** 群卡片原生 `atUserIds` 只认真实 `staffId`（[CardStreamer.ts:976-1011](../src/dingtalk/CardStreamer.ts#L976)）；白名单已有 `openId → staffId` 解析（[WhitelistService.ts:115-168](../src/whitelist/WhitelistService.ts#L115)）。补一个只读 `resolveStaffId`，就能给激活态回复设置 `cardDeliverUserId` 与 `@昵称` 前缀。

### 0.2 平台限制与绕法

| 限制 | 事实 | 绕法 |
| --- | --- | --- |
| 机器人回调拿不到非 @ 群消息 | Stream 只推 @ | 复用 DWS 全量群事件 |
| DWS 群事件没有 `staffId`、没有群内 @ 列表 | 只有 `sender_open_dingtalk_id`、正文、可选 `quoted_message` | 判官用正文/上下文语义判断指向；回复 @ 用白名单解析 staffId，解析不到降级文本 @昵称 |
| 平台没有“会话归属/激活态”字段 | 无原生 thread | 自研群级激活态，TTL 滑动刷新 |
| 卡片 API 只回传 `outTrackId` | 不保证群消息 ID | 激活态不依赖引用消息 ID；引用可作为后续增强，不是 MVP 必需 |
| 当前没有按次 `medium`，MVP 也不新增模型契约 | 枚举为 `off/auto/low/high/max`（[core.ts:63](../src/types/core.ts#L63)），现有请求只能整体开关原生思考 | MVP 用 `proactiveModel + enableNativeReasoning:false`；P3 可选按次 `low`；不新增 `medium` |

### 0.3 不可破坏的现有行为（硬约束）

开发必须满足以下全部约束，测试与验收逐条覆盖：

1. **功能默认关闭。** `activationEnabled=false` 时，所有群消息处理路径与现网逐字节一致。
2. **答疑模式优先。** `isQaModeActive(policy)=true` 时，激活态**完全绕过**，现有 QA 判定、冷却（`QA_MODE_COOLDOWN_SECONDS=0`）、忙窗、防抢答、置信门全部不变。
3. **静音优先。** `bystanderEnabled=false` 或 `proactiveReplyEnabled=false`（含 `/mute`、紧急静音）时，激活态不产生任何回复。
4. **未命中原样回退，已命中不重复回退。** 判官输出“非定向 / 置信不足 / 异常 / 超时”时，**继续走现有 `memory.triage.evaluate`**；判官明确判定“定向但不需要回复”时结束激活判定，不再进入 triage，避免对感谢、附和或群内回答产生第二回复。
5. **命令、仅 @、单聊、定时任务不受影响。** 命令路由、`mentionOnly` 解析、单聊、群播报/后台任务通知保持原路径。
6. **转录缓冲一致。** 激活态若绕过 triage 直接回复，必须像 triage 一样把当前入站消息写入 `GroupTranscriptBuffer`（[BystanderTriageEngine.ts:438-439](../src/bystander/BystanderTriageEngine.ts#L438)），否则后续上下文缺条。
7. **现有调用方零改动。** MVP 不修改 `ChatCompletionRequest`、OpenAI/Anthropic 适配器；P3 若增加按次 `thinking`，该字段必须可选，不传时行为与现状一致。
8. **可一键回滚。** 关闭群策略或全局 env 即回到现有旁听/答疑；无需回滚数据库。

### 0.4 与上一版定向会话方案的关系

[docs/group-directed-session-design.md](group-directed-session-design.md) 讨论的是“成员级粘性会话 + 发言账本 + 多会话仲裁”的完整形态。本文按用户最新口径收敛为**群级激活态**：

- 不做 per-member session key，不做多会话 lane；
- 不做机器人发言账本（MVP 只在激活态里保存最近一次回复摘要/目标）；
- 不做引用硬绑定（DWS `quoted_message` 解析留作增强）；
- 判定完全交给 LLM，**不用关键词规则判断指向**；
- 保留“默认关闭、QA 优先、非定向回退、TTL/预算、回复点名”这些安全边界。

### 0.5 联网调研结论（2026-11-28）

结论：**没有找到可直接照搬、完整满足“钉钉 + 5 分钟滑动激活 + 非关键词 LLM 指向判断 + 不破坏 QA”的现成方案；但本功能不是从零开发。** 详细证据、复用边界和备选路线见[附录 C](#附录-c联网调研与复用边界2026-11-28)。

1. **钉钉标准机器人回调仍只覆盖 @/单聊。** 官方明确“用户 @ 群机器人或与机器人单聊时才推送”；本项目现有 DWS `user_im_message_receive_group_all` 全量群事件已经补上非 @ 输入，无需另建消息采集层。
2. **钉钉 AI PaaS 的“群消息感知触发”不是现有 Stream 机器人的通用事件 API。** 它是组织内 AI 助理的能力，官方示例以关键词匹配触发工作流技能，且有内部群、定制版、钉钉 7.6+、管理员拉群等限制；未核实到可调用本项目 ReAct 运行时或原生 5 分钟续接窗，不能作为 MVP 替代品。
3. **OpenClaw 的机制最接近，但只能借鉴语义。** 它支持未 @ 消息作为安静 `room_event`、由 Agent 显式调用 `message` 工具才可见回复、`NO_REPLY` 静默，以及 bot-created thread 免 @ 续接；其 ambient 文档当前支持 Discord/Slack/Telegram，未列钉钉，且没有本需求的 5 分钟 TTL。
4. **Slack / Teams 把“收到全量消息”和“判断是否对我说”分开。** Slack 的 `message.channels`、Teams 的 RSC 解决输入；assistant thread/proactive messaging 解决投递与状态，但都不原生提供本需求的 LLM addressee 判定和钉钉 5 分钟窗口。
5. **DDSD 研究支持联合上下文，但不支持“裸 prompt 二分类就够用”。** 未微调的 prompt-only 方案误唤醒很高；应把首轮明确 query、机器人回复、当前消息、发送人/引用元数据联合输入，并用离线回放校准阈值。本文 prompt 已采用联合上下文。

由此收敛：**保留自研的只有群级激活 registry、指向判官、QA/triage 编排、身份解析、策略/控制台/验收；复用现有 DWS、SharedState、TranscriptBuffer、模型调用、白名单、卡片与用量基础设施。**

---

## 1. 需求与验收口径

### 1.1 用户原话映射

| 用户要求 | 设计落点 |
| --- | --- |
| 每次 @ 机器人后，机器人具备激活状态（5 分钟） | `GroupActivationRegistry.touch(cid, source='at')`，TTL 默认 300s |
| 机器人每次回复或被 @ 后都处于激活状态 | `runTurn` / `runProactiveTurn` / `replyTo` 完成后 `touch(cid, source='reply')`，滑动续期 |
| 激活态内根据群内信息自主决定非 @ 消息是否提问机器人 | `ActivationJudge`：输入最近群聊 + 最近机器人回复 + 当前消息，LLM 语义判定 |
| 不能是关键词判断 | 判官 prompt 禁止关键词清单；只做结构性过滤（空正文/JSON 载荷/机器人自身消息），指向由模型判断 |
| 根据判断结果决定是否回复 | `directed && needsReply && confidence >= 阈值` → 定向回复；否则回退现有旁听 |
| 用便宜/快模型，或当前模型低/中思考强度 | MVP 默认 `proactiveModel + enableNativeReasoning:false`；可配 `default` 角色；P3 可选按次 `low`，不新增 `medium` |
| 不能影响现有功能（包括答疑模式） | §0.3 硬约束 + §3.3 非侵入矩阵 + §6 测试 |

### 1.2 功能边界

- **群级激活态**：同一群共享一个激活窗口；不区分“谁激活了机器人”。判官通过上下文区分当前消息在对谁说。
- **只处理群聊非 @ 消息**：单聊、@ 消息、命令、仅 @ 无正文、定时播报不进入激活态判定。
- **激活态是增量能力**：它让原本会被现有漏斗静默的“续接/追问/回答机器人”有机会被定向回复；不承诺取代现有旁听。
- **定向 ≠ 私聊**：回复仍发在群里，权限/记忆 audience 不放宽。

### 1.3 非功能要求

| 项 | 目标 |
| --- | --- |
| 定向回复延迟 | DWS settle 3s + 激活 debounce 1.5s + 判官模型；P50 首 token < 6s，P95 < 12s |
| 判官成本 | 仅激活窗口内非 @ 消息调用；关闭原生思考；用量计入后台 `worker:'activation'` |
| 误答率 | 测试群灰度期“不是问你/别插话”反馈 < 2% |
| 续接成功率 | TTL 内 intentional follow-up 被正确接住 > 85% |
| 可用性 | 判官异常/超时不丢消息，原样回退现有旁听 |
| 可观测 | 每次 touch/judge/reply/fallthrough 有日志与指标 |

---

## 2. 现有代码证据

| 主题 | 证据 | 对开发的影响 |
| --- | --- | --- |
| DWS 非 @ 入口 | [DwsGroupMessageListener.ts:516-523](../src/bystander/DwsGroupMessageListener.ts#L516) | settle 后与 Stream 共用业务 messageId 原子领取，再进入 `handleBystanderMessage` |
| DWS 消息字段 | [DwsGroupMessageListener.ts:204-225](../src/bystander/DwsGroupMessageListener.ts#L204) | `senderStaffId` 实为 openId；`cardDeliverUserId:''`；回复 @ 需解析 |
| 旁听入口 | [dingtalkIngress.ts:2061](../src/bootstrap/dingtalkIngress.ts#L2061) | 在 `getPolicy` 后、`triage.evaluate` 前插入激活态分支；回退 triage 前重读策略 |
| 现有 triage 写缓冲 | [BystanderTriageEngine.ts:438-439](../src/bystander/BystanderTriageEngine.ts#L438) | 激活态绕过 triage 时必须自行 append |
| L1 会过滤续接语 | [BystanderTriageEngine.ts:447-449](../src/bystander/BystanderTriageEngine.ts#L447) | 激活态判官在 triage 之前运行，不受 L1 关键词/短语过滤 |
| QA 冷却为 0 | [BystanderTriageEngine.ts:64](../src/bystander/BystanderTriageEngine.ts#L64) | QA 生效时绕过激活态，保持逐条作答 |
| 现有判官调用 | [BystanderTriageEngine.ts:323-332](../src/bystander/BystanderTriageEngine.ts#L323) | 复用 `collectContentStream` + `streamChat` JSON 模式 |
| 判官模型角色 | [memoryAndBystander.ts:218-223](../src/bootstrap/memoryAndBystander.ts#L218) | 激活态默认复用 `proactiveModel` |
| 主动回复不点名 | [dingtalkIngress.ts:1674](../src/bootstrap/dingtalkIngress.ts#L1674)；[Mentions.ts:8-16](../src/dingtalk/Mentions.ts#L8) | 激活态回复需显式传 `mention` 与 `cardDeliverUserId` |
| 卡片原生 @ | [CardStreamer.ts:331-332](../src/dingtalk/CardStreamer.ts#L331)、[976-1011](../src/dingtalk/CardStreamer.ts#L976) | 解析到 staffId 才能原生 @；否则文本 @昵称 |
| 现有快判契约 | [core.ts:402-418](../src/types/core.ts#L402)；[BystanderTriageEngine.ts:323-332](../src/bystander/BystanderTriageEngine.ts#L323) | MVP 用 `enableNativeReasoning:false`，模型层零改动 |
| 可选按次思考（P3） | [OpenAIChatModel.ts:79-100](../src/react/OpenAIChatModel.ts#L79)、[145-146](../src/react/OpenAIChatModel.ts#L145)；[AnthropicChatModel.ts:200-225](../src/react/AnthropicChatModel.ts#L200) | 仅灰测需要时增加可选 `request.thinking`；`low` 映射小 budget |
| 思考强度枚举 | [core.ts:63](../src/types/core.ts#L63)；[GroupModelRouteService.ts:9-15](../src/groups/GroupModelRouteService.ts#L9) | P3 用 `low/auto`，不新增 `medium` |
| 群策略契约 | [bystander-and-memory.ts:6-33](../src/types/bystander-and-memory.ts#L6) | 增加 activation 字段与 `isActivationEnabled` |
| 策略默认值 | [BystanderPolicyProvider.ts:47-61](../src/bystander/BystanderPolicyProvider.ts#L47)；[IConfigProvider.ts:31-42](../src/config/IConfigProvider.ts#L31) | 默认 `activationEnabled:false` |
| 策略持久化 | [memorySchema.ts:122-142](../src/db/memorySchema.ts#L122)；[DynamicConfigCenter.ts:713-771](../src/config/DynamicConfigCenter.ts#L713) | 仿 QA 模式 ADD COLUMN + update 分支 |
| openId 解析 | [WhitelistService.ts:115-168](../src/whitelist/WhitelistService.ts#L115) | 抽只读 `resolveStaffId`，不改准入 |
| 共享状态 TTL | [SharedStateStore.ts:15-29](../src/cluster/SharedStateStore.ts#L15)、[66-85](../src/cluster/SharedStateStore.ts#L66) | 激活态跨实例/重启恢复 |
| 群转录缓冲 | [GroupTranscriptBuffer.ts:112-140](../src/bystander/GroupTranscriptBuffer.ts#L112) | 判官上下文与一致性写入 |

---

## 3. 总体设计

### 3.1 激活态生命周期

```
                @ 机器人（Stream）
 idle ───────────────────────────────▶ active(expiresAt = now + 300s)
   ▲                                       │
   │                                       │ 机器人成功回复（@ 回答 / 旁听回答 / 激活回答）
   │                                       │ expiresAt = now + 300s（滑动）
   │                                       ▼
   │                                    active
   │                                       │
   │                                       │ 300s 内无 @ / 无回复
   │                                       ▼
   └──────────────────────────────────── expired
                                           │
                                           │ 新的 @ 或机器人回复
                                           ▼
                                         active
```

规则：

- **激活键**：`activation:<conversationId>`，群级，不区分成员。
- **TTL**：默认 300s，滑动续期；每次 `touch` 重写 `expiresAt`。
- **触发源**：
  - `at`：群内 @ 机器人（含仅 @ 无正文，只要进入 `handleIncoming` 且 `isAtBot`）。
  - `reply`：机器人在群内完成一次成功回复（`runTurn`、`runProactiveTurn`、`replyTo`）；未投递的后台转交/启动失败不续期。
  - 默认**不**因定时播报/全员通知/后台任务通知续期（`activationRefreshOnScheduled=false`），避免定时任务把激活态永久顶住；可配置打开。
- **失效**：TTL 到期、群策略关闭、mute、紧急静音。失效后不自动复活，需新的 `at/reply`。
- **状态内容**：最近一次回复摘要（截断 200 字）、目标昵称/staffId、最近 @ 发送人、回复计数。供判官上下文与回复点名使用，不做 per-member 会话。

### 3.2 判定流水线（优先级）

```
DWS 非 @ 群消息 → handleBystanderMessage
  │
  ├─ 补群名 / ensureConversation / 命令路由 ──────────────── 现有，不变
  │
  ├─ getPolicy(cid)
  │
  ├─ QA 生效？──────────────是──▶ 现有 triage.evaluate（QA 路径，完全不变）
  │
  ├─ 旁听/主动回复总开关关闭？─是──▶ 现有 triage.evaluate（会静默）
  │
  ├─ activationEnabled=false？─是──▶ 现有 triage.evaluate（完全不变）
  │
  ├─ 激活态 active？──────────否──▶ 现有 triage.evaluate（完全不变）
  │
  ├─ 结构性过滤（空正文/JSON/机器人自身）─命中──▶ 现有 triage.evaluate
  │
  ├─ ActivationJudge（LLM，proactiveModel + 关闭原生思考，短 debounce）
  │     │
  │     ├─ directed && needsReply && confidence ≥ 阈值
  │     │        │
  │     │        ├─ 解析 staffId（白名单只读）
  │     │        ├─ 写 GroupTranscriptBuffer（与 triage 对齐）
  │     │        ├─ runProactiveTurn(message, decision, { mention })
  │     │        ├─ touch(cid, source='reply')
  │     │        └─ return（不再跑现有 triage，避免双答）
  │     │
  │     ├─ 非定向 / 置信不足 / 异常 / 超时
  │     │        └─▶ 现有 triage.evaluate（原样回退，不吞消息）
  │     └─ directed && !needsReply
  │              └─▶ 结束激活判定，不进入 triage，避免第二回复
  │
  └─ 现有 triage.evaluate → PROACTIVE_REPLY / SILENT / silentInvestigation
```

要点：

- **QA 优先**是硬分支：只要 `isQaModeActive` 为真，激活态代码不执行。
- **非定向回退**是硬分支：判官判定非定向、低置信、异常或超时时回到现有漏斗；明确 `needsReply=false` 时结束激活判定，不再次进入 triage，避免“好的/谢谢”等消息产生第二回复。
- **定向回复**是唯一增量：只有模型明确判定“在对机器人说且需要回复”时才新增一条定向回答。
- **判官不做关键词判断**：不维护“继续/好的/第二个”词表；这些语义由模型结合上下文判断。结构性过滤只排除空正文、JSON 载荷、机器人自身消息（listener 已过滤）。

### 3.3 非侵入保证矩阵

| 场景 | 现有行为 | 开启激活态后 | 是否改变 |
| --- | --- | --- | --- |
| `activationEnabled=false` | 旁听/QA | 旁听/QA | 否 |
| QA 生效 | QA 逐条作答/闲聊沉默 | QA 逐条作答/闲聊沉默（激活绕过） | 否 |
| `/mute` / 紧急静音 | 静默 | 静默 | 否 |
| 非激活窗口 | 现有旁听 | 现有旁听 | 否 |
| 激活窗口 + 判官非定向 | 现有旁听 | 现有旁听（原样回退） | 否 |
| 激活窗口 + 判官异常/超时 | 现有旁听 | 现有旁听（原样回退） | 否 |
| 激活窗口 + 判官定向需回复 | 旁听可能答/可能静默 | **激活态定向回复并点名** | 是（功能本体，按群 opt-in） |
| 命令 / 仅 @ / 单聊 | 原路径 | 原路径 | 否 |
| 定时播报/后台通知 | 原路径 | 原路径（默认不续期） | 否 |
| 现有旁听主动回复 | 不点名 | 不点名（但会刷新激活态） | 否（回复形态不变） |

> 唯一的行为增量是“激活窗口内被模型判定为定向且需回复的非 @ 消息”。它本来就是本功能要新增的回复；除此之外，所有现有判定路径保持不变。

### 3.4 时序示例

```
A: @点仔 你好
bot: @A 你好……（touch at + touch reply，expiresAt=now+300s）

A: 昨天那个报错继续看下          ← 非 @，激活窗口内
judge: directed=true, needsReply=true, intent=follow_up, confidence=0.86
bot: @A 接着刚才的报错……（touch reply，续期）

B: 这个报错我也看到了            ← 非 @，激活窗口内
judge: directed=false, intent=side_chat
→ 回退现有 triage（大概率 SILENT）

A: 好的谢谢                      ← 非 @，激活窗口内
judge: directed=true, needsReply=false, intent=thanks
→ 结束激活判定，不进入 triage，不输出长卡片

（5 分钟无交互）
A: 再查下影响范围                ← 非 @，激活已过期
→ 现有 triage（不自动答）；A 再 @ 一次即可恢复
```

---

## 4. 详细实现

### 4.1 可选增强：模型思考强度按次覆盖（P3，非 MVP）

> **MVP 决策：跳过本节。** 激活态判官直接复用现有 L2 的 `proactiveModel + enableNativeReasoning:false + temperature:0` 契约，避免修改公共模型请求与两家适配器。只有灰测数据证明关闭思考导致续接漏判偏高时，才实施本节。

**可选目标**：让激活态判官用 `low` 思考强度，而现有所有调用方行为不变。

#### 4.1.1 契约

文件：[src/types/core.ts:402-410](../src/types/core.ts#L402)

```ts
export interface ChatCompletionRequest {
  messages: ChatMessage[];
  tools: ToolSchema[];
  toolChoice: 'auto' | 'none';
  temperature: number;
  enableNativeReasoning: boolean;
  maxTokens?: number;
  /** 按次覆盖角色默认思考强度；缺省时沿用 enableNativeReasoning / 角色配置 */
  thinking?: ThinkingMode;
}
```

- 可选字段，现有调用方不传，编译与运行均不受影响。
- `ThinkingMode` 复用现有枚举（`off/auto/low/high/max`），不新增 `medium`。

#### 4.1.2 OpenAI 兼容模型

文件：[src/react/OpenAIChatModel.ts:145-146](../src/react/OpenAIChatModel.ts#L145)

```ts
const thinking =
  request.thinking ??
  (request.enableNativeReasoning === false ? 'off' : this.thinking);
```

- `request.thinking` 优先；缺省时保持现状。
- `applyThinking`（[OpenAIChatModel.ts:79-100](../src/react/OpenAIChatModel.ts#L79)）已支持 deepseek/moonshot/zhipu 的 `reasoning_effort`。
- 对通用 `openai` 方言，若 `request.thinking` 显式传入 `low/high/max`，可补充 `body.reasoning_effort = thinking`（仅当按次覆盖存在时，避免改变现有角色配置行为）。若供应商不支持，回退为不发送该字段（等价 auto/off，保证快/省）。

#### 4.1.3 Anthropic 模型

文件：[src/react/AnthropicChatModel.ts:200-225](../src/react/AnthropicChatModel.ts#L200)

```ts
const mode =
  request.thinking ?? (request.enableNativeReasoning ? 'auto' : 'off');
const thinking = mode !== 'off';
const budgetCap =
  mode === 'low' ? 1_024 : (this.options.thinkingBudgetTokens ?? 2_048);
const thinkingBudget = Math.min(budgetCap, maxTokens - 1_024);
```

- `low` → 小 budget（1024）；`off` → 关闭；`auto/high/max` → 现有逻辑。
- 缺省 `request.thinking` 时与现状一致。

#### 4.1.4 实施门槛

只有同时满足以下条件才进入 P3：

- 至少完成一个测试群的离线回放与真实灰度；
- 关闭原生思考的 intentional follow-up 漏判稳定高于目标，且误答率不是主要瓶颈；
- 增加按次字段后，单测证明旧调用方请求体逐字段不变；
- 供应商确实支持 `reasoning_effort`/thinking budget，且额外延迟可接受。

否则不实施本节。MVP 判官调用见 §4.3.3。

### 4.2 GroupActivationRegistry（新文件）

文件：`src/bystander/GroupActivationRegistry.ts`

职责：群级激活态的读写、TTL、预算、共享态恢复。**不做关键词判断，不做意图分类。**

```ts
export interface GroupActivationState {
  conversationId: string;
  activatedAt: number;
  expiresAt: number;
  lastTrigger: 'at' | 'reply';
  lastReplyAt?: number;
  /** 最近一次机器人回复摘要，截断 200 字，供判官上下文 */
  lastReplySnippet?: string;
  lastTargetNick?: string;
  lastTargetStaffId?: string;
  lastAtSenderNick?: string;
  lastAtSenderStaffId?: string;
  /** 预算窗口内激活态回复计数 */
  replyCount: number;
  replyWindowStartedAt: number;
}

export interface ActivationTouchInput {
  source: 'at' | 'reply';
  senderNick?: string;
  senderStaffId?: string;
  replySnippet?: string;
  targetNick?: string;
  targetStaffId?: string;
}

export class GroupActivationRegistry {
  constructor(options: {
    sharedState?: SharedStateStore;
    ttlSeconds: number;
    maxReplies?: number;        // 0 = 不限
    replyWindowSeconds?: number;
    now?: () => number;
    logger?: ...;
  });

  /** @ 或机器人回复后调用；滑动续期 */
  touch(conversationId: string, input: ActivationTouchInput): Promise<void>;

  /** 当前是否处于激活窗口；过期返回 null */
  getActive(conversationId: string): Promise<GroupActivationState | null>;

  /** 预算检查：窗口内回复数是否已达上限 */
  canReply(state: GroupActivationState): boolean;

  /** 记录一次激活态回复（预算计数） */
  recordReply(conversationId: string): Promise<void>;

  /** 策略关闭/mute 时清理 */
  close(conversationId: string): Promise<void>;
}
```

实现要点：

- 进程内 `Map<string, GroupActivationState>` 热缓存；`SharedStateStore.setJson(key, state, ttlSeconds + 60)` 持久化（[SharedStateStore.ts:66-85](../src/cluster/SharedStateStore.ts#L66)）。
- `getActive` 先查本地，miss 再查共享态；`expiresAt <= now` 视为过期。
- `touch` 重写 `expiresAt = now + ttlSeconds`；`source='reply'` 时更新 `lastReplySnippet/lastTarget*`；`source='at'` 时更新 `lastAtSender*`。
- 预算：`maxReplies>0` 时，`replyWindowStartedAt` 超过 `replyWindowSeconds` 则重置计数；`recordReply` 递增。预算只约束**激活态新增回复**，不约束现有旁听/QA。
- 定时播报默认不续期：调用方根据 `message.rawPayload.source` 判断（`scheduler/group_notify_all/background_task` 跳过），或由 `activationRefreshOnScheduled` 控制。
- 集群：只有 leader 处理入站，共享态用于故障接管/重启恢复；激活态是软状态，丢失代价是用户重新 @。

### 4.3 ActivationJudge（新文件，LLM，无关键词）

文件：`src/bystander/ActivationJudge.ts`

职责：在激活窗口内，用 LLM 判断当前非 @ 消息是否在对机器人说话、是否需要回复。**不维护关键词清单，不做正则指向判断。**

```ts
export interface ActivationJudgeInput {
  conversationId: string;
  current: InboundMessage;
  window: TranscriptEntry[];          // 最近群聊（含当前）
  activation: GroupActivationState;   // 最近回复摘要/目标/最近 @ 人
  policy: GroupBystanderPolicy;
}

export interface ActivationVerdict {
  directed: boolean;
  needsReply: boolean;
  confidence: number;                 // 0~1
  intent:
    | 'question'
    | 'follow_up'
    | 'answer_to_bot'
    | 'correction'
    | 'thanks'
    | 'side_chat'
    | 'announcement'
    | 'other';
  reason: string;
}

export class ActivationJudge {
  constructor(options: {
    model: ChatModel;
    temperature?: number;             // 默认 0
    debounceMs?: number;              // 默认 1500
    logger?: ...;
    onUsage?: BackgroundUsageRecorder;
    now?: () => number;
  });

  evaluate(input: ActivationJudgeInput): Promise<ActivationVerdict>;
}
```

#### 4.3.1 System prompt（草案）

```text
你是企业钉钉群里的“对话指向判官”。机器人刚被 @ 过或刚回复过，当前处于激活窗口。
你的唯一任务：判断【最新消息】是不是在对机器人说话，以及机器人是否需要回复。
只输出 JSON，不要输出解释或 Markdown。

判断依据（语义，不是关键词）：
- 结合最近群聊、机器人最近一次回复及其目标对象、最新消息的发送人与内容。
- 如果最新消息是在向机器人提问、追问、补充、修正、回答机器人刚才的问题、或要求机器人继续/执行某事，视为定向。
- 如果最新消息明显是在对其他成员说话、接其他成员的话、群公告、合并转发、闲聊感叹、或纯致谢且不需要机器人继续动作，视为非定向或不需要回复。
- 群里可能有多人同时与机器人互动；不要默认“激活窗口内所有消息都是对机器人说”。
- 不要依赖固定词表；“好的/继续/第二个”等是否定向，必须看上下文。
- 不确定时保守：directed=false 或 needsReply=false。

输出字段：
directed(boolean), needsReply(boolean), confidence(0~1),
intent(question|follow_up|answer_to_bot|correction|thanks|side_chat|announcement|other),
reason(简短内部审计依据)
```

#### 4.3.2 User prompt 模板

```text
机器人最近一次回复（目标：{lastTargetNick || '群'}）：
{lastReplySnippet || '无'}

最近 @ 机器人的人：{lastAtSenderNick || '未知'}

最近群聊：
1. [昵称] 正文
2. [昵称] 正文
...

最新消息（待判定）：
[{current.senderNick}] {current.text}
```

#### 4.3.3 调用与回退

- 复用 `collectContentStream` + `extractJsonObject` 模式（[BystanderTriageEngine.ts:267-278](../src/bystander/BystanderTriageEngine.ts#L267)）。
- `temperature:0`，`tools:[]`，`toolChoice:'none'`，`enableNativeReasoning:false`；不新增 `thinking` 字段。
- 模型角色默认 `proactiveModel`；可配 `activationModelRole:'default'` 使用当前主模型，但仍关闭原生思考。

```ts
const { content, usage, durationMs } = await collectContentStream(
  model.streamChat({
    messages,
    tools: [],
    toolChoice: 'none',
    temperature: 0,
    enableNativeReasoning: false,
  }),
  now,
);
```

- 用量经 `reportBackgroundUsage` 计入 `worker:'activation'`（[backgroundUsage.ts](../src/billing/backgroundUsage.ts)）。
- 短 debounce（默认 1500ms）用于合并极短连发与避开 Stream 去重竞态；DWS settle 3s 保留。
- JSON 解析失败 / 字段缺失 / 超时 / 异常 → 返回 `{directed:false, needsReply:false, confidence:0, intent:'other', reason:'judge_error'}`，调用方**原样回退现有 triage**。
- 置信度 clamp 到 [0,1]；`directed/needsReply` 非 boolean 视为 false。
- 用量 `worker:'activation'`；日志记录 `messageId/cid/intent/confidence/directed/needsReply/reason/durationMs`。

### 4.4 身份解析与回复点名

#### 4.4.1 只读 resolveStaffId

文件：[src/whitelist/WhitelistService.ts](../src/whitelist/WhitelistService.ts)

新增公开方法，复用现有 `openIdCache / store.findByOpenId / resolveOpenId`，**不做准入判定、不改变现有 `isOpenIdAllowed` 行为**：

```ts
/** 只读解析 openDingTalkId → staffId；失败返回 null，不抛错 */
public async resolveStaffId(
  openDingTalkId: string,
  senderName?: string,
): Promise<string | null> {
  const openId = openDingTalkId?.trim() ?? '';
  if (!openId) return null;
  const cached = this.openIdCache.get(openId);
  if (cached && cached.expiresAt > this.now()) {
    return cached.value?.staffId ?? null;
  }
  const entry = await this.store.findByOpenId(openId).catch(() => null);
  if (entry) return entry.staffId;
  if (!this.resolveOpenId) return null;
  const resolved = await this.resolveOpenId(openId, senderName).catch(() => null);
  return resolved?.staffId ?? null;
}
```

- DWS listener 的 `isSenderAllowed` 已经调用 `isOpenIdAllowed`，多数情况下缓存已热；`resolveStaffId` 基本零额外开销。
- 解析失败不阻塞回复，降级文本 @昵称。

#### 4.4.2 回复点名

- 激活态回复构造：

```ts
const staffId = await whitelist.resolveStaffId(
  message.senderStaffId,
  message.senderNick,
);
const directedMessage: InboundMessage = {
  ...message,
  cardDeliverUserId: staffId ?? '',
  rawPayload: { ...message.rawPayload, activation: true },
};
const mention = replyMention(directedMessage); // 群聊非 proactive → '@昵称\n'
await runProactiveTurn(directedMessage, decision, { mention });
```

- `runProactiveTurn` 增加可选第三参 `{ mention?: string }`，内部 `createStreamer(message, { mention })`（现有调用不传，行为不变）。
- 有 staffId：卡片 `deliverUserId=staffId` → 原生 `atUserIds`（[CardStreamer.ts:1009-1011](../src/dingtalk/CardStreamer.ts#L1009)）+ 文本 `@昵称` 前缀。
- 无 staffId：`cardDeliverUserId:''` → 群投递，仅文本 `@昵称`（不触发提醒），日志 `activation_mention_fallback`。
- 现有旁听/QA 主动回复**不**改点名策略，保持不点名；仅激活态新增回复点名。

### 4.5 ingress 集成点

文件：[src/bootstrap/dingtalkIngress.ts](../src/bootstrap/dingtalkIngress.ts)

#### 4.5.1 @ 消息刷新激活态

位置：`handleIncoming`（[1579-1663](../src/bootstrap/dingtalkIngress.ts#L1579)），群名补齐后、命令路由前：

```ts
if (message.conversationType === '2' && message.isAtBot) {
  void activationRegistry.touch(message.conversationId, {
    source: 'at',
    senderNick: message.senderNick,
    senderStaffId: message.senderStaffId,
  });
}
```

- 仅 @ 无正文（`mentionOnly`）也刷新，因为用户确实 @ 了机器人。
- 命令消息也刷新；若命令是 `/mute`，后续策略检查会冻结激活态。

#### 4.5.2 机器人回复刷新激活态

三个写点：

1. `runTurn` 完成后（[1402-1512](../src/bootstrap/dingtalkIngress.ts#L1402)）：群聊且非定时源 → `touch(cid, {source:'reply', replySnippet: result.answer, targetNick: message.senderNick, targetStaffId: message.senderStaffId})`。
2. `runProactiveTurn` 完成后（[1665-1720](../src/bootstrap/dingtalkIngress.ts#L1665)）：同上；激活态回复也走这里，天然续期。
3. `replyTo` 成功后（[422-444](../src/bootstrap/dingtalkIngress.ts#L422)）：群聊且非定时源 → `touch(cid, {source:'reply', replySnippet: text, targetNick: message.senderNick})`。

定时源判断：`message.rawPayload.source` 属于 `scheduler/group_notify_all/background_task` 时，默认跳过（`activationRefreshOnScheduled=false`）。

#### 4.5.3 非 @ 消息激活态分支

位置：`handleBystanderMessage`（[1831-1910](../src/bootstrap/dingtalkIngress.ts#L1831)），`getPolicy` 后、`triage.evaluate` 前：

```ts
const groupPolicy = await memory.policyProvider.getPolicy(cid);
const qaActive = isQaModeActive(groupPolicy, Date.now());
const activationOn =
  groupPolicy.activationEnabled === true &&
  groupPolicy.bystanderEnabled &&
  groupPolicy.proactiveReplyEnabled &&
  !qaActive;

if (activationOn) {
  const state = await activationRegistry.getActive(cid);
  if (state && activationRegistry.canReply(state) && !isStructurallyEmpty(message)) {
    // 与 triage 对齐：先写缓冲，保证后续上下文完整
    memory.transcriptBuffer.configure(cid, groupPolicy.slidingWindowSize);
    memory.transcriptBuffer.append(toTranscriptEntry(message));

    let verdict: ActivationVerdict;
    try {
      verdict = await activationJudge.evaluate({
        conversationId: cid,
        current: message,
        window: memory.transcriptBuffer.recent(cid, 15),
        activation: state,
        policy: groupPolicy,
      });
    } catch (error) {
      logger.warn({ messageId, error }, 'activation judge failed, fallback to triage');
      verdict = { directed: false, needsReply: false, confidence: 0, intent: 'other', reason: 'judge_error' };
    }

    if (
      verdict.directed &&
      verdict.needsReply &&
      verdict.confidence >= (groupPolicy.activationConfidence ?? 0.7)
    ) {
      const staffId = await whitelist.resolveStaffId(message.senderStaffId, message.senderNick);
      const directedMessage = { ...message, cardDeliverUserId: staffId ?? '', rawPayload: { ...message.rawPayload, activation: true } };
      const decision: BystanderEvaluationResult = {
        action: 'PROACTIVE_REPLY',
        confidence: verdict.confidence,
        activation: true,
        triggerReason: 'UNANSWERED_QUESTION',
        extractedQuery: message.text,
        rationale: `activation: ${verdict.intent} / ${verdict.reason}`,
      };
      await runProactiveTurn(directedMessage, decision, {
        mention: `@${message.senderNick}\n`,
        recordActivation: false,
      });
      return; // 协调器统一 recordReply 与计数，避免双答
    }
    // 非定向/置信不足/异常 → 继续现有 triage；needsReply=false 已在协调器结束
  }
}

// ===== 现有逻辑，完全不变 =====
let decision: BystanderEvaluationResult;
try {
  decision = await memory.triage.evaluate(message, groupPolicy);
} ...
```

注意：

- 上述片段为流程示意，实际入站编排由 `ActivationCoordinator` + `ActivationGuard` 统一执行（含入站去重、状态机、单群回复锁、提交前策略/代际复核、缓冲流式与 `recordReply` 记账），非激活回复路径则调用 `GroupActivationRegistry.touch({ source: 'reply' })` 续期而不消耗激活预算。
- `isStructurallyEmpty` 只检查空正文/JSON 载荷（listener 已过滤 JSON，这里兜底），**不做关键词/短语判断**。
- 激活态分支写缓冲后，若回退 triage，triage 会再次 append（幂等，[GroupTranscriptBuffer.ts:112-121](../src/bystander/GroupTranscriptBuffer.ts#L112)），不产生重复。
- `triggerReason` 复用现有枚举 `UNANSWERED_QUESTION`，避免改动现有穷举测试；激活态来源通过 `BystanderEvaluationResult.activation=true`、metadata 与 rationale 区分。
- 激活态回复跳过 `silentInvestigation.consider`（已经回复，无需后台调查）。

### 4.6 转录缓冲一致性

- 现有 triage 在 evaluate 开头 append 当前消息（[BystanderTriageEngine.ts:438-439](../src/bystander/BystanderTriageEngine.ts#L438)）。
- 激活态若直接回复，必须自行 `configure + append`，否则该条入站消息不会进入缓冲，后续判官/旁听上下文缺条。
- 激活态回退 triage 时，triage 再 append 一次，dedupe 保证不重复。
- 群转录归档 `onTranscript` 不受影响（listener 层已归档，[dingtalkIngress.ts:2075-2091](../src/bootstrap/dingtalkIngress.ts#L2075)）。

### 4.7 策略 / 配置 / 持久化 / 迁移

#### 4.7.1 类型

文件：[src/types/bystander-and-memory.ts:6-20](../src/types/bystander-and-memory.ts#L6)

```ts
export interface GroupBystanderPolicy {
  ...
  qaModeEnabled?: boolean;
  qaModeExpiresAt?: number;
  /** 激活态：@ 或机器人回复后 5 分钟滑动窗口，LLM 自主判定非 @ 定向消息 */
  activationEnabled?: boolean;
  activationTtlSeconds?: number;        // 默认 300
  activationConfidence?: number;        // 默认 0.7
  activationDebounceMs?: number;        // 默认 1500
  activationModelRole?: 'proactive' | 'default'; // 默认 'proactive'
  activationJudgeTimeoutMs?: number;  // 默认 4000
  activationMaxReplies?: number;        // 默认 0（不限）
  activationReplyWindowSeconds?: number;// 默认 600
  activationReplyLockSeconds?: number;  // 默认 180
  activationRefreshOnScheduled?: boolean; // 默认 false
  activationShadowMode?: boolean;       // 默认 false
}
```

新增 helper：

```ts
export const DEFAULT_ACTIVATION_TTL_SECONDS = 300;
export function isActivationEnabled(
  policy: Pick<GroupBystanderPolicy, 'activationEnabled'>,
): boolean {
  return policy.activationEnabled === true;
}
```

#### 4.7.2 全局默认

文件：[src/config/IConfigProvider.ts:31-42](../src/config/IConfigProvider.ts#L31)、[EnvConfigProvider.ts:333-370](../src/config/EnvConfigProvider.ts#L333)

`BystanderConfig` 增加对应字段；env 默认：

```bash
GROUP_ACTIVATION_ENABLED=false
GROUP_ACTIVATION_TTL_SECONDS=300
GROUP_ACTIVATION_CONFIDENCE=0.7
GROUP_ACTIVATION_DEBOUNCE_MS=1500
GROUP_ACTIVATION_JUDGE_TIMEOUT_MS=4000
GROUP_ACTIVATION_MODEL_ROLE=proactive
GROUP_ACTIVATION_MAX_REPLIES=0
GROUP_ACTIVATION_REPLY_WINDOW_SECONDS=600
GROUP_ACTIVATION_REPLY_LOCK_SECONDS=180
GROUP_ACTIVATION_REFRESH_ON_SCHEDULED=false
GROUP_ACTIVATION_SHADOW_MODE=false
```

`BystanderPolicyProvider.fromDefaults`（[47-61](../src/bystander/BystanderPolicyProvider.ts#L47)）补默认值，`activationEnabled:false`。

#### 4.7.3 持久化

仿 QA 模式（[memorySchema.ts:135-138](../src/db/memorySchema.ts#L135)）：

- `bystander_policies` 增加列：
  - `activation_enabled boolean not null default false`
  - `activation_ttl_seconds integer not null default 300`
  - `activation_confidence real not null default 0.7`
  - `activation_debounce_ms integer not null default 1500`
  - `activation_judge_timeout_ms integer not null default 4000`
  - `activation_model_role varchar(16) not null default 'proactive'`
  - `activation_max_replies integer not null default 0`
  - `activation_reply_window_seconds integer not null default 600`
  - `activation_reply_lock_seconds integer not null default 180`
  - `activation_refresh_on_scheduled boolean not null default false`
  - `activation_shadow_mode boolean not null default false`
- 迁移：已新增 `drizzle/0009_group_activation_policy.sql` 及对应 snapshot/journal，仅 `ADD COLUMN ... DEFAULT ...`，不锁表重写、不改现有列。
- row 映射 / upsert（[memorySchema.ts:671-702](../src/db/memorySchema.ts#L671)）补字段。
- `configSchema.defaultBystanderPolicy` JSON（[configSchema.ts:130](../src/db/configSchema.ts#L130)、[357](../src/db/configSchema.ts#L357)）补字段。
- `DynamicConfigCenter.updateGroupPolicy`（[713-771](../src/config/DynamicConfigCenter.ts#L713)）增加 activation 分支，钳制 TTL/confidence/debounce/modelRole。
- `BystanderPolicyUpdateInput` 是 `Partial<Omit<GroupBystanderPolicy,'conversationId'>>`（[79-80](../src/config/DynamicConfigCenter.ts#L79)），新增字段自动可传。
- `groupPolicy:changed` 事件已存在；激活态 registry 监听策略关闭时 `close(cid)`。

### 4.8 控制台、Admin API 与 ChatOps

#### 控制台与 Admin API

文件：`src/admin-api/routes/configRoutes.ts`、`src/admin-api/server.ts`、`src/bootstrap/adminConsoleWiring.ts`、`web-console/src/{types.ts,api.ts,pages/GroupsPage.tsx}`

- 群表格 `群激活` 状态列区分关闭、答疑优先、依赖关闭、未订阅、影子、生效；注入 `activationRegistry` 后，并发运行中的群会额外展示实时激活标签（`激活中 剩 ... · 已回 ...`）与 `结束激活` 操作按钮（`Popconfirm` 二次确认）；操作列提供 `激活详情` 弹窗，展示运行态摘要与最近 20 条判官/影子判定记录。
- 全局默认策略卡片新增 `配置默认策略` 按钮，复用表单弹窗调用 `PUT /api/v1/admin/groups/default-policy` 编辑并审计（`UPDATE_GROUP_POLICY`）。
- 后端新增只读/控制端点：`GET /api/v1/admin/groups` 附带 `activationRuntime`（未配置 `activationRegistry` 时省略，不以配置值冒充运行态）、`GET /api/v1/admin/groups/:conversationId/activation?limit=` 返回运行态与最近 `recentDecisions`（未配置返回 501）、`POST /api/v1/admin/groups/:conversationId/activation/close`（手动关闭并记录 `UPDATE_GROUP_POLICY` 审计日志）。

#### ChatOps

文件：`src/tools/admin/AdminChatOpsToolProvider.ts`、`src/bootstrap/toolsAndGovernance.ts`、`src/index.ts`

- `admin_list_groups` 增加 `policyOverridden`、`listening`（注入 `listeningGroups` 时返回）与 `activationActive` / `activationExpiresAt` / `activationReplyCount`（`activationRegistry` 可用时返回），支持可选参数 `conversationId` 聚焦单群并附带最近 10 条 `recentActivationDecisions`。
- `admin_configure_group_bystander` 在保留全部 11 个激活参数热改的基础上，新增 `action: 'close_activation'` 手动结束指定群激活窗口并写 `UPDATE_GROUP_POLICY` 审计日志。

### 4.9 指标 / 日志 / 用量

| 指标 | 类型 | 标签 |
| --- | --- | --- |
| `group_activation_guard_events_total` | counter | `type`，覆盖去重、锁、提交阻断、熔断 |
| `group_activation_verdicts_total` | counter | `directed/needs_reply/accepted` |
| `group_activation_replies_total` | counter | — |
| `group_activation_messages_total` | counter | `result`，入口分支结果 |

日志：

- `activation touched`：cid/source/expiresAt。
- `activation judge finished`：messageId/cid/directed/needsReply/confidence/intent/reason/durationMs。
- `activation reply`：messageId/cid/staffIdResolved/mentionFallback。
- `activation fallthrough`：messageId/cid/intent/reason。
- openId 截断/脱敏；不打印完整正文（沿用现有策略）。

用量：`reportBackgroundUsage({ worker:'activation', model, conversationId, conversationType:'2', senderStaffId, senderNick, totalTokens, ... })`。

### 4.10 错误与降级

| 故障 | 行为 |
| --- | --- |
| 判官模型超时/异常 | 返回非定向，原样回退现有 triage；不丢消息 |
| JSON 解析失败 | 同上 |
| resolveStaffId 失败 | 文本 @昵称降级；不阻塞回复 |
| SharedState 不可用 | 本地 Map 兜底；重启丢激活态，用户重新 @ |
| 策略存储不可用 | PolicyProvider 回退默认（activationEnabled=false），激活态不生效 |
| 预算耗尽 | 激活态不新增回复，抑制本次激活处理；现有旁听/QA 不受预算约束 |
| 锁竞争/提交复核失败 | 抑制本次激活处理，避免与另一实例双回复 |
| QA 开启 | 激活态完全绕过；判官后、身份解析后再次复核 |
| mute | 激活态冻结，不回复 |

### 4.11 工程约束系统

定向判官是语义入口，不是唯一安全边界。实际链路按以下顺序叠加约束：

1. **共享去重、投递仲裁与主链让渡**：Stream 与 DWS 在业务处理前共用 `activation:process:ingress:<hash(messageId)>` 原子领取。共享领取异常时激活旁听副本失败关闭，不回退本地放行；真实 `@`/单聊仍由 Stream 权威主链处理，群非 `@` 副本不进入任一处理链。DWS 先赢得领取权时，会先查业务 ID 的 `stream:<id>` 标记再进入判官；Stream 后到时，真实 `@`/单聊保留主链处理权，群非 `@` 副本让渡给 DWS。实际投递前再由 `MessageDeliveryArbiter` 领取逐消息锁 `message:delivery-lock:<hash>`；同一 key 内的 `SENDING → DELIVERED` 转换通过 owner-aware 原子更新完成，不再使用独立 marker key。Stream 的命令、仅 @ 兜底与普通回答，以及 DWS 的命令和主动回答，都在任何可能发送的早退分支之前取得同一 lease；卡片启动、webhook、notify、溢出文档与文本回退发送前验证 owner，确认发送后标记 DELIVERED，所有路径 owner-aware 释放；`/retry` 与 DWS 授权自动续跑等内部重放显式绕过投递锁，避免被原始消息的 `DELIVERED` 标记拦截。命令仅在 `replyTo` 未明确返回 false 时登记已投递，发送失败或抛错不封锁另一入口；溢出文档在文件生成后、`mediaSender.send` 前再次验证 owner。持锁期间按 TTL 的 1/3 自动续租，DELIVERED 标记在 lease 存活期间也持续续租；失主后禁止继续投递。标记写入失败最多重试 3 次，仍失败时先续租一次再停止释放并保留剩余锁 TTL，避免立即向第二入口开放。先投递入口登记结果，后到入口直接让渡，Stream 对在途投递最多等待 30 秒，DWS 立即让渡。确定性测试覆盖双入口、901 秒长任务、锁换主、标记重试、标记持续失败和命令回复门禁。Stream 同时保留回调 ID 登记，跨来源指纹继续作为不同 ID 的兜底。
2. **状态机、代际与单群互斥**：消息依次经过 `RECEIVED → JUDGING → REPLIED / SILENT / FAILED / SUPPRESSED`。`@` 在读取策略前捕获激活代际，touch 在同一状态写锁内复核；关闭策略时先持久化递增代际与关闭墓碑，再删除激活态，旧请求不能复活已停用群。回复锁与激活状态写锁都原子写入 owner，错误 owner 不能释放或续期。长回复按锁 TTL 的 1/3 周期续租；回复锁失主会 Abort 在途生成并停止投递，状态写锁或共享代际读写失败时失败关闭。
3. **提交前复核**：投递前复核票据、激活 TTL/版本/代际、预算、QA/mute、策略和回复锁；解析投递身份后再次读取策略并复核。激活回复生成期间缓冲流式事件，QA/mute 变化时不会把半成品卡片发到群里；若投递前 QA 已开启且确认未发送，返回原旁听链路继续 QA triage，不吞消息；已进入定向回复且其他工程约束阻断的候选不回退 triage，避免第二回复。
4. **真实投递才续期**：卡片 `finish()` 后必须仍可用；webhook 必须确认发送成功；溢出文档发送成功同样计入真实投递。无 webhook、分片部分失败、卡片收尾失败均不算回复成功；回复投递后再次复核策略、激活版本/代际、预算和锁，确认后才按原代际续期，旧代际回复不能给关闭后重开的新激活态续期。
5. **故障保守处理**：判官熔断、影子模式、低置信与未定向保留原旁听语义；发送前共享状态、策略读取或去重异常回退原 triage。回复回调只有在卡片启动或 webhook/notify 投递前才标记 `deliveryMayHaveOccurred`；身份解析、策略读取等发送前异常明确回退，已尝试投递后即使正常返回 `sent=false` 也不回退。另一入口已接管时返回 `deliverySuppressed`，激活分支按 `stream_handled` 终止且不回退。激活预算耗尽安全回退原 triage；回复锁竞争先有界等待 30 秒，超时按 `reply_locked` 观测抑制，不绕过互斥。
6. **身份与投递隔离**：DWS 身份解析只读白名单，不触发授权、登记或绑定；群卡片只使用真实 staffId，解析失败降级文本 `@昵称`。
7. **策略生命周期**：策略事件订阅在 ingress 初始化时无条件注册，不依赖 DWS 监听是否启动。动态配置事件按单个 `ConfigChangeEvent` 读取 `after`；群级停用激活、旁听或主动回复时关闭对应激活态。全局默认停用时清理所有已知且实际继承停用策略的群，显式开启的群覆盖不受影响；QA 模式仍只做临时旁路，不删除激活态。

**残余边界**：共享状态长时间不可用时，激活 ingress 去重、代际保护和逐消息投递仲裁无法同时保证跨实例 exactly-once 与 `@` 必答；DWS 旁听失败关闭，Stream 权威 `@`/单聊继续主链，既有 Stream 回调去重可本地降级。逐消息锁初始 TTL 为 900 秒，正常持锁期间自动续租，Stream 对在途投递最多等待 30 秒；超时按抑制处理并记录 `reply_locked`/仲裁日志。若共享存储故障导致续租中断，锁仍可能在检测前短暂过期；标记持续写入失败时也只能靠保留锁的有限 TTL 隔离。外部发送 API 已接受但客户端超时，仍需要真实群灰度与运行监控。当前实现不声称能覆盖所有外部时序。

---

## 5. 接口与数据结构（代码级汇总）

### 5.1 新增/修改文件清单

| 文件 | 动作 | 说明 |
| --- | --- | --- |
| `src/types/core.ts` | 修改（P3 可选） | `ChatCompletionRequest.thinking?`；MVP 不改 |
| `src/react/OpenAIChatModel.ts` | 修改（P3 可选） | `request.thinking` 优先；可选 openai reasoning_effort |
| `src/react/AnthropicChatModel.ts` | 修改（P3 可选） | `request.thinking` 映射 budget/off |
| `src/types/bystander-and-memory.ts` | 修改 | activation 策略字段 + helper |
| `src/config/IConfigProvider.ts` | 修改 | `BystanderConfig` activation 默认 |
| `src/config/EnvConfigProvider.ts` | 修改 | env 解析 |
| `src/bystander/BystanderPolicyProvider.ts` | 修改 | fromDefaults 补字段 |
| `src/db/memorySchema.ts` | 修改 | 列 + row 映射 + upsert |
| `src/db/configSchema.ts` | 修改 | defaultBystanderPolicy JSON |
| `src/config/DynamicConfigCenter.ts` | 修改 | updateGroupPolicy activation 分支 |
| `drizzle/0009_group_activation_policy.sql` | 新增 | 11 个 ADD COLUMN 迁移及 snapshot/journal |
| `src/bystander/GroupActivationRegistry.ts` | 新增 | 激活态读写/TTL/预算/共享版本/写锁 |
| `src/bystander/ActivationJudge.ts` | 新增 | LLM 指向判官、超时与用量归账 |
| `src/bystander/ActivationGuard.ts` | 新增 | 去重、状态机、回复锁、提交复核、熔断 |
| `src/bystander/ActivationCoordinator.ts` | 新增 | 判官编排、QA/mute 复核、回退与回复 |
| `src/bystander/MessageDeliveryArbiter.ts` | 新增 | 双入口逐消息投递锁、owner 校验、续租与原子已投递状态 |
| `src/cluster/SharedStateStore.ts` | 修改 | owner-aware 原子更新，绑定投递标记与当前锁 owner |
| `src/commands/CommandRouter.ts` | 修改 | 命令回复统一经过投递前门禁与成功后登记 |
| `src/whitelist/WhitelistService.ts` | 修改 | 只读 `resolveStaffId` |
| `src/bootstrap/memoryAndBystander.ts` | 修改 | 创建 registry/guard/judge/coordinator，注入 runtimes |
| `src/bootstrap/dingtalkIngress.ts` | 修改 | @ touch、非 @ 激活分支、身份投递、成功回复续期、策略事件清理 |
| `src/bootstrap/activationPolicyLifecycle.ts` | 新增 | 解析 ConfigChangeEvent，关闭停用群的激活态并保留显式覆盖 |
| `src/harness/AgentHarness.ts` | 修改 | activation 回复使用独立置信阈值并标记来源 |
| `src/admin-api/routes/configRoutes.ts` | 修改 | 群策略 activation 白名单与校验 |
| `src/tools/admin/AdminChatOpsToolProvider.ts` | 修改 | 群策略工具 activation 参数与快照 |
| `web-console/src/pages/GroupsPage.tsx` | 修改 | 激活状态列、全局摘要与完整表单 |
| 对应 `*.test.ts` | 新增/修改 | §6 |

### 5.2 判官输出 JSON

```json
{
  "directed": true,
  "needsReply": true,
  "confidence": 0.86,
  "intent": "follow_up",
  "reason": "接机器人刚才对 A 的报错回答，要求继续查影响范围"
}
```

### 5.3 激活态回复 decision 构造

```ts
const decision: BystanderEvaluationResult = {
  action: 'PROACTIVE_REPLY',
  confidence: verdict.confidence,
  activation: true,
  triggerReason: 'UNANSWERED_QUESTION',
  extractedQuery: message.text,
  rationale: `activation: ${verdict.intent} / ${verdict.reason}`,
};
```

- `activation:true` 让 Harness 使用 `activationConfidence`，避免普通旁听 `confidenceThreshold=0.82` 二次拦截。
- 回复 trace/metadata 保留 activation 来源；协调器统一计数，`runProactiveTurn` 不重复续期。

---

## 6. 测试计划

### 6.1 单元测试

| 测试文件 | 用例 |
| --- | --- |
| `src/react/ChatModels.test.ts` | P3 可选：不传 thinking 时 OpenAI/Anthropic 行为不变；传 low 时 OpenAI reasoning_effort=low / Anthropic budget=1024；传 off 关闭 |
| `src/bystander/GroupActivationRegistry.test.ts` | touch at/reply 续期；TTL 过期返回 null；预算窗口重置；maxReplies 阻断；sharedState 恢复；close 清理 |
| `src/bystander/ActivationJudge.test.ts` | JSON 正常解析；字段缺失/非法 → 非定向；超时/异常 → 非定向；confidence clamp；用量 worker=activation；`enableNativeReasoning:false` 且无 `thinking` 字段 |
| `src/whitelist/WhitelistService.test.ts` | resolveStaffId 命中缓存/存储/DWS；失败返回 null；不影响 isOpenIdAllowed |
| `src/bystander/BystanderTriageEngine.test.ts` | 现有用例全绿（QA 冷却、忙窗、防抢答、置信门不变） |
| `src/config/DynamicConfigCenter.test.ts` | updateGroupPolicy activation 字段钳制；默认 false |
| `src/bootstrap/activationPolicyLifecycle.test.ts` | 群级停用、全局默认停用、显式群覆盖保留 |
| `src/db/memorySchema` 相关 | row 映射/upsert 含 activation 字段；迁移 ADD COLUMN |

### 6.2 集成测试（ingress / bootstrap）

| 场景 | 断言 |
| --- | --- |
| activationEnabled=false | 非 @ 消息只走 triage；judge 不被调用；回复形态不变 |
| QA 生效 + activationEnabled=true | judge 不被调用；QA 逐条作答/闲聊沉默与现网一致 |
| mute / proactiveReplyEnabled=false | 激活态不回复；triage 静默 |
| 激活窗口 + judge directed/needsReply/高置信 | runProactiveTurn 被调用；mention 非空；cardDeliverUserId=staffId；triage 不被调用；缓冲含当前消息；touch reply 续期 |
| 激活窗口 + judge 非定向 | triage 被调用；现有判定不变 |
| 激活窗口 + judge 异常 | triage 被调用；不丢消息 |
| 激活窗口 + 预算耗尽 | 不新增回复；triage 被调用 |
| 激活过期 | judge 不被调用；triage 被调用 |
| @ 消息 | touch at；现有 @ 回答不变 |
| 机器人回复（runTurn/runProactiveTurn/replyTo） | touch reply；定时源默认不 touch |
| openId 解析失败 | 文本 @昵称；mention_fallback 指标 |
| 命令 / 仅 @ / 单聊 | 原路径；不进入激活判官 |
| 转录一致性 | 激活直接回复后，buffer.recent 含该条；后续 triage 上下文完整 |
| DWS 先领取、Stream 并发到达 | 真实 `@` 由 Stream 主链处理且 DWS 副本被抑制；非 `@` 由 DWS 处理且 Stream 旁听副本退出，恰好一方消费 |
| 停用前读取旧策略、关闭后才到达的 touch | 代际已变化，拒绝重新创建激活态 |
| 投递前开启 QA 且确认未发送 | 回退原 QA triage，不吞消息、不重复回复 |
| 群策略停用激活/旁听/主动回复 | 对应群激活态关闭，重新开启不继承旧 TTL/预算 |
| 全局默认停用 | 继承默认值的已知群激活态关闭；显式开启的群覆盖保留 |

### 6.3 真人验收（测试群）

前置：DWS 系统账号在群内；白名单覆盖测试成员；`activationEnabled=true`；QA 关闭。

| # | 操作 | 期望 |
| --- | --- | --- |
| 1 | @ 机器人“你好”，随后 30s 内非 @“帮我看下昨天发布的报错” | 定向回复并点名；不要求技术词 |
| 2 | 机器人回复后，非 @“用第二个方案，顺便看下影响范围” | 续接回答；TTL 刷新 |
| 3 | 另一成员非 @“这个报错我也看到了” | 不误答（回退旁听，大概率静默） |
| 4 | 非 @“好的谢谢” | 不输出长卡片 |
| 5 | 停止交互 5 分钟后非 @ 提问 | 不自动答；再 @ 恢复 |
| 6 | 开启 QA 模式后重复 1-4 | QA 行为与现网一致；激活态不介入 |
| 7 | `/mute` 后非 @ 追问 | 静默 |
| 8 | 外部/未绑定 openId 成员非 @ | 不建激活回复；保持现有拒绝/旁听 |
| 9 | 判官模型故障注入 | 回退现有旁听，不丢消息 |
| 10 | 关闭 activationEnabled | 所有非 @ 行为与现网一致 |

验收证据：日志 `activation judge finished` / `activation reply` / `activation fallthrough`；trace activation 来源；指标计数；群内真实截图。遵循“运行中进程生效结果 + 真人验收”原则，不能仅凭单测声称上线成功。

### 6.4 本轮自动化验收结果（2026-11-28）

- 激活工程关键回归：8 个测试文件、157 项全部通过。
- 全量后端：171 个测试文件、1620 项全部通过。
- `pnpm typecheck`：通过。
- `pnpm lint`：通过（450 个文件）。
- `pnpm build`：前端生产构建与后端编译通过；仅有既有 chunk 体积警告。
- 控制台浏览器验证：使用隔离 mock Admin API 启动 Vite dev server，实际核对“生效/答疑优先/影子/未订阅”状态列，编辑 TTL=420、阈值=0.76、回复上限=2，保存请求返回 200，重新打开表单回填一致；未连接真实钉钉或生产数据库。
- 最终聚焦代码审查：未发现高/中风险；命令发送失败不误登记、溢出文档生成后失主校验、DWS `dws_event` 源识别均已静态核对。溢出文档缺少独立 ingress 集成测试，外部 `verify()` 与 `send()` 之间仍存在不可原子消除的时间窗。
- 自动化结果不代表真人验收或线上验收；§6.3 尚未执行。

---

## 7. 分期与任务拆解

| 阶段 | 任务 | 预估 | 交付 |
| --- | --- | --- | --- |
| **P0 前置** | `WhitelistService.resolveStaffId`；单测 | 0.5 天 | staffId 只读解析，白名单准入不变；不改模型层 |
| **P1 MVP** | `GroupActivationRegistry` + `ActivationJudge` + ingress 集成（touch/分支/mention/缓冲）+ 策略字段/迁移/env + 集成测试 | 2–3 天 | 默认关闭；按群开启后 @/回复刷新、快判定向回复、QA 优先、非定向回退 |
| **P2 观测与运营** | 控制台激活态列/运行态 API；指标/日志完善；可选 ChatOps `/activation`；预算/定时源策略 | 1–2 天 | 可观测、可运营、可一键回滚 |
| **P3 调优与增强** | 测试群灰度调阈值/debounce；离线回放与阈值校准；DWS `quoted_message` 解析；判官 prompt 迭代；仅在需要时增加按次 `low` thinking | 1–2 天 | 误答率/续接成功率达标；模型层增强与引用增强均可选 |

总计约 4–7 人日（不含灰度观察期）。P0/P1 完成即可在测试群 opt-in 验证；P2 后扩大灰度。

---

## 8. 风险与缓解

| 风险 | 影响 | 缓解 |
| --- | --- | --- |
| 判官误判“在跟我说话” | 插话他人讨论 | 保守 prompt（不确定→非定向）；置信阈值 0.7；预算；TTL；用户可“不是问你”关闭（后续增强）；管理员 mute |
| 判官漏判续接 | 用户觉得不理人 | 激活态最近回复摘要 + 目标 + 最近 @ 人作为强上下文；漏判时再 @ 恢复；指标监控 |
| 影响 QA/现有旁听 | 违反硬约束 | QA 硬绕过；非定向/异常硬回退；默认关闭；集成测试逐条断言 |
| 成本上升 | 每条激活窗口非 @ 都调模型 | 仅激活窗口；关闭原生思考；proactive 便宜模型；预算；结构性过滤；用量入账 |
| 身份未解析 | 无法原生 @ / 串台 | resolveStaffId 只读解析；失败文本 @昵称降级；不猜昵称；外部成员不建激活回复 |
| 延迟偏高 | 不像单聊 | 激活 debounce 1.5s（非现有 8s）；DWS settle 3s 保留；关闭原生思考；P50<6s 目标 |
| 定时任务顶住激活态 | 永久激活噪音 | 默认 `activationRefreshOnScheduled=false`；可配 |
| 重启/多实例丢态 | 需重新 @ | SharedState TTL 恢复；软状态可接受 |
| 关闭思考导致漏判 | 续接不够自然 | 联合上下文 prompt + 灰度回放；先调 prompt/阈值；确有需要再实施 P3 按次 `low`，供应商不支持则保持 MVP 快判 |
| 转录缺条 | 后续上下文断裂 | 激活分支强制 configure+append；dedupe 幂等 |
| 控制台误导 | 配置开启≠生效 | 区分 policy 与 runtime active/未订阅 |

---

## 9. 上线 / 回滚 / 运维

### 上线

1. 合并 P0/P1，跑 `pnpm lint`、`pnpm typecheck`、全量测试、web-console tsc/build。
2. 迁移仅 ADD COLUMN，备份数据库后执行（仿 QA 模式 drizzle/0008）。
3. 部署 ECS，重启；核对启动日志模型角色与 `enableNativeReasoning:false` 快判路径、`/health`、`/readyz`、dist mtime 早于进程启动。
4. 默认 `GROUP_ACTIVATION_ENABLED=false`；现网行为不变。
5. 测试群控制台开启 `activationEnabled=true`，QA 关闭；真人验收 §6.3。
6. 观察指标/日志 1–2 周，调阈值；再扩大灰度。

### 回滚

- 一键：控制台关闭群 `activationEnabled`，或紧急静音（`/mute`、控制台一键静音）立即冻结全部群的激活态。
- env `GROUP_ACTIVATION_ENABLED=false` 重启仅影响使用全局默认的群；已单独开启 `activationEnabled=true` 的群不受 env 覆盖，须通过控制台逐群关闭或紧急静音。
- 代码回滚：revert 提交；迁移 ADD COLUMN 可保留（默认 false 不影响），无需 DROP。

### 运维

- 监控 `group_activation_guard_events_total`、`group_activation_verdicts_total{accepted=false}`、`group_activation_replies_total`、`group_activation_messages_total{result=judge_error}` 与 activation worker token 用量。
- 定期审查误答反馈；必要时调高 `activationConfidence` 或缩短 TTL。
- 激活态是软状态，不要求强一致；普通状态持久化故障可保留本地兜底，但共享代际读写与状态锁故障必须失败关闭，不能绕过代际保护激活群。

---

## 10. 验收清单（Definition of Done）

- [x] `activationEnabled=false` 时，全量现有测试绿，非 @ 行为与现网一致。
- [x] QA 生效时，激活判官不被调用；QA 路径测试保持通过。
- [x] mute/总开关关闭时，激活态不回复；判官期间静音也会在提交前阻断。
- [ ] @ 后 5 分钟内非 @ 续接被 LLM 判定定向并点名回复；需测试群真人验收。
- [ ] 机器人每次成功回复刷新 TTL；需结合真实入口验收。
- [x] 非定向/低置信/异常/超时回退现有 triage；定向候选被工程守卫抑制时不二次回退，避免重复回复。
- [x] 判官使用 proactive 模型 + `enableNativeReasoning:false`；用量 worker=activation。
- [x] 未修改公共模型请求与 OpenAI/Anthropic 适配器；现有调用方测试通过。
- [ ] P3 按次 thinking 未实施，保持本期范围外。
- [x] resolveStaffId 只读，不影响白名单准入；失败文本 @昵称降级。
- [x] 激活直接回复后转录缓冲含当前消息。
- [x] 迁移仅 ADD COLUMN；策略默认 false；控制台展示策略与监听状态，不冒充实时激活态。
- [x] 指标/日志/trace 可区分 activation 来源。
- [ ] 真人验收 §6.3 全部通过，证据留存。
- [ ] 线上紧急静音与一键回滚验证通过。

---

## 附录 A：配置示例

```bash
# 全局默认关闭；按群控制台开启
GROUP_ACTIVATION_ENABLED=false
GROUP_ACTIVATION_TTL_SECONDS=300
GROUP_ACTIVATION_CONFIDENCE=0.7
GROUP_ACTIVATION_DEBOUNCE_MS=1500
GROUP_ACTIVATION_JUDGE_TIMEOUT_MS=4000
GROUP_ACTIVATION_MODEL_ROLE=proactive
GROUP_ACTIVATION_MAX_REPLIES=0
GROUP_ACTIVATION_REPLY_WINDOW_SECONDS=600
GROUP_ACTIVATION_REPLY_LOCK_SECONDS=180
GROUP_ACTIVATION_REFRESH_ON_SCHEDULED=false
GROUP_ACTIVATION_SHADOW_MODE=false

# 现有旁听/QA 配置保持不变
BYSTANDER_ENABLED=true
BYSTANDER_PROACTIVE_REPLY=true
BYSTANDER_COOLDOWN_SECONDS=180
BYSTANDER_CONFIDENCE_THRESHOLD=0.82
```

群策略覆盖示例（控制台/ChatOps）：

```json
{
  "activationEnabled": true,
  "activationTtlSeconds": 300,
  "activationConfidence": 0.75,
  "activationModelRole": "proactive",
  "qaModeEnabled": false
}
```

## 附录 B：一句话回答“能不能做”

**能做。** 平台没有原生激活态，但现有 DWS 全量群消息 + 旁听判官调用模式 + proactive 模型角色 + 白名单 openId 解析 + 卡片 @ 路径已经足够。自研一个**群级 5 分钟滑动激活态 + LLM 快判指向判官**，@ 或回复刷新，激活窗口内由模型自主判断非 @ 消息是否定向并决定是否回复；**默认关闭、QA 优先、非定向/异常原样回退**，即可在不影响现有功能（包括答疑模式）的前提下实现“@ 一次后像单聊一样继续说话”。MVP 不改模型层；按次 `low` 思考留作灰测后的可选增强。

---

## 附录 C：联网调研与复用边界（2026-11-28）

### C.1 结论与证据等级

本轮未找到可直接替换现有链路、同时满足以下全部条件的成品：

1. 钉钉群聊可接收非 `@` 消息；
2. 一次 `@` 后进入可续接状态，且状态具有 5 分钟滑动 TTL；
3. 用语义判断当前消息是否在对机器人说话，而不是关键词判断；
4. 回复、新 `@` 自动续期；
5. 与现有答疑模式、旁听冷却、投递身份和共享状态兼容。

因此，正确路线是**复用现有基础设施与成熟设计语义，只自研激活态和指向判官**，而不是引入新的 Agent 框架或替换消息链路。

证据等级：

- **A（已核对官方页面或项目源码）**：Slack、Teams、OpenClaw、Oracle、Vercel Chat 的明确机制。
- **B（官方搜索摘要，正文未完整读取）**：钉钉接收消息、群消息感知触发、交互配置相关能力。
- **C（论文/概念启发）**：设备指向语音检测的联合上下文与概率阈值思想。

本轮部分钉钉文档页面是 SPA/JavaScript 壳，无法从正文完整核验；因此本附录不把“钉钉原生存在五分钟激活态”“平台原生自动判断指向”“平台原生开放触发事件”写成已验证事实。

### C.2 平台原生能力对比

| 平台/产品 | 已验证能力 | 与本需求的关系 | 能否直接用于本项目 |
|---|---|---|---|
| 钉钉 Stream 机器人回调 | 接收私聊及群内 `@` 机器人的消息 | 保留为显式 `@` 激活入口 | 已在用，直接复用 |
| 钉钉 DWS 群全量消息事件 | 现有项目通过 `user_im_message_receive_group_all` 获取非 `@` 群消息 | 已解决“听不到非 @ 消息”的输入问题 | 已在用，直接复用 |
| 钉钉 AI PaaS 群消息感知触发 | 官方资料描述了群消息感知/触发配置；示例呈现按条件触发工作流技能 | 可借鉴“先判断再进入技能/Agent”的分层思路 | 不能直接替换现有 Stream + ReAct 链路；开放事件契约与自定义 Agent 接入仍需单独核验 |
| Slack | `app_mention` 与 `message.channels` 分开；Agent 可配置 assistant thread 等会话能力 | 说明“全量接收”和“显式唤醒”应是两条入口 | 仅借鉴，不用于钉钉实现 |
| Microsoft Teams | 默认只收到 `@`；RSC 可让 Agent 接收已安装群聊/频道中的全部用户消息 | 与钉钉两条入口结构相似，并提示隐私边界 | 仅借鉴，不用于钉钉实现 |
| Oracle Digital Assistant | 群聊默认需 `@`；Slack 可开启无 `@` 消息；Ambient Mode 可暂停接收，直到再次 `@` | 借鉴显式停止/恢复语义 | 不提供本需求所需的 5 分钟 TTL 或 LLM 指向判断 |
| Vercel Chat SDK | mention 后可订阅后续消息；subscribed message 无需再次 mention | 与“@ 后进入续接窗口”最接近的状态模式 | 仅确认模式；未确认 DingTalk adapter 和原生指向判断 |

钉钉官方链接：

- [接收消息](https://open.dingtalk.com/document/orgapp/receive-message)
- [群消息感知触发](https://open.dingtalk.com/document/ai-dev/group-message-aware-trigger)
- [配置感知触发](https://open.dingtalk.com/document/aipass/configure-an-awareness-trigger)
- [机器人交互配置](https://open.dingtalk.com/document/ai-dev/interaction)

### C.3 OpenClaw：最接近的开源设计参考

OpenClaw 的价值不是一个可安装到钉钉的插件，而是它把群聊 Agent 的参与边界拆得比较清楚：

1. **Mention gating**：默认没有 `@` 就不把消息送进 Agent 主处理。
2. **Activation mode**：可配置 `mention` 或 `always`，决定群消息是否允许进入。
3. **Bot-created thread follow-up**：机器人创建话题后，话题内后续消息可以无需再次 `@`。
4. **Quiet ambient events**：未 `@` 消息可作为 `room_event` 被观察，而不必当作直接指令。
5. **Explicit visible delivery**：决定沉默分析还是用 `message_tool` 发可见回复。
6. **`NO_REPLY`**：允许模型明确选择不回复，而不是每次收到消息都输出内容。

这些语义与本方案对应关系如下：

| OpenClaw 语义 | 本方案对应设计 |
|---|---|
| Mention gating | 未激活时只走现有 Stream `@`/DWS 旁听，不进入激活判官 |
| Activation | `activation:<conversationId>` 的群级 TTL 状态 |
| Ambient room event | 激活窗口内把当前消息和最近上下文交给判官，但不默认触发回复 |
| Visible reply / `NO_REPLY` | `directed && needsReply && confidence` 才进入 Agent；其他结果回退或沉默 |
| Follow-up without mention | `@` 或成功回复后滑动续期 |

**不能照搬的部分：**

- 当前 OpenClaw ambient-room 文档列出的渠道是 Discord、Slack、Telegram，未列出钉钉。
- 它没有提供本项目要求的“每次回复刷新、固定 5 分钟 TTL、QA 完全旁路”的产品级契约。
- 它不能替代本项目已有的白名单、DWS 事件转换、卡片流、usage worker 和控制台配置。

参考链接：

- [OpenClaw Group Chats](https://docs.openclaw.ai/channels/groups)
- [OpenClaw Ambient Room Events](https://docs.openclaw.ai/channels/ambient-room-events)

### C.4 Slack、Teams、Oracle 的可借鉴边界

#### Slack

Slack 将 `app_mention` 与 `message.channels` 分成不同事件：

- `app_mention` 是显式唤醒；
- `message.channels` 是频道内消息流；
- Slack Agent 还提供 assistant thread 等会话机制。

借鉴点：**不要试图用一种事件同时表达“唤醒”和“旁观上下文”**。本项目应保留 Stream `@` 作为唤醒，DWS 全量消息作为上下文/候选输入，再由激活态和判官决定是否升级为显式指令。

未借鉴点：Slack 的 thread、订阅和 app mention 事件语义不能直接映射为钉钉会话身份或投递行为。

参考链接：

- [Slack `app_mention`](https://docs.slack.dev/reference/events/app_mention)
- [Slack `message.channels`](https://docs.slack.dev/reference/events/message.channels)
- [Slack Developing Agents](https://docs.slack.dev/ai/developing-agents)

#### Microsoft Teams

Teams 默认只把 `@` Agent 的消息送给 Agent；通过 RSC 可以接收 Agent 已安装的群聊和频道中的全部用户消息。官方同时提醒：获取完整上下文后应谨慎设计隐私和用户对 Agent 参与的预期。

借鉴点：

- 全量消息权限只扩到“Agent 已能访问的会话”，不应越界拉取；
- 接收消息不等于必须回复；
- 应按当前发言者判断权限和身份，而不是沿用会话中第一个用户的身份。

未借鉴点：RSC 权限、Graph 读取和 Teams conversation account 均不适用于钉钉；本项目继续使用 DWS 和现有白名单身份体系。

参考链接：

- [Channel and group chat conversations for agents](https://learn.microsoft.com/en-us/microsoftteams/platform/bots/how-to/conversations/channel-and-group-conversations)
- [Configure an agent to receive all messages in group chats and channels](https://learn.microsoft.com/en-us/microsoftteams/platform/bots/how-to/conversations/channel-messages-for-bots-and-agents)

#### Oracle Digital Assistant

Oracle 群聊默认要求 `@`；Slack 可开启“无 app mention 也送入 Assistant”。Ambient Mode 则允许停止接收后续消息，直到用户再次 `@`。

借鉴点：**应给用户明确、可预测的参与边界**。本项目通过固定 TTL 自动结束，比永久 Ambient Mode 更适合当前需求，也避免额外引入“停止/恢复”命令。

未借鉴点：Oracle 的 Ambient Mode 是显式暂停直到下一次 mention，不是滑动 5 分钟激活，也不负责判断一条普通消息是否在对 Assistant 说话。

参考链接：

- [Oracle Digital Assistant Group Chats](https://docs.oracle.com/en-us/iaas/digital-assistant/doc/group-chats.html)

### C.5 LLM 指向检测的研究启发

设备指向语音检测（Device-directed Speech Detection，DDSD）研究通常同时考虑：

- 当前话语内容；
- 最近对话/设备响应上下文；
- 说话人和设备关系；
- 模型输出的概率；
- 是否值得回应的决策阈值。

本研究与本需求的相似点是：**不能仅凭 utterance 文本判断，必须联合上下文和概率阈值。**

对实现的约束：

1. 输入至少包含当前消息、最近群上下文、上一条机器人回复、上次被 `@` 的人、当前发送者。
2. 判官输出 `directed`、`needsReply`、`confidence`、`intent`、`reason`，而不是只输出 yes/no。
3. 必须设置置信度门槛和失败即回退。
4. 关键词只能做低成本结构过滤，例如空消息、纯 JSON、机器人自身消息；不能作为“是否在对机器人说话”的业务判断。
5. 需要离线回放和真实群灰度，因为提示词判官可能存在误接受，尤其在连续短消息、附和、感谢和多人交叉讨论场景。

参考链接：

- [Device-directed Speech Detection: A New Dataset and Evaluation Framework（arXiv:2411.00023）](https://arxiv.org/abs/2411.00023)

### C.6 复用分级与剩余自研范围

#### 可直接复用：无需新增基础设施

| 能力 | 现有实现 | 用途 |
|---|---|---|
| 非 `@` 群消息入口 | `DwsGroupMessageListener` + DWS 全量群事件 | 获取候选消息 |
| 群上下文窗口 | `GroupTranscriptBuffer` | 给判官提供有界、去重上下文 |
| 快速无工具分类调用 | `BystanderTriageEngine` 的 L2 调用模式 | 复用 `proactiveModel`、`temperature:0`、关闭原生思考 |
| 群策略 | `BystanderPolicyProvider` + 动态配置 + 控制台 | 按群开关、阈值和 TTL |
| TTL 共享状态 | `SharedStateStore` / `PgSharedStateStore` | 跨进程、重启后保留激活态 |
| Agent 执行与流式卡片 | `AgentHarness` + `CardStreamer` | 命中后生成和投递回复 |
| 白名单身份映射 | `WhitelistService` / openId 缓存 | 将 DWS openId 解析为 staffId |
| 旁听/答疑链路 | 现有 triage、QA mode、mentions | 非激活和未命中时保持原样 |

#### 只借鉴模式：不引入对应框架

- OpenClaw：mention gating、ambient event、显式 visible reply、`NO_REPLY`。
- Slack：all-message 与 app-mention 双入口、assistant thread 状态。
- Teams：全量消息的会话范围与隐私边界。
- Oracle：明确暂停/恢复的参与边界。
- Vercel Chat SDK：mention → subscribe → subscribed message 的状态迁移。
- LangGraph/checkpointer：仅作为通用状态持久化参考；本项目已有更轻的 TTL store，不引入。

#### 仍需自研：范围有限

1. `GroupActivationRegistry`：群级 TTL、滑动刷新、回复窗口与审计字段。
2. `ActivationJudge`：构造上下文、调用快模型、校验结构化判定、失败回退。
3. Ingress 编排：QA 硬旁路 → 激活判定 → 直接回复；未命中进入原 triage。
4. 回复后刷新：只在真实回复成功后更新，广播默认不刷新。
5. 只读 `resolveStaffId`：解决 DWS openId 到卡片 `@` staffId 的映射。
6. 策略字段、迁移、环境变量、控制台配置和运行态展示。
7. 回放样本、单测/集成测试、灰度指标与一键关闭。

**结论：不是从 0 造 Agent，也不是从 0 建消息/状态/模型/投递系统；自研核心是一个小状态机和一个快判官。**

### C.7 明确不采用的方案及原因

| 方案 | 不采用原因 |
|---|---|
| 非 `@` 消息一律进入 Agent | 会把群聊、附和、讨论当作指令，破坏现有体验并放大成本 |
| 用关键词/正则判断“是否在问机器人” | 直接违背需求，无法处理省略主语、追问、纠正和反讽 |
| 激活窗口内一律回复 | 无法区分“对机器人说”和“成员互相聊天”，会严重打扰 |
| 用个人级 sticky session 替代群级激活 | 多人交叉讨论时归属不清，且扩大状态与权限复杂度 |
| 引入 LangGraph/LangChain 作为本功能底座 | 现有 Node/TypeScript 状态与调用链更轻，迁移收益不足 |
| 替换现有 proactive 模型或新增 provider | MVP 无收益；现有 L2 已验证无工具快判路径 |
| MVP 修改 `ChatCompletionRequest` 增加 thinking | 牵涉 OpenAI/Anthropic 适配和回归面；按次 `low` 留到 P3 |
| 直接嵌入钉钉 AI PaaS 感知触发 | 现有 Stream/ReAct 接入契约未完整核验，且可能引入第二条状态源 |
| 用 threadId 作为续接身份 | 当前 DWS 事件没有提供可靠的“机器人创建的续接 thread”语义 |
| 定时广播也刷新激活 | 会让无人参与的群保持活跃，增加误回复风险 |

### C.8 对现有功能的保护结论

调研没有改变主文档的非回归原则：

- QA 激活期间，激活分支完全不执行，继续走原 QA 路径。
- 功能默认关闭；开启前必须同时满足现有 bystander 与 proactive reply 开关。
- 非定向、低置信度、超时和判官异常均回到原 triage；判官明确判定“无需回复”时不回退，避免双回复。
- 命中激活时只走一次直接回复，不再次进入 triage，避免双回复。
- 现有模型公共请求和适配器在 MVP 内零修改。
- 现有卡片、usage、白名单、动态配置和数据库迁移方式继续复用。
- 只增加“定向续接回复”这一明确行为增量，不改变原 `@`、私聊、答疑和普通旁听语义。

### C.9 后续需要再次核验的事项

进入开发前或 P0 调研时，只核验以下事实，不扩大范围：

1. 目标钉钉租户/应用中 DWS `user_im_message_receive_group_all` 的实际字段、权限、限流和事件顺序。
2. DWS 事件是否包含可用的引用消息字段；若没有，引用上下文只作为 P3。
3. 钉钉 AI PaaS 感知触发是否对本项目应用类型开放，以及是否能不建立第二套会话状态地接入。
4. openId 转 staffId 的现有 resolver 成功率、延迟和缓存命中率。
5. 真实群中非 `@` 消息的到达延迟是否适合 1.5 秒 debounce 和 5 分钟窗口。

以上事项不影响”当前方案可行”的结论，只影响实现细节和灰度参数。

---

## 附录 D：全面审计与修复记录（2026-11-28）

四路并行审查（投递并发、激活核心、配置控制台、入口集成）共发现约 30 项缺陷，按 Red→Green 逐项修复。

### D.1 已修复缺陷

| 编号 | 严重度 | 模块 | 根因 | 修复 |
| --- | --- | --- | --- | --- |
| H1-delivery | High | ActivationCoordinator / dingtalkIngress | 判官期间 Stream 主链已回复，DWS 仍提交第二回复 | 1s 周期 isStreamHandled 检查 + AbortController 中止 + canDeliver 让渡 |
| P0-1-ingress | High | StreamGateway | 非 @ 旁听副本登记 stream-handled 导致自我抑制黑洞 | markStreamHandled 仅在主链分支执行 |
| H1-config | High | WhitelistService | DWS openId 被 isStaffUserId 短路，白名单解析失败 | resolveStaffId 增加 identityKind 参数 |
| M1-delivery | Medium | MessageDeliveryArbiter | 本地锁 Map 无界增长 | 60s 周期 sweepLocalLocks |
| M2-delivery | Medium | ActivationGuard | 四个 local Map + circuits 无界增长 | 60s 周期 sweepLocal |
| M3-delivery | Medium | SharedStateStore | cluster_shared_state 过期行无物理清理 | deleteExpired() + index.ts 5min 周期清扫 |
| M1-core | Medium | ActivationGuard | blocked 事件 conversationId/messageId 为空 | ticket 透传完整归因 |
| M2-core | Medium | GroupActivationRegistry | 关闭后重开复用旧代际，陈旧回复污染新窗口 | shouldAdvance 递增代际 |
| M3-core | Medium | ActivationGuard | freshness 超时误分类为 activation_changed | 独立 judge_stale reason |
| M2-config | Medium | DynamicConfigCenter | 全局紧急静音漏关 activationEnabled | 三条路径补 activationEnabled:false |
| M3-config | Medium | DynamicConfigCenter | 紧急静音不清 QA 模式 | 三条路径补 qaModeEnabled:false, qaModeExpiresAt:0 |
| M4-config | Medium | GroupsPage.tsx | 群激活列总开关关闭仍显示”生效” | 增加 bystanderEnabled/proactiveReplyEnabled 依赖检查 |
| M5-config | Medium | configRoutes / AdminChatOps | readNumber 空串/布尔/数组被 Number() 强转通过 | typeof 检查拒绝非数字 |
| M6-config | Medium | 本文档 | env 回滚对已 opt-in 群无效但文档未说明 | 更正回滚段落 |
| L1-core | Low | ActivationGuard | blocked 事件缺归因字段 | 同 M1-core |
| L2-core | Low | ActivationJudge | confidence boolean/array 被 Number() 强转 | typeof 检查 + clamp |
| L3-core | Low | ActivationCoordinator | commit budget_exhausted/activation_expired 返回 handled=true 吞消息 | handled=false 回退 triage |
| L4-core | Low | ActivationCoordinator | deliveryUnavailable 映射为 deliverySuppressed | 区分 unavailable/suppressed |
| L1-delivery | Low | dingtalkIngress | runControl.begin 在 try 外，异常不释放 lease | 移入 try/catch |
| L2-delivery | Low | MessageDeliveryArbiter | DELIVERED 续租间隔按 lockTtl 而非 min(lockTtl,markerTtl) | Math.min 取短 |
| L3-delivery | Low | MessageDeliveryArbiter | claim 后 hasMarker 异常孤立锁 | catch 中 owner-aware 释放 |
| L4-delivery | Low | SharedStateStore | Memory setJson ttl 0→null 永不过期，PG 0→立即过期 | ttlSeconds != null 统一 |
| P1-3-ingress | Medium | dingtalkIngress | unavailable 映射为 suppressed 导致命令路径死锁 | 拆分 unavailable/suppressed，命令 fail-open |
| P2-4-ingress | Medium | dingtalkIngress | /mute 后 activationEnabled 未关闭 | setMuted 补 activationEnabled:false |
| P2-5-ingress | Medium | GroupActivationRegistry | TTL 到期后重开不递增代际 | 同 M2-core |
| D1-judge | Medium | ActivationJudge | 超时未中止底层模型流 | AbortController 中止 |
| D2-env | Medium | envHelpers | webhook 浮出失败静默吞错 | 提取 surfaceSilentInvestigation，失败抛错 |

### D.2 测试证据

```
后端全量：171 test files, 1642 tests passed
typecheck：tsc --noEmit 无错误
lint：450 files checked, passed
web-console：tsc --noEmit 无错误，vite build 成功
git diff --check：无空白错误
```

聚焦测试（修复后）：
- SharedStateStore 18 passed（含 deleteExpired、TTL 0 边界、claim 规范化）
- MessageDeliveryArbiter 12 passed
- GroupActivationRegistry 20 passed
- ActivationJudge 9 passed
- ActivationGuard 36 passed
- ActivationCoordinator 33 passed
- StreamGateway 27 passed
- WhitelistService 16 passed
- DynamicConfigCenter 9 passed
- configRoutes 数字入参校验 passed

### D.3 残余边界（低优先级，不影响功能正确性）

| 项目 | 说明 | 处置 |
| --- | --- | --- |
| DWS `quoted_message` 与判官引用注入 | 已在 `DwsGroupMessageListener.parseDwsQuotedMessage` 解析（支持对象/JSON 字符串并过滤 JSON 载荷）并注入 `ActivationJudge` | 已闭环 |
| ChatOps listGroups 缺 listening/policyOverridden | 已补齐 `policyOverridden`/`listening`/`activationActive`/`activationExpiresAt`/`activationReplyCount` 与 `close_activation` | 已闭环 |
| Admin API 与 Web Console 激活运行态与全局默认编辑 | 已新增 `GET /groups/:cid/activation`、`POST /groups/:cid/activation/close`、`PUT /groups/default-policy` 及前端运行态展示/手动关闭/默认策略编辑 | 已闭环 |
| 旁听列文案”策略关闭”措辞 | 可优化为更精确描述 | cosmetic，不影响判断 |
| ingress 集成测试缺口 | `src/bootstrap/dingtalkIngress.activation.test.ts` 已覆盖内部重放、并发双通道去重、策略变更关闭、QA 优先与超长文档租约失效取消 | 已闭环 |
| 真人验收 §6.3 | 需测试群真实 @→非@→回复→续期→静音→回滚 | 部署后执行 |
| 线上紧急静音验证 | 需 ECS 运行态确认 | 部署后执行 |

### D.4 未修改的硬约束确认

- 公共模型请求（ChatCompletionRequest）与 OpenAI/Anthropic 适配器：零修改。
- 答疑模式（QA）路径：零修改，QA 生效时激活分支完全不执行。
- 命令路由、mentionOnly、单聊、定时任务：零修改。
- 默认关闭：activationEnabled 默认 false，按群 opt-in。
- 非定向/低置信/超时/异常：回退现有 triage，不吞消息。

### D.5 第二轮全维度审查修复记录（2026-11-29）

| 严重度 | 模块 | 问题根因 | 修复 |
| --- | --- | --- | --- |
| P0 | dingtalkIngress | 内部重放（`/retry`、系统/个人 DWS 授权自动续跑）被 `MessageDeliveryArbiter` 误抑制 | `handleIncoming` 增加 `bypassDeliveryArbiter`，3 处内部重放显式绕过；`runTurn.notify` 补充 `deliveryLease.verify()` |
| P0 | dingtalkIngress / backgroundSchedulers | 非激活回复与定时播报误用 `recordReply`，既消耗激活预算又无法激活空闲/超时群 | 非激活回复与定时播报改回 `touch({ source: 'reply', expectedGeneration })` |
| P1 | ActivationCoordinator | `judgedAt` 在等锁后采集导致 `judge_stale` 失效；等锁后未复核群聊上下文；`sent=false` + QA 分支未检查 `deliveryMayHaveOccurred` | `judgedAt` 前移至判官完成处；拿锁后复核 `context_moved`；QA 回退增加 `!deliveryMayHaveOccurred`；向 `reply` 透传 `targetStaffId` 消除重复解析 |
| P1 | ActivationGuard | `begin` 与跨源指纹采用非原子 `claim + setJson`，同源并发或三秒桶边界易误判 | 统一改用 `claimJson` 原子写入与结构校验；邻桶校验增加 `< 3000ms` 时间戳差值约束 |
| P1 | WhitelistService | `resolveStaffId` 未捕获 `resolveOpenId` 异常，且直接写 `openIdCache` 影响后续 `isOpenIdAllowed` 落库绑定 | 包裹 `try/catch` 降级返回 `null`；隔离 `readOnlyOpenIdCache`（带容量上限与负缓存） |
| P2 | GroupActivationRegistry | TTL+60s 宽限期内重开残留旧摘要、宽限期外重开不递增代际；`recordReply` 持久化失败仍写本地缓存 | 统一过期/重开判断与上下文重置；`persist` 失败不污染本地缓存；补充 `sweepLocal`、40×50ms 锁等待与 `randomUUID()` |
| P2 | ActivationCoordinator | 回复真实发出后若同代际并发 `@` 推动 `version`，被误判为 `commit_blocked` 漏记账 | 发送后只校验 `generation` 与回复锁，确保 `onReply` 与 `recordReply` 正常记账 |
| P2 | GroupsPage / dingtalkIngress / Harness | 影子模式状态优先级高于依赖关闭/未订阅；`refreshBystanderListenGroups` 订阅无旁听群；激活回复未对齐正常路由及元数据 | 调整 `GroupsPage` 列优先级；监听列表收敛为 `policy.bystanderEnabled`；`ExecutionContext.activation` 对齐路由且 `assistant` 元数据补 `activation:true` |
| 规范 | configRoutes / AdminChatOps / ActivationJudge / index | 参数解析样板重复、构造器 `timeoutMs` 未生效、定时清理定时器未销毁 | 抽取 patch 解析助手、消费 `options.timeoutMs`、在 `shutdown` 清理 `sharedStateSweepTimer`、统一使用 `randomUUID()` |

本轮复验：`pnpm run lint`（451 files）、`pnpm test`（172 test files, 1662 tests passed）、`pnpm run build`、`git diff --check` 全部通过；未提交或推送任何代码。

### D.6 第三轮功能完善与测试补强记录（2026-11-29）

| 模块 | 增强内容 | 测试覆盖 |
| --- | --- | --- |
| DWS 引用消息解析与判官注入 | `DwsGroupMessageListener` 解析 `quoted_message`/`quotedMessage` 并过滤 JSON 载荷；`ActivationCoordinator` 透传 `quotedMessage`；`ActivationJudge` 注入「最新消息引用了」上下文 | `src/bystander/DwsGroupMessageListener.test.ts`、`src/bystander/ActivationJudge.test.ts` |
| Admin API 激活运行态与全局默认编辑 | `GET /groups` 增加 `activationRuntime`；新增 `GET /groups/:conversationId/activation`、`POST /groups/:conversationId/activation/close`、`PUT /groups/default-policy`；抽取共享 `readGroupPolicyPatch` 并接入 `server.ts` / `adminConsoleWiring.ts` | `src/admin-api/routes.test.ts` |
| Web 控制台可观测性与干预能力 | `web-console/src/{types.ts,api.ts,pages/GroupsPage.tsx}` 展示活跃窗口剩余时长与已回复次数、提供 `结束激活` 按钮及全局默认策略编辑弹窗 | `pnpm -C web-console exec tsc --noEmit`、`pnpm run build` |
| ChatOps 运维增强 | `admin_list_groups` 增加 `policyOverridden`/`listening`/`activation*` 字段；`admin_configure_group_bystander` 新增 `action: 'close_activation'` 并接入 `toolsAndGovernance.ts` / `index.ts` | `src/tools/admin/AdminChatOps.test.ts` |
| Persistence & Ingress 集成覆盖 | 补充 Drizzle 11 个群激活字段 mock-db 持久化测试，以及并发 `@`+DWS 去重、策略关闭生命周期、QA 模式优先级、超长文档租约失效拦截集成测试 | `src/db/configSchema.test.ts`、`src/bootstrap/dingtalkIngress.activation.test.ts` |

### D.7 第四轮真实场景体验与可观测性完善记录（2026-11-29）

| 模块 | 完善内容 | 测试覆盖 |
| --- | --- | --- |
| 引用回复端到端串联 | `ActivationCoordinator` 在判官前按 `quotedMessage.messageId` 从 `GroupTranscriptBuffer` 回填缺失发送者与正文；`dingtalkIngress.runProactiveTurn` 对激活回复走 `enrichMessageInTurn` 注入 `【引用消息】` 上下文 | `src/bystander/ActivationCoordinator.test.ts`、`src/bootstrap/dingtalkIngress.activation.test.ts` |
| 主动激活 Prompt 去重 | `AgentHarness.handleBystanderMessage` 调用 `buildMemoryContext` 传入 `excludeMessageId: message.messageId`，避免当前消息在旁听摘要与 `userText` 中重复出现 | `src/harness/BystanderPipeline.test.ts` |
| 群指令自然退场 | 群内 `/stop` 与 `/reset` 自动关闭当前群激活窗口 | `src/bootstrap/dingtalkIngress.activation.test.ts` |
| 多机器人名称与热更配置 | `ActivationJudge` 注入实时机器人名称与区分点名其他机器人/成员的系统约束；`memoryAndBystander` 每次动态读取 `robotCode` | `src/bystander/ActivationJudge.test.ts` |
| 影子模式与线上排障日志 | 新增 `ActivationDecisionLog`（每群最新 20 条 / 最多 200 群 LRU）；`ActivationCoordinator` 上报实质判定结果并在 `GET /groups/:cid/activation`、Web Console `激活详情` 弹窗与 `admin_list_groups(conversationId)` 展示 | `src/bystander/ActivationDecisionLog.test.ts`、`src/admin-api/routes.test.ts`、`src/tools/admin/AdminChatOps.test.ts` |
| 激活态免 `@` 开启/关闭答疑模式 | `isAutoApprovedWriteTool` 对 `group_qa_mode` 放行 `@`、激活（`activation`）与答疑（`qaMode`）回合，保持普通非激活旁听需确认；`runProactiveTurn` 追踪本轮自启 `group_qa_mode` 以正常发出公告卡片；判官提示支持模式切换请求 | `src/bootstrap/bootstrap.test.ts`、`src/bystander/ActivationJudge.test.ts`、`src/bootstrap/dingtalkIngress.activation.test.ts` |
