import { describe, expect, it, vi } from 'vitest';
import { CommandRouter, parseCommand, type CommandRuntime } from './CommandRouter.js';
import type { InboundMessage } from '../types/core.js';

function message(overrides: Partial<InboundMessage> = {}): InboundMessage {
  return {
    messageId: 'msg-1',
    conversationId: 'cid-1',
    conversationType: '1',
    senderStaffId: 'staff-1',
    senderNick: '张三',
    isAtBot: true,
    text: '/help',
    rawPayload: {},
    timestamp: 0,
    ...overrides,
  };
}

function runtime(overrides: Partial<CommandRuntime> = {}): {
  router: CommandRouter;
  replies: string[];
  calls: Record<string, unknown[]>;
} {
  const replies: string[] = [];
  const calls: Record<string, unknown[]> = {
    stop: [],
    retry: [],
    reset: [],
    mute: [],
    feedback: [],
    remind: [],
    reports: [],
  };
  const base: CommandRuntime = {
    isAdmin: () => true,
    stopRun: (cid) => {
      calls.stop.push(cid);
      return 1;
    },
    retryLast: async (cid) => {
      calls.retry.push(cid);
      return 'started';
    },
    resetConversation: async (msg) => {
      calls.reset.push(msg.messageId);
    },
    status: () => '模型：openai / gpt-4o',
    lastTrace: async () => '最近一次执行：刚刚',
    dwsStatus: () => '本人 DWS 授权：已授权',
    dwsLogin: async () => '已发起本人 DWS 设备授权。',
    dwsConsent: async () => '当前状态：尚未同意',
    dwsLogout: async () => '已清除你本机的 DWS 登录态。',
    dwsSystemStatus: () => '系统级 DWS 授权：已授权',
    dwsSystemLogin: async () => '已发起系统级 DWS 设备授权。',
    setMuted: async (cid, muted) => {
      calls.mute.push([cid, muted]);
    },
    recordFeedback: async (input) => {
      calls.feedback.push(input);
    },
    confirmAction: async () => '已执行写操作。',
    cancelAction: async () => '已取消待确认的操作。',
    remind: async (msg, args) => {
      calls.remind.push([msg.messageId, args]);
      return '已设置提醒。';
    },
    reports: async (msg, args) => {
      calls.reports.push([msg.messageId, args]);
      return '已创建定时报告。';
    },
    submitJob: async (msg, prompt) => {
      calls.job = calls.job ?? [];
      calls.job.push([msg.messageId, prompt]);
      return `已提交后台任务 ${prompt.slice(0, 4)}。`;
    },
    submitWorker: async (msg, worker, prompt) => {
      calls.worker = calls.worker ?? [];
      calls.worker.push([msg.messageId, worker, prompt]);
      return `已提交 ${worker} Worker 任务。`;
    },
    tasks: async (msg, args) => {
      calls.tasks = calls.tasks ?? [];
      calls.tasks.push([msg.messageId, args]);
      return `任务命令：${args.join(' ')}`;
    },
    group: async (msg, args) => {
      calls.group = calls.group ?? [];
      calls.group.push([msg.messageId, args]);
      return `群工作区命令：${args.join(' ')}`;
    },
    pref: async (msg, args) => {
      calls.pref = calls.pref ?? [];
      calls.pref.push([msg.messageId, args]);
      return `个人偏好命令：${args.join(' ')}`;
    },
    privacy: async (msg, args) => {
      calls.privacy = calls.privacy ?? [];
      calls.privacy.push([msg.messageId, args]);
      return `跨群授权命令：${args.join(' ')}`;
    },
    memory: async (msg, args) => {
      calls.memory = calls.memory ?? [];
      calls.memory.push([msg.messageId, args]);
      return `个人记忆命令：${args.join(' ')}`;
    },
    listJobs: async () => '本会话暂无后台任务。',
    jobStatus: async (_msg, id) => `任务 ${id} 详情。`,
    cancelJob: async (_msg, id) => `已取消后台任务 ${id}。`,
    resumeJob: async (_msg, id, note) =>
      note ? `已恢复后台任务 ${id}：${note}` : `已恢复后台任务 ${id}。`,
    reply: async (_message, text) => {
      replies.push(text);
    },
    ...overrides,
  };
  return { router: new CommandRouter(base), replies, calls };
}

