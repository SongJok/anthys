import { describe, expect, it, vi } from 'vitest';
import {
  BotInstanceManager,
  parseMultiBotConfig,
} from './BotInstanceManager.js';

describe('BotInstanceManager', () => {
  const sampleJson = JSON.stringify([
    {
      id: 'hr-bot',
      name: 'HR 助手',
      clientId: 'ding-hr-id',
      clientSecret: 'super-secret-hr',
      robotCode: 'robot-hr',
      cardTemplateId: 'tpl-hr',
      enabled: true,
      personaName: '人事顾问',
      deptId: 'dept-hr',
      allowedConversationIds: ['cid-hr-1', 'cid-hr-2'],
    },
    {
      id: 'fin-bot',
      name: '财务助手',
      clientId: 'ding-fin-id',
      clientSecret: 'super-secret-fin',
      robotCode: 'robot-fin',
      enabled: false,
    },
  ]);

  it('parses valid multi-bot JSON and ignores blank input', () => {
    expect(parseMultiBotConfig('')).toEqual([]);
    const list = parseMultiBotConfig(sampleJson);
    expect(list).toHaveLength(2);
    expect(list[0].id).toBe('hr-bot');
    expect(list[1].cardTemplateId).toBe('');
  });

  it('rejects duplicate bot IDs', () => {
    const dup = JSON.stringify([
      {
        id: 'dup',
        name: 'A',
        clientId: 'c1',
        clientSecret: 's1',
        robotCode: 'r1',
      },
      {
        id: 'dup',
        name: 'B',
        clientId: 'c2',
        clientSecret: 's2',
        robotCode: 'r2',
      },
    ]);
    expect(() => parseMultiBotConfig(dup)).toThrow(/重复机器人 ID/);
  });

  it('routes by robotCode and conversationId while redacting secrets', async () => {
    const startSpy = vi.fn(async () => {});
    const stopSpy = vi.fn(async () => {});
    const manager = new BotInstanceManager(parseMultiBotConfig(sampleJson), () => ({
      start: startSpy,
      stop: stopSpy,
    }));

    expect(manager.findByRobotCode('robot-hr')?.id).toBe('hr-bot');
    expect(manager.findByRobotCode('robot-fin')).toBeUndefined();
    expect(manager.resolveForConversation('cid-hr-2')?.id).toBe('hr-bot');

    const started = await manager.startAll();
    expect(started).toBe(1);
    expect(startSpy).toHaveBeenCalledTimes(1);

    const summaries = manager.listSummaries();
    expect(summaries).toHaveLength(2);
    expect(JSON.stringify(summaries)).not.toContain('super-secret');
    expect(summaries[0].running).toBe(true);
    expect(summaries[1].running).toBe(false);

    await manager.stopAll();
    expect(stopSpy).toHaveBeenCalledTimes(1);
    expect(manager.listSummaries()[0].running).toBe(false);
  });
});
