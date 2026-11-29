# 群内定向会话（Sticky Session）机制设计

> 版本：v0.1（方案评审稿，不涉及代码改动）
> 日期：2026-11-28
> 适用仓库：`anthys`（钉钉智能体）
> 读者：产品、研发、运维、群管理员
> 范围声明：**本文只讨论机制与落地路径，不修改业务代码、不发送真实群消息。**
> 结论一句话：**钉钉没有“这条消息是不是在对机器人说”的原生字段；建议在现有「DWS 全量群消息 + 三级旁听漏斗」之上自研“成员级定向会话态（Sticky Session）”，用显式触发 + 反证优先 + 轻量指向判官，把“@ 一次后继续像单聊一样说话”做成受控、可退出、默认关闭、按群开启的能力。**

---

## 0. 结论与建议

### 0.1 三句话诊断

1. **平台只给了“@ 没 @ 我”，没给“是不是在跟我聊”。** 机器人回调只推送 @ 机器人的群消息；非 @ 消息要靠 DWS 个人事件长连接补齐。DWS 群事件能拿到正文、发送人展示名与 `openDingTalkId`、引用消息，但**没有** `staffId`，也**没有**“该消息在对谁说”的语义（见 §1.1、附录 A）。
2. **现有旁听链路回答的是“这条内容值不值得答”，不是“这条内容是不是对我说的”。** L1 规则层按故障词、技术词、疑问词过滤；L2 判官只判断故障/求助/事实核查或答疑模式下的提问；它天然会把“好的”“继续”“第二个方案”这类**单聊式续接语**过滤掉，也无法区分群里两个成员同时和机器人说话的场景（见 §1.2）。
3. **“限时答疑模式”解决了一半问题。** 它把群级授权、非 @ 自主作答、冷却与置信门做好了，但它是**群级、匿名、无轮次归属**的：机器人不知道刚才回答的是谁，也不会把后续短句当成同一个人的追问；回复也不点名（见 §1.3）。

### 0.2 推荐机制：三层能力

| 层 | 机制 | 作用 | 是否必须 |
| --- | --- | --- | --- |
| **会话态** | 成员级定向会话 `DirectedSession`（群 + 成员） | 记录“谁刚刚和机器人说过话”，给非 @ 消息一个滑动窗口的“对话上下文” | 必须 |
| **发言账本** | 机器人发言账本 `BotTurnLedger` | 记录机器人刚对谁说了什么、是否在等对方回答，用于识别“引用机器人”“回答机器人上一问” | 完整版必须，MVP 可后置 |
| **指向判官** | 轻量 `AddresseeJudge` + 硬信号/否决信号 | 在会话窗口内判断“这句话是对机器人、对别人，还是自言自语” | 必须（可先用启发式） |

### 0.3 分两期落地

- **MVP（建议先做）**：成员级会话 + 强/弱会话 + 现有 L2 判官增加“是否在延续与机器人的对话” + 回复点名 + TTL/预算 + 按群开关。**不引入发言账本和多会话并行**，先验证“像单聊”的体感与误答率。
- **完整版**：机器人发言账本 + 引用绑定 + 待答问题 + 多成员会话仲裁 + 控制台观测。是否继续投入，由 MVP 的误答率、续接成功率与群反馈决定。

### 0.4 三个先决条件（不解决就不要上线）

1. **身份归一**：@ 路径是 `staffId`，DWS 非 @ 路径只有 `openDingTalkId`。会话必须按统一的 `personKey` 建，否则同一个人的“@ 一次”和后续非 @ 消息对不上。现有白名单/DWS 通讯录已经能把 `openId` 反查成 `staffId`，但**还没有把解析结果用于会话、命令和回复 @**（见 §3.5）。
2. **引用字段验证**：本机 `dws event schema user_im_message_receive_group_all --flatten` 已确认事件包含 `quoted_message`（含发送人展示名、`sender_open_dingtalk_id`、正文、消息 ID），但需要真实群里验证机器人自己发出的卡片被引用时这些字段的形态。它是“引用机器人”这一最强非 @ 信号的依据（见附录 A）。
3. **回复点名能力**：群卡片只有在 `userId` 是真实 `staffId` 时才能带原生 `atUserIds`；DWS 非 @ 消息默认没有 `staffId`。要么用身份归一拿到 `staffId`，要么接受“纯文本 @昵称”的降级（见 §3.7）。

---

## 1. 问题定义

### 1.1 两条入站通道