describe('parseCommand', () => {
  it('支持半角/全角斜杠与参数，以及简单中文确认与授权口令', () => {
    expect(parseCommand('  /feedback 回答不准  ')).toEqual({
      name: 'feedback',
      args: ['回答不准'],
      raw: '/feedback 回答不准',
    });
    expect(parseCommand('／stop')?.name).toBe('stop');
    expect(parseCommand('你好 /stop')).toBeNull();
    expect(parseCommand('确认')).toEqual({
      name: 'confirm',
      args: [],
      raw: '确认',
    });
    expect(parseCommand('「确认」')?.name).toBe('confirm');
    expect(parseCommand('取消')?.name).toBe('cancel');
    expect(parseCommand('放弃')?.name).toBe('cancel');
    expect(parseCommand('授权')?.name).toBe('dws-login');
    expect(parseCommand('重新授权')?.name).toBe('dws-login');
    expect(parseCommand('授权状态')?.name).toBe('dws-status');
    expect(parseCommand('授权范围')).toEqual({
      name: 'dws-consent',
      args: [],
      raw: '授权范围',
    });
    expect(parseCommand('同意授权')).toEqual({
      name: 'dws-consent',
      args: ['agree'],
      raw: '同意授权',
    });
    expect(parseCommand('允许写操作')).toEqual({
      name: 'dws-consent',
      args: ['write'],
      raw: '允许写操作',
    });
    expect(parseCommand('改回只读')).toEqual({
      name: 'dws-consent',
      args: ['read'],
      raw: '改回只读',
    });
    expect(parseCommand('撤销授权')).toEqual({
      name: 'dws-consent',
      args: ['revoke'],
      raw: '撤销授权',
    });
    expect(parseCommand('退出授权')?.name).toBe('dws-logout');
  });
});

