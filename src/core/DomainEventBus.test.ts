import { describe, expect, it, vi } from 'vitest';
import { DomainEventBus } from './DomainEventBus.js';

interface TestEvents extends Record<string, unknown> {
  'group:synced': { count: number };
  'dws:authorized': { staffId: string };
}

describe('DomainEventBus', () => {
  it('支持订阅、退订、once 与同步/异步派发', async () => {
    const bus = new DomainEventBus<TestEvents>();
    const received: number[] = [];
    const unsub = bus.on('group:synced', ({ count }) => {
      received.push(count);
    });
    bus.once('group:synced', ({ count }) => {
      received.push(count * 10);
    });

    bus.emit('group:synced', { count: 2 });
    bus.emit('group:synced', { count: 3 });
    expect(received).toEqual([2, 20, 3]);

    unsub();
    expect(bus.listenerCount('group:synced')).toBe(0);

    const asyncOrder: string[] = [];
    bus.on('dws:authorized', async ({ staffId }) => {
      await Promise.resolve();
      asyncOrder.push(staffId);
    });
    await bus.emitAsync('dws:authorized', { staffId: 's1' });
    expect(asyncOrder).toEqual(['s1']);
  });

  it('单个订阅者抛出异常不影响同事件其他订阅者', async () => {
    const warn = vi.fn();
    const bus = new DomainEventBus<TestEvents>({ warn });
    const ok = vi.fn();

    bus.on('group:synced', () => {
      throw new Error('boom');
    });
    bus.on('group:synced', ok);

    bus.emit('group:synced', { count: 5 });
    expect(ok).toHaveBeenCalledWith({ count: 5 });
    expect(warn).toHaveBeenCalledTimes(1);

    bus.clear();
    bus.on('dws:authorized', async () => {
      throw new Error('async boom');
    });
    bus.on('dws:authorized', () => {
      ok({ count: 9 });
    });
    await bus.emitAsync('dws:authorized', { staffId: 's2' });
    expect(ok).toHaveBeenCalledWith({ count: 9 });
    expect(warn).toHaveBeenCalledTimes(2);
  });
});