| 通道 | 覆盖消息 | 携带字段 | 现状用途 | 代码证据 |
| --- | --- | --- | --- | --- |
| 机器人 Stream 回调 | 单聊 + 群内 **@ 机器人** 的消息 | `senderStaffId`、`isInAtList`/`atUsers`、引用、附件、`sessionWebhook` | 直接进入 AgentHarness，按 @ 消息作答 | [src/dingtalk/MessageParser.ts:337](../src/dingtalk/MessageParser.ts#L337)；`detectAtBot` 在 [MessageParser.ts:56](../src/dingtalk/MessageParser.ts#L56) |
| DWS 个人事件（`user_im_message_receive_group_all`） | 当前 DWS 账号所在群的**全部群消息**（含非 @） | `message_id`、`conversation_id`、`content`、`sender`、`sender_open_dingtalk_id`、`quoted_message`（可选）、时间 | 旁听漏斗、限时答疑、群转录归档 | [src/bystander/DwsGroupMessageListener.ts:227](../src/bystander/DwsGroupMessageListener.ts#L227)；`parseDwsGroupEvent` 在 [DwsGroupMessageListener.ts:134](../src/bystander/DwsGroupMessageListener.ts#L134) |

几个关键限制：

- **机器人回调拿不到非 @ 群消息**，这是平台行为，也是仓库里额外接 DWS 长连接的原因（[DwsGroupMessageListener.ts:227-231](../src/bystander/DwsGroupMessageListener.ts#L227)）。
- **DWS 群事件没有 `staffId`，也没有群内 `@` 列表**；`sender_open_dingtalk_id` 是当前唯一稳定发送人标识。`@` 别人的线索只能来自正文或引用结构，不能当成精确字段。
- **DWS 账号必须是系统级身份，且账号本身在目标群里**；员工个人身份不参与旁听（README「群聊旁听与主动回复」）。
- DWS 路径有 3 秒 `settleMs`，用于等待 Stream 先处理同一条 @ 消息，避免重复；非 @ 消息再进入三级漏斗的 8 秒防抢答窗口（[DwsGroupMessageListener.ts:510-551](../src/bystander/DwsGroupMessageListener.ts#L510)；[BystanderTriageEngine.ts:484-501](../src/bystander/BystanderTriageEngine.ts#L484)）。

### 1.2 现有链路回答的是“值不值得答”，不是“在对谁说”

`handleBystanderMessage` 的入口只做三件事：补群名、落会话、跑三级漏斗（[src/bootstrap/dingtalkIngress.ts:1831](../src/bootstrap/dingtalkIngress.ts#L1831)）。

三级漏斗的第一级明确排除了 @ 消息，并依次做过：

- `isTrivial`：表情、确认短语、`收到/好的/谢谢/在吗` 直接静默；
- 群忙窗：近 30 秒 12 条以上不插话；
- 冷却：普通模式按群冷却，答疑模式冷却为 0；
- 可行动信号：必须命中故障/技术/主题词，或答疑模式下命中一般疑问句；
- 防抢答等待 + 同事已回复则不插话；
- L2 判官：只允许“线上故障 / 未解决的技术求助 / 数据事实核查”（答疑模式下放宽到一般真实问题），置信度门限默认 0.82。

相关代码：[BystanderTriageEngine.ts:413-577](../src/bystander/BystanderTriageEngine.ts#L413)、`QA_MODE_COOLDOWN_SECONDS` 在 [BystanderTriageEngine.ts:60-64](../src/bystander/BystanderTriageEngine.ts#L60)、L1 可行动门槛在 [BystanderTriageEngine.ts:477-482](../src/bystander/BystanderTriageEngine.ts#L477)、L2 置信门在 [BystanderTriageEngine.ts:540-568](../src/bystander/BystanderTriageEngine.ts#L540)。

这带来三个结构性盲区：

1. **续接语被 L1 过滤**：单聊里用户会说“继续”“第二个”“按你说的改”“不对，是华东区”，这些既不命中技术词，也不一定有问号，永远到不了 L2。
2. **没有“对话归属”**：即使 L2 判定值得答，机器人也不知道这句话是在接谁的话；群内 A、B 两人先后和机器人聊天，上下文会混在一起。
3. **回复不点名**：`replyMention` 对 `proactive=true` 返回空串（[src/dingtalk/Mentions.ts:8-16](../src/dingtalk/Mentions.ts#L8)）；`runProactiveTurn` 创建卡片时也没有传 `mention`（[dingtalkIngress.ts:1665-1688](../src/bootstrap/dingtalkIngress.ts#L1665)），所以非 @ 主动回答看起来像“机器人在对全群说话”，不像“在回我”。

### 1.3 限时答疑模式解决了什么、没解决什么

已上线的 `group_qa_mode` 是群级限时授权：开启后，机器人对群内非 @ 的一般提问自主判断并回答，默认 2 小时，按群生效，被 mute 时拒绝开启（[src/tools/groups/GroupQaModeToolProvider.ts:52-135](../src/tools/groups/GroupQaModeToolProvider.ts#L52)；策略字段在 [src/types/bystander-and-memory.ts:6-33](../src/types/bystander-and-memory.ts#L6)；持久化在 [src/db/memorySchema.ts:135](../src/db/memorySchema.ts#L135)）。

它解决的是：

- 群级“允许非 @ 自动回答”的授权问题；
- 答疑窗口内的一般提问识别（放宽 `QA_QUESTION_PATTERN`）；
- 答疑窗口内取消默认 180 秒的群级回复冷却（`QA_MODE_COOLDOWN_SECONDS=0`），允许逐条作答。

它没有解决的是：

- **成员级归属**：不知道“这是 A 的追问，不是 B 的新问题”；
- **轮次连续**：不知道机器人上一轮对 A 说了什么、A 是否在回答机器人的问题；
- **非提问式续接**：“好的”“用第二个”“先这样”不会被当成对话；
- **回复指向**：回答仍然不带 @，用户不知道在回谁；
- **多人并发**：A、B 同时答疑时，群级会话串行、上下文混杂；
- **结束语义**：用户说“先这样”后，机器人仍可能在下一条疑问句上插话。

### 1.4 “像两个人单聊”需要五个条件

| # | 条件 | 现状 | 本方案对应 |
| --- | --- | --- | --- |
| 1 | 知道这句话是对机器人说 | 只有 @/引用 | 硬信号 + 会话态 + 指向判官 |
| 2 | 知道是谁在说 | @ 路径有 staffId；DWS 只有 openId | 身份归一（§3.5） |
| 3 | 知道上一轮机器人对该成员说了什么 | 旁听缓冲只存入站消息，机器人发言不在内 | 机器人发言账本（§3.6） |
| 4 | 知道现在该不该说 | 只有群级漏斗 | 会话级判定 + 预算 + 退出（§3.4/§3.9） |
| 5 | 让用户知道机器人在回自己 | 主动回复不点名 | 定向回复点名策略（§3.7） |

---

## 2. 机制选项对比

| 选项 | 做法 | 能否做到“像单聊” | 误答风险 | Token/工程成本 | 结论 |
| --- | --- | --- | --- | --- | --- |
| **A. 平台原生** | 期待钉钉提供“消息是否对人”的字段 | 不能 | — | 低 | **不存在**：机器人回调只有 @；DWS 只有全量群消息/引用，没有指向语义 |
| **B. 群级限时答疑（已有）** | 群级开关 + 放宽提问识别 | 部分 | 中 | 低 | 保留为“群级授权/兜底”，不解决归属与轮次 |
| **C. 纯内容判官升级** | 给旁听 L2 prompt 加一句“是否在对机器人说” | 部分 | 中高 | 低 | 每条都要模型判断，且 L1 会先过滤掉续接语；无会话记忆，无法表达“这次对话是我的” |
| **D. 严格引用绑定** | 只有引用机器人消息才算继续 | 接近 | 极低 | 中 | 精确但交互成本高，用户必须每次引用；适合做“严谨模式”，不适合做默认 |
| **E. 成员级粘性会话（推荐）** | 显式触发开会话，窗口内非 @ 消息按定向处理；反证优先；轻量判官 | 能 | 低-中（可控） | 中 | **推荐**：在体验、误答、成本之间最平衡 |
| **F. 引导到单聊** | @ 后机器人私聊用户继续 | 能（但换了场景） | 低 | 低 | 隐私最好，但失去群上下文，不符合“在群里继续聊”的诉求；可作为敏感话题的降级出口 |

### 2.1 为什么不能只给旁听判官加一句 prompt

- **L1 会先杀掉续接语**：`isTrivial` 直接把“好的/收到/在吗”判静默，`looksActionable` 又要求技术词或问号；不重建会话态，prompt 根本看不到这些消息。
- **判官没有“谁在说”的状态**：同一段群聊里 A 的追问和 B 的新问题在 prompt 里只是两条消息，模型无法稳定区分。
- **成本不可控**：每条非 @ 消息都调用模型，群里闲聊越多成本越高；会话态可以把判定收敛到“刚和机器人说过话的人”。
- **无法表达“结束”**：没有会话生命周期，用户说“先这样”之后，下一条疑问句仍会被当成新问题。

### 2.2 为什么不做纯引用绑定

引用机器人消息是最强的非 @ 信号，DWS 事件也提供了 `quoted_message`，但要求用户每次引用才能继续，交互成本高于“@ 一次后直接说”，不符合本需求。**正确做法是把引用作为最高优先级的硬信号，而不是唯一入口。**

### 2.3 推荐组合

> **成员级粘性会话（主机制）+ 引用/点名/@ 作为硬信号 + 群级答疑作为兜底 + 私聊迁移作为敏感话题出口。**

---

## 3. 推荐方案：群内定向会话（Sticky Session）

### 3.1 机制总览

```
                    ┌─────────────────────────────────────────────┐
Stream @ ──────────▶│                                             │
引用机器人 ────────▶│   DirectedSessionRegistry                   │
DWS 非 @ ──────────▶│   按 (conversationId, personKey) 维护会话态  │
机器人回复 ────────▶│   strong / weak / cooling / closed          │
                    └───────────────┬─────────────────────────────┘
                                    │
                     ┌──────────────┴──────────────┐
                     │                             │
              硬信号 / 会话强先验              无会话 / 否决信号
                     │                             │
                     ▼                             ▼
            ┌────────────────┐            ┌──────────────────┐
            │ 定向通道        │            │ 现有三级旁听漏斗  │
            │ (Directed Lane) │            │ (Bystander)      │
            └───────┬────────┘            └──────────────────┘
                    │
                    ▼
            ┌────────────────┐
            │ AddresseeJudge │  ← 仅歧义时调用；输入含 BotTurnLedger
            └───────┬────────┘
                    │
                    ▼
            ┌────────────────┐
            │ AgentHarness   │  ← 注入“当前对话对象 + 定向上下文”
            └───────┬────────┘
                    │
                    ▼
            ┌────────────────┐
            │ 定向回复 + 点名 │  ← 首次/多人会话用原生 @，后续可用文本前缀
            └───────┬────────┘
                    │
                    ▼
            ┌────────────────┐
            │ BotTurnLedger  │  ← 记录机器人发言、目标成员、是否在等回答
            └────────────────┘
```

核心原则：

1. **会话态只在“明确对机器人说过话”之后建立**，不从群里的普通发言推断开局，避免“越聊越粘”。
2. **先否决、再判官**：出现 @别人、引用别人、明显接别人的话，直接沉默，不调用模型。
3. **沉默是合法结果**：会话存在不等于每条都要回；纯致谢、表情、旁听内容保持安静。
4. **会话可退出、可过期、有预算**：不做“永久陪伴”，避免变成群里的噪音源。

### 3.2 会话状态机

会话键：`gs:<conversationId>:<personKey>`。同一成员在同一群最多一个会话；不同群、不同成员互不影响。

```
                 硬触发（@ / 引用机器人 / 点名机器人 / 命令）
 idle ───────────────────────────────────────────────▶ strong
   ▲                                                     │
   │                                                     │ 定向消息被回答
   │                                                     │ lastDirectedAt 刷新
   │                                                     ▼
   │                                                  strong
   │                                                     │
   │            机器人主动回答了该成员（非 @ 途径）        │ 超过 TTL 无定向交互
   └──────────── weak ◀──────────────────────────────────┤
                  │                                      ▼
                  │ 首次非 @ 续接通过判官             cooling
                  └──────────────▶ strong              │
                                                       │ 新的硬触发
                                                       ▼
                                                     strong
```

| 状态 | 建立条件 | 默认 TTL | 非 @ 消息处理 | 退出 |
| --- | --- | --- | --- | --- |
| `strong` | 成员 @ 机器人、引用机器人、点名机器人、发送需要回执的命令/审批确认 | 10 分钟（滑动） | 硬信号直接答；无否决时走判官，阈值较低 | TTL 到期、用户说“结束/先这样”、超过最大轮次、群被 mute |
| `weak` | 机器人刚主动回答了该成员的某条消息（非 @ 途径） | 3 分钟 | 首条续接需通过更高阈值判官，通过后升级为 `strong` | TTL 到期、判定为对他人说话 |
| `cooling` | `strong`/`weak` 超时 | 不再自动答 | 只作为上下文参考，不主动回复 | 新的硬触发重新进入 `strong` |
| `closed` | 用户显式结束、管理员 mute、群策略关闭、达到最大会话时长/轮次 | — | 不自动答；保留极短时间的诊断记录 | 新的硬触发重新开会话 |

补充规则：

- **最大会话时长**默认 2 小时，**最大轮次**默认 40 轮；达到后关闭并给一次“这段先到这里，需要继续时 @ 我”的收尾语（可配置为静默关闭）。
- **强会话的 TTL 从最后一次“被回答的定向消息”起算**，不是从开会话起算；这样连续追问会自然续期，停止说话后自然冷却。
- **群策略关闭/紧急静音时，所有会话立即冻结**；恢复后不自动复活，需重新硬触发。
- **QA 模式到期不直接杀死会话**，但会话回复仍受群级授权约束；没有群级授权时，会话只作为上下文，不主动发言（见 §4.2）。

### 3.3 触发与会话信号

#### 硬信号（可直接进入定向通道，不需要判官）

| 信号 | 来源 | 说明 |
| --- | --- | --- |
| `@` 机器人 | Stream 回调 `isInAtList` / `atUsers` | 现有主路径；同时打开/刷新 `strong` 会话 |
| 引用机器人的消息 | DWS `quoted_message` | 需要把 `quoted_message.sender` / `sender_open_dingtalk_id` 与机器人身份匹配；见 §3.6 |
| 正文点名机器人 | DWS 正文 | 配置机器人昵称/别名（如“点仔”“机器人”），匹配消息开头或独立称呼；默认建议先关闭，观察误触发 |
| 回答机器人刚提出的问题 | `BotTurnLedger.pendingQuestion` | 例如审批确认、补充信息、澄清问答；下一条消息高概率是回答 |
| 命令/回执 | 命令路由 | `/stop`、`/retry`、`确认`、`取消`、`/end` 等；需要身份归一才能正确归属 |

#### 否决信号（优先于一切软信号）

| 否决信号 | 说明 |
| --- | --- |
| 消息 @ 了其他成员/其他机器人/@所有人 | DWS 无 at 列表，按正文中的 `@name` 与群目录机器人名单识别；命中即沉默 |
| 引用了其他成员的消息 | `quoted_message.sender` 不是机器人 |
| 开头明确称呼其他成员 | “张三，你看下”“老王你觉得呢” |
| 紧邻他人发言且明显是接话 | “对”“同意”“哈哈”“我也觉得”；与上一条他人消息的时间差很短 |
| 群公告/合并转发/卡片/文件占位 | 当前 listener 已丢弃 JSON 载荷；卡片/转发可配置为沉默 |
| 用户明确说“不是问你/我们聊” | 同时关闭会话 |
| 另一个活跃会话刚发言，本条更像对他的回应 | 多会话仲裁（完整版） |

#### 软信号（交给判官）

- 会话处于 `strong`，且上一条定向消息距现在不超过 TTL；
- 机器人上一轮刚回答过该成员，且中间没有其他人插话；
- 消息形态是续接/补充/修正：“继续”“第二个”“按你说的”“不对，是华东区”“再查下昨天的”；
- 消息是短回答，且机器人在等该成员补充信息；
- 消息是对机器人上一轮回答的反馈（“这个不对”“再详细点”）；
- 该成员在会话内已有连续 2 轮以上定向交互（强先验）。

### 3.4 判定流水线

```
非 @ 群消息
  │
  ├─ 群策略允许？──────────────否──▶ 只归档/静默（保持现有旁听策略）
  │
  ├─ 解析 personKey 成功？──────否──▶ 不建会话；按现有旁听处理
  │
  ├─ 有活跃会话？──────────────否──▶ 现有三级旁听漏斗
  │
  ├─ 命中否决信号？────────────是──▶ 静默；会话保留（不续期）
  │
  ├─ 命中硬信号？──────────────是──▶ 定向通道（无需判官）
  │
  ├─ 启发式高置信？────────────是──▶ 定向通道（零 Token）
  │
  ├─ 启发式低置信？────────────是──▶ 静默；会话保留
  │
  └─ 歧义带 ──────────────────────▶ AddresseeJudge（小模型）
                                      │
                                      ├─ addressedToBot ≥ 阈值且 needsReply ──▶ 定向通道
                                      ├─ 明确是在对他人说 ────────────────────▶ 静默
                                      └─ 不确定 ──────────────────────────────▶ 静默（保守）
```

#### L0 硬定向

满足任一条件直接作答，不调用指向判官：

- 引用机器人的消息；
- 正文点名机器人（若启用）；
- 机器人在等该成员回答（`pendingQuestion`）；
- 命令/审批回执。

#### L1 会话启发式（零 Token）

在 `strong` 会话内，先做否决检查，再用低成本特征打分：

| 特征 | 加分/减分 |
| --- | --- |
| 上一条定向消息在 2 分钟内 | +0.25 |
| 机器人上一轮对该成员提问/等待回答 | +0.30 |
| 消息含续接词（继续/接着/上面/第二个/按这个/不对/再查） | +0.20 |
| 消息是短句（≤ 30 字）且无第三人称称呼 | +0.10 |
| 紧邻他人发言、且是确认/附和短语 | −0.40 |
| 含 `@其他名字` / “你们聊” / “不是问你” | 直接否决 |

- 分数 ≥ 0.75：直接定向；
- 分数 ≤ 0.30：静默；
- 中间：进入 L2 判官。

阈值、特征权重全部配置化；先用固定值，后续用群转录归档做离线调参。

#### L2 指向判官（低温度、小模型、JSON）

输入：

- 当前消息（发送人、正文、时间、引用）；
- 该成员与机器人的最近 N 轮定向往来（来自会话/账本）；
- 群聊最近 10–15 条（用于识别“他在对别人说”）；
- 机器人最近一条发言的目标成员与是否在等回答；
- 会话状态、已经连续几轮。

输出 JSON：

```json
{
  "addressedToBot": 0.0,
  "intent": "follow_up | clarification_answer | correction | thanks | side_conversation | new_topic | unknown",
  "needsReply": true,
  "suggestedAction": "reply | silent | close_session",
  "reason": "简短依据"
}
```

策略：

- `addressedToBot ≥ 0.70` 且 `needsReply=true`：定向作答；`weak` 会话可要求 ≥ 0.80 并升级为 `strong`；
- `intent=thanks` 或 `side_conversation`：静默，不刷新 TTL；
- `suggestedAction=close_session` 或正文明确结束：关闭会话；
- 判官异常/超时：静默（保守），会话保留到 TTL；在日志中记录 `judge_error`；
- 判官调用计入后台用量（`worker: 'director'`），与旁听判官同口径，避免成本黑盒。

> **为什么不让主 Agent 自己判断？** 非 @ 消息如果直接唤醒主 Agent，每条都要完整 ReAct，成本和延迟都不可接受；指向判官只做一次轻量分类，命中后才进入主 Agent。

### 3.5 身份归一（前置条件）

当前事实：

- @ 路径的 `senderStaffId` 是员工 `staffId`；`PersonIdentityService` 会在同一条消息同时带 `staffId` 与 `openDingTalkId` 时把两者归到同一个 `personKey`（[src/identity/PersonIdentityService.ts:105-145](../src/identity/PersonIdentityService.ts#L105)）。
- DWS 非 @ 路径的 `senderStaffId` 实际是 `openDingTalkId`（[DwsGroupMessageListener.ts:204-225](../src/bystander/DwsGroupMessageListener.ts#L204)）；`PersonIdentityService` 在只有 openId 时，若没有绑定，会登记为 `external:openId`，**不会**自动认成某个员工（[PersonIdentityService.ts:191-246](../src/identity/PersonIdentityService.ts#L191)）。
- 白名单已有 `openId → staffId` 的解析与绑定：先查已绑定关系，再通过 DWS 通讯录按姓名精确匹配，成功后把 `openId` 绑到员工（[src/whitelist/WhitelistService.ts:115-168](../src/whitelist/WhitelistService.ts#L115)；[DirectorySources.ts:371-401](../src/whitelist/DirectorySources.ts#L371)）。

建议：

1. **会话键统一用 `personKey`**，优先 `staff:<staffId>`；只有 openId 时，先尝试白名单/DWS 通讯录解析出 staffId，再建会话。
2. **解析失败时严格不建会话**：宁可要求用户再 @ 一次，也不要用昵称猜测，避免同名/冒充导致串台。可选一个默认关闭的“同群唯一昵称回退”实验开关，仅用于观测，不作为默认行为。
3. **给 DWS 消息补一个 `resolvedStaffId`**（不覆盖原始 `senderStaffId`）：
   - 命令路由、审批确认、卡片原生 @ 都使用它；
   - 原始 `rawPayload.senderOpenDingTalkId` 保留用于审计；
   - 白名单解析成功后，可调用 `PersonIdentityService.bind` 把 `open:<id>` 绑到 staff，后续灰度和多实例都能复用。
4. **外部群/外部成员**：当前白名单对无法解析的 openId 直接拒绝；定向会话也应保持这一边界，不因“像单聊”而放宽。

> **这是整个方案最容易“看起来能用、实际接不上”的地方。** 如果 @ 一次后 DWS 消息解析不到同一个人，会话就不会续接；必须先在测试群验证身份归一覆盖率。

### 3.6 机器人发言账本（Bot Turn Ledger）

现有 `GroupTranscriptBuffer` 只存入站消息（[src/bystander/GroupTranscriptBuffer.ts:55-70](../src/bystander/GroupTranscriptBuffer.ts#L55)），机器人自己的回答不在其中；`ignoreSenders` 还会把机器人自己的发言从 DWS 旁听里过滤掉（[dingtalkIngress.ts:2095-2101](../src/bootstrap/dingtalkIngress.ts#L2095)）。因此，仅靠旁听缓冲无法回答：

- 用户引用的这条消息是不是机器人说的？
- 机器人上一轮是不是在问这个成员问题？
- 机器人刚才对谁说了什么？

建议新增轻量账本（内存 + `PgSharedStateStore`，TTL 1–2 小时，关键字段可落审计表）：

```ts
interface BotTurnRecord {
  turnId: string;
  conversationId: string;
  /** 卡片 outTrackId 或文本发送回执；仅作内部关联，不是群消息 ID */
  botTurnRef: string;
  /** 目标成员；群级广播/全员通知为空 */
  targetPersonKey?: string;
  targetStaffId?: string;
  targetOpenId?: string;
  /** 触发该回答的入站消息 */
  requestMessageId?: string;
  channel: 'card' | 'text' | 'webhook';
  answerText: string;
  /** 是否以明确问题结束，或在等待用户确认/补充 */
  pendingQuestion?: { text: string; askedAt: number };
  createdAt: number;
}
```

写入点：

- `runTurn`/`runProactiveTurn` 完成后，使用最终答案与 `streamer.outTrackId` 写入；
- `replyTo`/`deliverFallbackText` 的文本兜底路径也写入；
- 审批/授权/澄清提示写入 `pendingQuestion`，用于识别“用户下一句是在回答机器人”。

用途：

1. **引用匹配**：DWS `quoted_message.sender` / `sender_open_dingtalk_id` 匹配机器人身份；若发送人字段不可靠，用“最近 3 条机器人发言 + 引用正文前缀/相似度”兜底。
2. **待答问题**：机器人刚问“你是指生产环境还是测试环境？”，成员下一句“生产”即使没有问号也应按回答处理。
3. **会话续期**：机器人回答某成员后刷新该成员的 `weak/strong` 会话。
4. **上下文注入**：把“机器人 → 该成员”的最近几轮作为高优先级对话切片，而不是混在群聊流水里。

> **卡片 API 的 `createAndDeliver` 只回传 `outTrackId`，不保证回传群消息 ID；不要假设 `quoted_message.message_id` 能直接对上 `outTrackId`。** 真实群里需要先验证引用机器人卡片时 `quoted_message` 的字段形态；验证前用发送人身份 + 内容指纹兜底。

### 3.7 回复归属与“像单聊”的交互规范

#### 群卡片投递与原生 @

- 群卡片只有在 `deliver.userId` 是真实 `staffId` 时才写 `atUserIds`（[CardStreamer.ts:976-1011](../src/dingtalk/CardStreamer.ts#L976)）；否则只做群投递。
- DWS 非 @ 消息的 `cardDeliverUserId` 为空，卡片走群维度投递；解析出 `staffId` 后，定向回复应把 `cardDeliverUserId` 设为该 `staffId`，从而同时获得原生 @ 与提醒。
- 解析不出 `staffId` 时，降级为正文前缀 `@昵称`（纯文本，不会触发提醒），并在日志中记录 `mention_fallback`。

建议的点名策略（按群可配）：

| 场景 | 策略 |
| --- | --- |
| 会话内第一次回复 | 原生 @（有 staffId）或 `@昵称` 文本前缀（无 staffId） |
| 同一会话的后续回复 | 默认不再原生 @，正文开头用 `回复 张三：` 或轻量前缀，避免每条都提醒全群 |
| 同群同时存在 2 个以上活跃会话 | **每条都原生 @**，明确归属，防串台 |
| 仅一个活跃会话且成员连续追问 | 可以只首条 @，后续靠上下文 |
| 纯致谢/表情 | 不回复；可选给原消息贴一个表情（现有 EmotionReplier 能力，需确认 openId 路径） |

#### 一次性提示

首次建立 `strong` 会话时，建议在回答末尾用一句话说明：

> “接下来 10 分钟内直接说就行，不用再 @ 我；发送「结束对话」可退出。”

只提示一次，避免每轮重复。提示可以由 ingress 在答案后追加，也可以由系统提示词让模型自然带出；前者更可控。

#### 会话内行为规范（提示词层）

- 当前对话对象是 `X`；只回应 `X` 的这句话，不要把群里其他人的发言当成 `X` 的话。
- 优先续接上一轮：能引用“刚才说的第二点”“你上一个问题”就直接引用，不要重新自我介绍。
- 回答更口语、更短；不要重复“根据群聊上下文”这类模板句。
- 用户说“好的/谢谢”时，不要输出长卡片；可以静默或一句话收尾。
- 涉及个人敏感数据、HR、权限、私密日程时，提示“这部分建议私聊我”，不在群里展开；权限边界仍按群 audience 执行，不因定向而扩大。

### 3.8 上下文与记忆

定向回复的上下文按优先级组装：

1. **当前会话切片**：该成员与机器人最近 3–6 轮定向往来（来自账本/会话），带“你/对方”标注；
2. **群最近窗口**：现有 `GroupTranscriptBuffer` 最近 N 条，帮助理解“他刚才在接谁的话”；
3. **群/成员/个人语义记忆**：沿用现有 `group_member` 与 `shareableInGroup` 规则，不扩大权限；
4. **历史摘要**：现有分层记忆。

注意：

- 群会话在存储层是 `group:<conversationId>` 共享的（[AgentHarness.ts:224-228](../src/harness/AgentHarness.ts#L224)），不能指望数据库历史天然区分“对 A 说”与“对 B 说”；会话切片必须由定向层显式注入。
- 机器人历史回答也需要带目标成员标签，否则模型会把“刚才回答 B 的内容”误当成“刚才回答 A 的内容”。账本里的 `targetPersonKey` 就是为这个准备的。
- 群转录归档（GroupTranscriptArchive）可用于离线回放和阈值调参，但不要把个人隐私内容带入评测集；评测数据需脱敏。

### 3.9 并发、合并与预算

#### 并发

- 当前 `RunControlRegistry` 按 `conversationId` 串行（[src/harness/RunControlRegistry.ts:36-46](../src/harness/RunControlRegistry.ts#L36)）：同群多人同时对话会排队，先 @ 的先完整回答。
- **阶段一保持现状**：群内串行 + 每条回答显式点名，足以保证不串台；用户能接受“前面还有 1 条问题”的排队提示。
- **阶段二再考虑按成员 lane 并行**：`laneKey = group:<cid>:<personKey>`，同一成员串行、不同成员可并行（受全局槽位限制）。风险是群记忆并发写、成本上升和多实例一致性，需单独评估；不要在第一版就做。

#### 合并

- 同一成员在 1.5–2 秒内连发多条短消息，先合并为一次推理（“在吗”+“看下这个报错”），避免逐条回卡片刷屏。
- 会话内的防抢答窗口可以从 8 秒降到 2–3 秒，保留“他人已回复则沉默”的规则；DWS 的 3 秒 settle 保留用于和 Stream 去重。
- 目标延迟：会话消息从到达至首个 token 的 P50 < 5 秒，P95 < 10 秒；超过时卡片先显示“正在看…”。

#### 预算

- 每成员每 10 分钟最多 6 次定向回复（可配），超过后只对硬信号回复，或提示“我先看前面的问题，稍后继续”；
- 每会话最多 40 轮、最长 2 小时；
- 群忙窗（30 秒 12 条）默认不拦定向会话，但保留每成员预算与群级 mute；
- 预算计数以“机器人实际回复”为准，不以“判定命中”为准，避免判官空转消耗。

### 3.10 隐私与防打扰

1. **定向不等于私密**：回复仍然发在群里，所有人可见。任何“像单聊”的设计都不能承诺隐私；敏感问题引导到单聊。
2. **不扩大数据权限**：定向会话沿用群 audience 的工具/记忆/授权边界；不因为“他刚 @ 过我”就放开个人 DWS 数据、私人日程、HR 数据。
3. **不猜身份**：默认不做昵称匹配；同名成员、外部成员、解析失败一律不建会话。
4. **反证优先**：见到 @他人、引用他人、明显接话，立即沉默；宁可少答，不可插话。
5. **可退出**：用户说“结束对话/先这样/不是问你”即关闭；管理员 `/mute` 和紧急静音优先于一切会话。
6. **可观测**：每次会话判定记录 `sessionId`、触发源、判官分数、动作与理由，便于审计与调参；日志对 openId 做截断/脱敏。
7. **不自动私聊**：不在用户不知情时把群对话迁移到单聊；只有用户明确要求时才提供单聊入口。

---

## 4. 与现有机制的组合

### 4.1 总原则

优先级从高到低：

1. 管理员 mute / 紧急静音 / 群策略关闭；
2. 命令与审批路由；
3. @ 机器人的正常问答；
4. 定向会话；
5. 群级答疑模式（ambient）；
6. 三级旁听漏斗；
7. 静默调查。

### 4.2 与限时答疑模式的关系

建议引入一个**独立的群级策略** `directedSessionEnabled`（默认 `false`），不要强迫管理员为了“@ 后继续聊”而开启“群内任何人的提问都答”的答疑模式：

| `directedSessionEnabled` | `qaModeActive` | 非 @ 消息行为 |
| --- | --- | --- |
| false | false | 现有三级旁听 |
| true | false | **仅定向会话成员**的非 @ 消息可按会话规则回答；其他人的非 @ 消息仍走旁听 |
| false | true | 现有群级答疑（所有成员提问都可能被答），无会话粘性 |
| true | true | 会话成员走定向会话（优先）；非会话成员仍可按群级答疑兜底 |

- 群级答疑仍是“允许非 @ 自动回复”的总授权之一；定向会话是更窄的成员级授权，二者可以独立开关。
- **群级旁听/主动回复总开关（`bystanderEnabled` / `proactiveReplyEnabled`）始终优先**：被管理员暂停时，定向会话只保留上下文，不产生自动回复。
- 答疑模式到期时，会话立即停止自动回复，但保留上下文；重新开启后不自动复活，需新的硬触发。
- 群被 mute 时，两者都冻结；`/unmute` 后也不自动复活已有会话。

### 4.3 与旁听/静默调查的关系

- 没有会话的成员：完全走现有旁听，不改变行为。
- 会话成员命中否决信号：静默，不进入静默调查（避免“没跟我说话却被后台调查”的观感）。
- 会话成员的消息被判为“非定向但值得关注”：可以落群转录归档，但**不**自动触发主动回复或静默调查，除非用户重新 @ 或群级答疑明确允许。

### 4.4 与命令、审批、DWS 授权的关系

- 会话内发送 `/stop`、`/retry`、`确认`、`取消`、`结束对话` 等，应先走命令路由；命令命中后不再进入指向判官。
- 审批确认的归属目前使用 `message.senderStaffId`（[dingtalkIngress.ts:882-904](../src/bootstrap/dingtalkIngress.ts#L882)）；DWS 非 @ 路径的 `senderStaffId` 是 openId，会导致“发起人校验失败”。**必须用 `resolvedStaffId` 修复**，否则“非 @ 回复确认”这一最像单聊的场景不可用。
- DWS 授权提示、审批提示、补充信息提示应写入 `pendingQuestion`，这样用户下一句“确认/生产环境/用第二个”不需要 @ 也能被正确接住。
- 命令类消息默认不打开 `weak` 会话；执行完成后可按需打开短会话，便于继续追问。

### 4.5 与群定时任务、群播报、后台任务的关系

- 这些是主动投递，不是对话；不建立定向会话。
- 后台任务完成后通过单聊通知发起人，不把结果发到群里（现有行为），避免群内串台。

---

## 5. 数据与接口（概念级）

### 5.1 会话状态对象

```ts
type DirectedSessionKind = 'strong' | 'weak';
type DirectedSessionState = 'active' | 'cooling' | 'closed';

interface DirectedSession {
  /** gs:<conversationId>:<personKey> */
  id: string;
  conversationId: string;
  personKey: string;
  kind: DirectedSessionKind;
  state: DirectedSessionState;
  /** 便于回复与审计；未知时为空 */
  staffId?: string;
  openDingTalkId?: string;
  nick: string;
  openedAt: number;
  lastDirectedAt: number;
  lastBotReplyAt?: number;
  lastBotTurnId?: string;
  turnCount: number;
  /** 机器人刚提出、等待该成员回答的问题 */
  pendingQuestion?: { turnId: string; text: string; askedAt: number };
  /** 最近判官结果，便于审计与阈值调参 */
  lastDecision?: {
    trigger: string;
    addressedToBot: number;
    intent: string;
    action: string;
    reason: string;
    at: number;
  };
  /** 会话回复预算窗口 */
  budget: { windowStartedAt: number; replies: number };
  /** 关闭原因：user / ttl / mute / policy / max_turns / max_ttl */
  closeReason?: string;
}
```

存储：

- 进程内 `Map` 作为热路径缓存；
- `PgSharedStateStore`（[src/cluster/SharedStateStore.ts:7-19](../src/cluster/SharedStateStore.ts#L7)）以 `setJson(key, session, ttl)` 持久化，TTL 覆盖会话最大寿命；
- 集群/重启后可从共享态恢复；会话是“软状态”，丢失的代价是用户需要重新 @，不要求强一致；
- 若后续需要严格审计，再落 `group_directed_sessions` 表；第一版不要为它引入复杂事务。

### 5.2 决策输出

```ts
interface DirectedDecision {
  action: 'DIRECTED_REPLY' | 'SILENT' | 'CLOSE_SESSION';
  trigger:
    | 'at_bot'
    | 'quote_bot'
    | 'name_bot'
    | 'pending_answer'
    | 'session_continuation'
    | 'session_judge'
    | 'command';
  confidence: number;
  /** 给 Harness 的定向上下文 */
  addressee: { personKey: string; nick: string; staffId?: string };
  /** 判官/启发式依据，写日志与 trace */
  rationale: string;
  /** 是否打开/刷新/关闭会话 */
  sessionEffect: 'open_strong' | 'open_weak' | 'refresh' | 'close' | 'none';
}
```

### 5.3 群策略字段

建议加到 `GroupBystanderPolicy`（[src/types/bystander-and-memory.ts:6-20](../src/types/bystander-and-memory.ts#L6)），持久化沿用现有 `memorySchema`/`configSchema`/`DynamicConfigCenter` 路径：

| 字段 | 默认 | 含义 |
| --- | --- | --- |
| `directedSessionEnabled` | `false` | 是否允许本群建立成员级定向会话 |
| `directedSessionTtlSeconds` | `600` | 强会话滑动 TTL |
| `directedSessionWeakTtlSeconds` | `180` | 弱会话 TTL |
| `directedSessionMaxTtlSeconds` | `7200` | 单会话最长寿命 |
| `directedSessionMaxTurns` | `40` | 单会话最大轮次 |
| `directedSessionConfidence` | `0.70` | 指向判官阈值（weak 建议 0.80） |
| `directedSessionMentionPolicy` | `first` | `first` / `always` / `never` |
| `directedSessionAckMode` | `silent` | `silent` / `react` / `short` |
| `directedSessionNameAddress` | `false` | 是否允许“点仔，…”点名开/续会话（先关，验证后再开） |

环境变量只做全局默认与 kill switch，例如：

```bash
GROUP_DIRECTED_SESSION_ENABLED=false
GROUP_DIRECTED_SESSION_TTL_SECONDS=600
GROUP_DIRECTED_SESSION_WEAK_TTL_SECONDS=180
GROUP_DIRECTED_SESSION_MAX_TTL_SECONDS=7200
GROUP_DIRECTED_SESSION_MAX_TURNS=40
GROUP_DIRECTED_SESSION_CONFIDENCE=0.70
GROUP_DIRECTED_SESSION_DEBOUNCE_MS=2000
GROUP_DIRECTED_SESSION_BUDGET_PER_10M=6
```

### 5.4 指标

| 指标 | 类型 | 用途 |
| --- | --- | --- |
| `group_directed_session_opened_total` | counter | 按 `trigger` 统计开会话来源 |
| `group_directed_session_closed_total` | counter | 按 `reason` 统计退出原因 |
| `group_directed_message_total` | counter | 按 `decision=hard/heuristic/judge/silent/veto` 统计 |
| `group_directed_reply_total` | counter | 按 `trigger` 统计实际回复 |
| `group_directed_judge_total` | counter | 按 `result=accept/reject/error/timeout` 统计 |
| `group_directed_judge_latency_ms` | histogram | 判官延迟 |
| `group_directed_session_turns` | histogram | 会话轮次分布 |
| `group_directed_session_tokens_total` | counter | 定向会话 token 成本 |
| `group_directed_false_positive_total` | counter | 用户说“不是问你/别插话”或卡片负反馈 |
| `group_directed_identity_unresolved_total` | counter | openId 无法归一的次数（决定体验上限） |

日志：`sessionId` 可哈希；`openId` 截断；不打印完整正文（遵循现有脱敏策略）。

### 5.5 改动点清单（文件级，不写实现）

| 模块 | 文件 | 改动方向 |
| --- | --- | --- |
| 会话注册表 | `src/bystander/DirectedSessionRegistry.ts`（新） | 状态机、TTL、预算、共享态恢复 |
| 指向判定 | `src/bystander/DirectedSessionDecider.ts`（新） | 硬信号、否决、启发式、判官 prompt 与回退 |
| 机器人发言账本 | `src/bystander/BotTurnLedger.ts`（新） | 记录机器人发言、目标、待答问题、引用匹配 |
| DWS 事件解析 | `src/bystander/DwsGroupMessageListener.ts` | 解析 `quoted_message`；保留 sender/openId；透传引用结构 |
| 入站编排 | `src/bootstrap/dingtalkIngress.ts` | @ 时开会话；非 @ 时查会话；定向回复点名；写账本；退出命令 |
| 消息类型 | `src/types/core.ts` | 增加 `resolvedStaffId`、`directedSession` 等可选字段 |
| 身份归一 | `src/identity/PersonIdentityService.ts`、`src/whitelist/WhitelistService.ts` | openId→staffId 结果用于会话/命令/回复 @；必要时桥接 alias |
| 记忆上下文 | `src/harness/AgentHarness.ts`、`src/memory/ContextAssembler.ts` | 注入定向会话切片与“当前对话对象” |
| 策略持久化 | `src/db/memorySchema.ts`、`src/db/configSchema.ts`、`src/config/DynamicConfigCenter.ts` | 增量字段与迁移 |
| 群策略工具 | `src/tools/groups/`（可新增 `GroupDirectedSessionToolProvider` 或并入 QA 工具） | 群内开关/状态查询 |
| 控制台 | `web-console/src/pages/GroupsPage.tsx` | 开关、TTL、会话数、最近触发原因 |
| 测试 | 对应 `*.test.ts` | 状态机、否决、身份失败、TTL、预算、多人会话、命令归属 |

---

## 6. 风险与缓解

| 风险 | 影响 | 缓解 |
| --- | --- | --- |
| DWS 引用字段与假设不一致 | 无法识别“引用机器人”，硬信号少一半 | 阶段 0 用真实群抓取 `quoted_message` 样本；不一致时用发送人身份 + 内容指纹兜底，并降低自动答复范围 |
| openId 无法归一 | @ 一次后会话接不上，体验断裂 | 严格不建会话；优先补白名单/DWS 通讯录解析；控制台展示未归一比例；必要时要求再 @ |
| 判官误判“在跟我说话” | 机器人插话他人的讨论，群里尴尬 | 否决优先、阈值保守、每成员预算、TTL、用户可“不是问你”关闭、管理员可一键 mute |
| 判官漏判续接 | 用户觉得“怎么又不理我” | 强会话 + 上一条定向消息 + pendingQuestion 的强先验；漏判时用户再 @ 一次即可；指标监控续接成功率 |
| 多人同时和机器人聊 | 回答串台、上下文混淆 | 每条回复点名；阶段一按群串行；阶段二按成员 lane；上下文注入当前对话对象 |
| 群消息噪音/打扰 | 群成员反感 | 默认关闭、按群开启、TTL/预算、纯致谢不回复、管理员静音 |
| Token 成本上升 | 后台判官 + 主 Agent 调用增加 | 只对会话内消息判定；启发式先过滤；判官小模型；用量入账与预算告警 |
| 隐私泄露 | 群内公开个人数据 | 不扩大 audience；敏感问题引导单聊；记忆只用 `shareableInGroup`；审计可追溯 |
| 身份冒充/同名 | 会话串到别人 | 不用昵称匹配；只用 staffId/openId 绑定；外部成员不建会话 |
| 重启/多实例丢会话 | 用户需重新 @ | 共享态 TTL 持久化；软状态可接受；关键场景可落表 |
| 与答疑模式冲突 | 双重回复/越权 | 明确优先级矩阵；会话是更窄授权；mute/到期优先 |

---

## 7. 分期与验收

### 7.1 阶段 0：字段与身份验证（0.5–1 天，必须先做）

- 在测试群采集真实 DWS 事件：普通文本、引用机器人卡片、引用他人、@他人、@所有人、机器人自己的消息、外部成员消息。
- 确认：`quoted_message` 的 `sender` / `sender_open_dingtalk_id` 是否能稳定识别机器人；机器人卡片是否出现在事件流；`content` 的形态（文本/卡片 JSON/文件）。
- 统计：`openId → staffId` 的解析成功率；不同群、不同成员的覆盖率。
- 产物：一份字段样本与结论，决定 L0 能用哪些硬信号、身份归一是否需要先补。

### 7.2 阶段 1：MVP（3–5 天）

- `DirectedSessionRegistry`：strong/weak、TTL、预算、共享态；
- 硬信号：@、引用机器人（若阶段 0 验证通过）、pendingQuestion、命令；
- 会话内 L1 启发式 + 复用现有 L2 判官（增加“是否在延续与机器人的对话”段落）；
- 定向回复点名（首次 @ / 后续文本前缀）；
- 群策略 `directedSessionEnabled` + 控制台开关 + kill switch；
- 测试：状态机、否决、过期、预算、身份失败、多人会话、命令归属。

### 7.3 阶段 2：完整版（3–4 天）

- `BotTurnLedger`：记录机器人发言、目标、待答问题、引用匹配；
- 引用绑定、机器人点名、致谢/表情处理；
- 多会话仲裁与“同群多人同时聊”的提示；
- 控制台会话观测、判官分数、误答反馈入口；
- 用 GroupTranscriptArchive 做离线回放，调阈值。

### 7.4 阶段 3：并发与多实例（2–3 天，按需）

- 按成员 lane 的软并行；
- 跨实例会话态与审计落库；
- 成本/延迟压测与灰度扩大。

### 7.5 验收用例

| # | 场景 | 期望 |
| --- | --- | --- |
| 1 | 用户在群里 @ 机器人说“你好”，机器人回复后，用户 30 秒内发“帮我看下昨天发布的报错” | 机器人接续回答，并点名该用户；不要求技术词 |
| 2 | 会话内用户发“好的，谢谢” | 不输出长卡片；会话保持；可选表情 |
| 3 | 会话内用户 @ 同事讨论，随后说“不是问你” | 第一条沉默；第二条关闭会话 |
| 4 | 会话内用户引用机器人上一条回答继续问 | 直接定向回答，不调用判官（或判官高置信） |
| 5 | 机器人刚问“生产还是测试？”，用户回“生产” | 按回答处理，不要求问号 |
| 6 | 用户 A 和 B 各自开启会话，先后发言 | 每条回答点名；内容不串；A 的个人记忆不用于回答 B |
| 7 | 会话 TTL 到期后用户继续非 @ 发言 | 不自动答；用户再 @ 后恢复 |
| 8 | 管理员 `/mute` 或紧急静音 | 会话立即冻结；不产生新回复 |
| 9 | 外部成员/未绑定 openId 发非 @ 消息 | 不建会话；保持现有拒绝/旁听行为 |
| 10 | 群里其他成员闲聊，未与机器人交互 | 机器人保持沉默；不误开会话 |
| 11 | 用户引用机器人卡片（若阶段 0 验证通过） | 即使超过 TTL 也能恢复会话 |
| 12 | 用户说“先这样，谢谢” | 关闭会话；后续非 @ 不自动答 |

### 7.6 评估方法

- **离线**：用群转录归档（脱敏）构造 100–200 条“是否对机器人说”的标注样本，回放判官与启发式，先调阈值再上线。
- **在线**：灰度 1 个测试群 1–2 周，观察：
  - 定向回复的误答率（用户反馈“不是问你”/负反馈/管理员投诉）目标 < 2%；
  - 续接成功率（用户在 TTL 内继续追问且被正确接住）目标 > 85%；
  - 会话平均轮次、TTL 到期率、身份未归一率；
  - P50/P95 延迟、每会话 token 成本。
- **回滚**：关闭 `directedSessionEnabled` 即回到现有旁听/答疑行为；无需回滚数据库。

---

## 8. 需要产品确认的决策

| # | 决策 | 建议默认 | 理由 |
| --- | --- | --- | --- |
| 1 | 是否按群开启、默认关闭 | 是，默认关闭 | 群成员接受度不同；先在一个测试群验证 |
| 2 | 会话 TTL | 强会话 10 分钟滑动，最长 2 小时；弱会话 3 分钟 | 足够覆盖一次连续问答，又不会“粘一整天” |
| 3 | 回复点名 | 首条原生 @；后续文本前缀；多人会话每条 @ | 降低提醒噪音，同时防串台 |
| 4 | 纯致谢/表情 | 不回复；可选表情 | 单聊里也不会每句“谢谢”都回一篇 |
| 5 | 点名开会话（“点仔，…”） | 第一版关闭，验证后再开 | 误触发风险高，先靠 @/引用 |
| 6 | 机器人主动回答后是否开弱会话 | 是，3 分钟弱会话，首条续接需过更高阈值 | 用户刚被回答，最容易接着问 |
| 7 | 与答疑模式的关系 | 独立开关，可组合；会话优先 | 不强迫管理员扩大群级答疑范围 |
| 8 | 多人同时对话 | 第一版群内串行 + 点名；第二阶段再评估并行 | 先保证不串台，再优化吞吐 |
| 9 | 结束语 | “结束对话/先这样/不是问你”关闭；可选一次提示 | 让用户有明确退出方式 |
| 10 | 敏感话题 | 群内不展开，提示私聊 | 群可见性无法改变 |

---

## 9. 一次完整交互示例

```
A: @点仔 你好
bot: @A 你好，我是点仔。接下来 10 分钟内直接说就行，不用再 @ 我；
     发送「结束对话」可以退出。

A: 昨天发布的那条报错帮我看下
bot: @A（定向会话）[查询日志/发布记录，流式回答……]

B: 这个报错我也看到了，像是网关超时
bot: （沉默：B 没有会话，且这是对 A 的接话）

A: 对，就是网关超时；再看下影响范围
bot: @A [继续回答，引用上一轮“网关超时”]

A: 用第二个方案，顺便把影响用户列出来
bot: @A [按第二个方案回答……]

A: 好的，谢谢
bot: （不输出长卡片；可选给 A 的消息贴一个表情）

C: @点仔 帮我查下我的年假
bot: @C 你好……（C 新建自己的会话；与 A 的会话隔离）

A: 先这样
bot: 好，先不打扰；需要我时再 @ 我。（A 的会话关闭）
```

另一个关键场景（引用恢复）：

```
（A 的会话已过期 30 分钟）
A: （引用机器人上一条回答）这里再解释一下
bot: @A 好的，接着刚才的……（引用硬信号重新打开 strong 会话）
```

---

## 附录 A：平台字段与代码证据

### A.1 DWS 群消息事件的实际字段（本机实查）

执行：

```bash
dws event schema user_im_message_receive_group_all --flatten
```

关键结果：

- 有：`message_id`、`conversation_id`、`content`、`create_time`、`sender`、`sender_open_dingtalk_id`；
- 有：`quoted_message`（可选），内部含 `message_id`、`conversation_id`、`content`、`create_time`、`sender`、`sender_open_dingtalk_id`；
- 有：`forward_messages`（可选，合并转发子消息数组）；
- **没有**：`staffId`、群内 `atUsers`/`isInAtList`、消息类型字段（只有 `type`，且固定为事件 key；正文可能是文本或 JSON）；
- 文档说明：当前用户自己发送的消息会被 self-loop 过滤；机器人消息不是当前用户发出，仍需按机器人昵称/`openBotId` 过滤（现有 `ignoreSenders` 已做）。

结论：

- **引用机器人**可以作为非 @ 的最强硬信号，但需要把 `quoted_message.sender` / `sender_open_dingtalk_id` 与机器人身份匹配；
- **@ 他人/其他机器人/@所有人**只能从正文或群目录推断，不能当精确字段；
- **身份归一**必须依赖白名单/DWS 通讯录把 openId 反查成 staffId。

### A.2 代码证据索引

| 主题 | 证据 |
| --- | --- |
| 机器人回调只推 @ 群消息 | [DwsGroupMessageListener.ts:227-231](../src/bystander/DwsGroupMessageListener.ts#L227) |
| DWS 事件解析与 sender openId | [DwsGroupMessageListener.ts:134-225](../src/bystander/DwsGroupMessageListener.ts#L134) |
| 非 @ 消息入口 | [dingtalkIngress.ts:1831-1910](../src/bootstrap/dingtalkIngress.ts#L1831) |
| 主动回复不点名 | [dingtalkIngress.ts:1665-1688](../src/bootstrap/dingtalkIngress.ts#L1665)；[Mentions.ts:8-16](../src/dingtalk/Mentions.ts#L8) |
| 群卡片原生 @ 需要 staffId | [CardStreamer.ts:976-1011](../src/dingtalk/CardStreamer.ts#L976) |
| L1 过滤续接语 | [BystanderTriageEngine.ts:447-482](../src/bystander/BystanderTriageEngine.ts#L447) |
| L2 判官类别与阈值 | [BystanderTriageEngine.ts:248-374](../src/bystander/BystanderTriageEngine.ts#L248)；[BystanderTriageEngine.ts:540-568](../src/bystander/BystanderTriageEngine.ts#L540) |
| 答疑模式字段与到期 | [types/bystander-and-memory.ts:6-33](../src/types/bystander-and-memory.ts#L6)；[memorySchema.ts:135-136](../src/db/memorySchema.ts#L135) |
| 答疑模式工具 | [GroupQaModeToolProvider.ts:52-161](../src/tools/groups/GroupQaModeToolProvider.ts#L52) |
| 群会话共享键 | [AgentHarness.ts:224-228](../src/harness/AgentHarness.ts#L224) |
| 群内串行队列 | [RunControlRegistry.ts:36-46](../src/harness/RunControlRegistry.ts#L36) |
| 旁听缓冲只存入站 | [GroupTranscriptBuffer.ts:55-70](../src/bystander/GroupTranscriptBuffer.ts#L55) |
| 身份别名归一 | [PersonIdentityService.ts:105-246](../src/identity/PersonIdentityService.ts#L105) |
| openId 白名单解析 | [WhitelistService.ts:115-168](../src/whitelist/WhitelistService.ts#L115) |
| 共享状态 TTL | [SharedStateStore.ts:7-19](../src/cluster/SharedStateStore.ts#L7) |

---

## 附录 B：一句话回答“是否引入/自研”

- **平台原生没有**“群里这条消息是不是在和机器人聊天”的能力，也没有机器人可用的 thread/会话归属字段；只能自研。
- **自研的最小正确形态不是“加一个意图分类”，而是“成员级会话态 + 反证优先 + 轻量判官 + 可退出”**。
- **先决条件是身份归一和引用字段验证**；这两件事不解决，会话会“看起来能开、实际接不上”。
- **建议先做 MVP（@/引用触发、10 分钟窗口、回复点名、按群开关）**，用测试群的误答率与续接成功率决定是否继续做账本、多会话并行和点名开会话。
- **隐私边界不变**：定向只是“注意力归属”，不是私聊；群内可见、权限不放宽、敏感话题引导单聊。