describe('CommandRouter', () => {
  it('普通文本不拦截', async () => {
    const { router } = runtime();
    expect(await router.tryHandle(message({ text: '你好' }))).toBe(false);
  });

  it('投递前校验失主时抑制回复，成功回复后通知 lease', async () => {
    const denied = runtime();
    await denied.router.tryHandle(message({ text: '/help' }), async () => false);
    expect(denied.replies).toEqual([]);

    const allowed = runtime();
    const onReply = vi.fn(async () => {});
    await allowed.router.tryHandle(message({ text: '/help' }), async () => true, onReply);
    expect(allowed.replies).toHaveLength(1);
    expect(onReply).toHaveBeenCalledOnce();
  });

  it('命令回复发送失败或抛错时不登记已投递', async () => {
    const failed = runtime({ reply: async () => false });
    const failedMarker = vi.fn(async () => {});
    await expect(failed.router.tryHandle(
      message({ text: '/help' }),
      async () => true,
      failedMarker,
    )).resolves.toBe(true);
    expect(failedMarker).not.toHaveBeenCalled();

    const broken = runtime({ reply: async () => { throw new Error('send failed'); } });
    const brokenMarker = vi.fn(async () => {});
    await expect(broken.router.tryHandle(
      message({ text: '/help' }),
      async () => true,
      brokenMarker,
    )).rejects.toThrow('send failed');
    expect(brokenMarker).not.toHaveBeenCalled();
  });

  it('/help /status /trace 返回文本', async () => {
    const { router, replies } = runtime();
    await router.tryHandle(message({ text: '/help' }));
    await router.tryHandle(message({ text: '/status' }));
    await router.tryHandle(message({ text: '/trace' }));
    expect(replies[0]).toContain('/feedback');
    expect(replies[1]).toContain('gpt-4o');
    expect(replies[2]).toContain('最近一次执行');
  });

  it('/stop 命中运行与未命中运行给出不同提示', async () => {
    const { router, replies, calls } = runtime();
    await router.tryHandle(message({ text: '/stop' }));
    expect(calls.stop).toEqual(['cid-1']);
    expect(replies[0]).toContain('已停止');

    const idle = runtime({ stopRun: () => 0 });
    await idle.router.tryHandle(message({ text: '/stop' }));
    expect(idle.replies[0]).toContain('没有进行中');

    const queued = runtime({ stopRun: () => 3 });
    await queued.router.tryHandle(message({ text: '/stop' }));
    expect(queued.replies[0]).toContain('已停止');
    expect(queued.replies[0]).toContain('2 条排队');
  });

  it('自然语言「停止/暂停/关闭」立即中止当前回答，不排队', async () => {
    for (const text of ['停止', '暂停一下', '关闭当前任务', '别跑了', '停止当前任务']) {
      const { router, replies, calls } = runtime();
      const handled = await router.tryHandle(message({ text }));
      expect(handled, `应拦截: ${text}`).toBe(true);
      expect(calls.stop, `应调用 stopRun: ${text}`).toEqual(['cid-1']);
      expect(replies[0]).toContain('已停止');
    }
  });

  it('「取消」仍走待确认操作取消，普通问题不被拦截', async () => {
    const cancel = runtime();
    await cancel.router.tryHandle(message({ text: '取消' }));
    expect(cancel.calls.stop).toEqual([]);
    expect(cancel.replies[0]).toContain('已取消待确认的操作');

    const question = runtime();
    const handled = await question.router.tryHandle(
      message({ text: '如何停止一个进程' }),
    );
    expect(handled).toBe(false);
    expect(question.calls.stop).toEqual([]);
  });

  it('/reset 与 /retry 调用运行时', async () => {
    const { router, replies, calls } = runtime();
    await router.tryHandle(message({ text: '/reset' }));
    await router.tryHandle(message({ text: '/retry' }));
    expect(calls.reset).toEqual(['msg-1']);
    expect(calls.retry).toEqual(['cid-1']);
    expect(replies[1]).toContain('重新执行');
  });

  it('群聊 /mute 仅管理员可用', async () => {
    const group = message({ text: '/mute', conversationType: '2' });
    const denied = runtime({ isAdmin: () => false });
    await denied.router.tryHandle(group);
    expect(denied.calls.mute).toEqual([]);
    expect(denied.replies[0]).toContain('只有管理员');

    const allowed = runtime();
    await allowed.router.tryHandle(group);
    expect(allowed.calls.mute).toEqual([['cid-1', true]]);
  });

  it('/feedback 需要内容并记录', async () => {
    const { router, replies, calls } = runtime();
    await router.tryHandle(message({ text: '/feedback' }));
    expect(replies[0]).toContain('用法');
    await router.tryHandle(message({ text: '/feedback 答案不准确' }));
    expect(calls.feedback[0]).toMatchObject({
      conversationId: 'cid-1',
      staffId: 'staff-1',
      text: '答案不准确',
    });
  });

  it('/confirm 与 /cancel 调用确认运行时', async () => {
    const confirm = runtime({
      confirmAction: async () => '已执行 `create_ticket`。',
    });
    await confirm.router.tryHandle(message({ text: '/confirm' }));
    expect(confirm.replies[0]).toContain('已执行');

    const cancel = runtime({
      cancelAction: async () => '已取消待确认的操作。',
    });
    await cancel.router.tryHandle(message({ text: '/cancel' }));
    expect(cancel.replies[0]).toContain('已取消');
  });

  it('/remind 与 /report 转发给个人助手运行时', async () => {
    const { router, calls, replies } = runtime();
    await router.tryHandle(message({ text: '/remind 25分钟后 开会' }));
    await router.tryHandle(message({ text: '/report daily 09:00' }));
    expect(calls.remind).toEqual([['msg-1', ['25分钟后', '开会']]]);
    expect(calls.reports).toEqual([['msg-1', ['daily', '09:00']]]);
    expect(replies[0]).toContain('已设置提醒');
    expect(replies[1]).toContain('已创建定时报告');
  });

  it('/job 系列转发给后台任务运行时', async () => {
    const { router, calls, replies } = runtime();
    await router.tryHandle(message({ text: '/job' }));
    expect(replies[0]).toContain('用法');
    await router.tryHandle(
      message({ text: '/job 整理本周客户反馈并输出结论' }),
    );
    expect(calls.job).toEqual([
      ['msg-1', '整理本周客户反馈并输出结论'],
    ]);
    expect(replies[1]).toContain('已提交后台任务');

    await router.tryHandle(message({ text: '/jobs' }));
    expect(replies[2]).toContain('暂无后台任务');

    await router.tryHandle(message({ text: '/job-status 1234abcd' }));
    expect(replies[3]).toContain('1234abcd');

    await router.tryHandle(message({ text: '/job-cancel 1234abcd' }));
    expect(replies[4]).toContain('已取消');
  });

  it('/job-resume 转发任务 ID 与补充要求', async () => {
    const resumed: unknown[] = [];
    const { router, replies } = runtime({
      resumeJob: async (msg, id, note) => {
        resumed.push([msg.messageId, id, note]);
        return note ? `已恢复 ${id}：${note}` : `已恢复 ${id}。`;
      },
    });
    await router.tryHandle(message({ text: '/job-resume' }));
    expect(replies[0]).toContain('用法');
    await router.tryHandle(
      message({ text: '/job-resume 1234abcd 只基于已有信息作答' }),
    );
    expect(resumed).toEqual([
      ['msg-1', '1234abcd', '只基于已有信息作答'],
    ]);
    expect(replies[1]).toContain('已恢复 1234abcd');
  });

  it('/worker 校验 Worker 名称并转发需求', async () => {
    const { router, calls, replies } = runtime();
    await router.tryHandle(message({ text: '/worker' }));
    expect(replies[0]).toContain('research|ops|report');
    await router.tryHandle(message({ text: '/worker unknown 查一下网关' }));
    expect(replies[1]).toContain('research|ops|report');
    expect(calls.worker).toBeUndefined();

    await router.tryHandle(
      message({ text: '/worker Research 查一下网关超时原因' }),
    );
    expect(calls.worker).toEqual([
      ['msg-1', 'research', '查一下网关超时原因'],
    ]);
    expect(replies[2]).toContain('research Worker');
  });

  it('/task 转发任务线程参数', async () => {
    const { router, calls, replies } = runtime();
    await router.tryHandle(
      message({ text: '/task new 整理本周客户反馈并输出结论' }),
    );
    expect(calls.tasks).toEqual([
      ['msg-1', ['new', '整理本周客户反馈并输出结论']],
    ]);
    expect(replies[0]).toContain('任务命令');
  });

  it('未知指令给出帮助提示', async () => {
    const { router, replies } = runtime();
    await router.tryHandle(message({ text: '/deploy' }));
    expect(replies[0]).toContain('/help');
  });

  it('/dws-status 人人可用，/dws-login 仅单聊，系统级授权仅管理员', async () => {
    const user = runtime({
      isAdmin: () => false,
      dwsStatus: () => '本人 DWS 授权：尚未同意授权',
    });
    await user.router.tryHandle(message({ text: '/dws-status' }));
    expect(user.replies[0]).toContain('本人 DWS 授权');

    await user.router.tryHandle(
      message({ text: '/dws-login', conversationType: '2' }),
    );
    expect(user.replies[1]).toContain('单聊');

    const denied = runtime({ isAdmin: () => false });
    await denied.router.tryHandle(message({ text: '/dws-system' }));
    await denied.router.tryHandle(message({ text: '/dws-system-login' }));
    expect(denied.replies[0]).toContain('只有管理员');
    expect(denied.replies[1]).toContain('只有管理员');

    const allowed = runtime({
      dwsLogin: async () => '已发起本人 DWS 设备授权，授权码：HVSD-BJVT',
      dwsConsent: async () => '已记录同意',
      dwsLogout: async () => '已清除登录态',
      dwsSystemStatus: () => '系统级 DWS 授权：已授权',
    });
    await allowed.router.tryHandle(message({ text: '/dws-login' }));
    await allowed.router.tryHandle(message({ text: '/dws-consent agree' }));
    await allowed.router.tryHandle(message({ text: '/dws-logout' }));
    await allowed.router.tryHandle(message({ text: '/dws-system' }));
    expect(allowed.replies[0]).toContain('HVSD-BJVT');
    expect(allowed.replies[1]).toContain('同意');
    expect(allowed.replies[2]).toContain('清除');
    expect(allowed.replies[3]).toContain('系统级');
  });
});
