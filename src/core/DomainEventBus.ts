export interface DomainEventBusLogger {
  warn(obj: Record<string, unknown>, msg: string): void;
}

export type DomainEventListener<Payload> = (payload: Payload) => void | Promise<void>;

/**
 * 进程内强类型领域事件总线：
 * 解耦配置热更新、群目录同步、DWS 授权唤醒等跨模块协作，避免引导层出现可变延迟引用。
 * 单个订阅者异常会被隔离并记录告警，不影响同事件其他订阅者执行。
 */
export class DomainEventBus<
  EventMap extends Record<string, unknown> = Record<string, unknown>,
> {
  private readonly listeners = new Map<
    keyof EventMap,
    Set<DomainEventListener<never>>
  >();

  constructor(private readonly logger?: DomainEventBusLogger) {}

  public on<K extends keyof EventMap>(
    event: K,
    listener: DomainEventListener<EventMap[K]>,
  ): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(listener as DomainEventListener<never>);
    return () => {
      this.off(event, listener);
    };
  }

  public once<K extends keyof EventMap>(
    event: K,
    listener: DomainEventListener<EventMap[K]>,
  ): () => void {
    const wrapper: DomainEventListener<EventMap[K]> = (payload) => {
      this.off(event, wrapper);
      return listener(payload);
    };
    return this.on(event, wrapper);
  }

  public off<K extends keyof EventMap>(
    event: K,
    listener: DomainEventListener<EventMap[K]>,
  ): void {
    const set = this.listeners.get(event);
    if (!set) return;
    set.delete(listener as DomainEventListener<never>);
    if (set.size === 0) {
      this.listeners.delete(event);
    }
  }

  public listenerCount<K extends keyof EventMap>(event: K): number {
    return this.listeners.get(event)?.size ?? 0;
  }

  public emit<K extends keyof EventMap>(event: K, payload: EventMap[K]): void {
    const set = this.listeners.get(event);
    if (!set || set.size === 0) return;
    for (const listener of [...set]) {
      try {
        const result = (listener as DomainEventListener<EventMap[K]>)(payload);
        if (result && typeof (result as Promise<unknown>).then === 'function') {
          void (result as Promise<unknown>).catch((error) => {
            this.logger?.warn(
              {
                event: String(event),
                error: error instanceof Error ? error.message : String(error),
              },
              'domain event async listener failed',
            );
          });
        }
      } catch (error) {
        this.logger?.warn(
          {
            event: String(event),
            error: error instanceof Error ? error.message : String(error),
          },
          'domain event listener failed',
        );
      }
    }
  }

  public async emitAsync<K extends keyof EventMap>(
    event: K,
    payload: EventMap[K],
  ): Promise<void> {
    const set = this.listeners.get(event);
    if (!set || set.size === 0) return;
    for (const listener of [...set]) {
      try {
        await (listener as DomainEventListener<EventMap[K]>)(payload);
      } catch (error) {
        this.logger?.warn(
          {
            event: String(event),
            error: error instanceof Error ? error.message : String(error),
          },
          'domain event async listener failed',
        );
      }
    }
  }

  public clear(): void {
    this.listeners.clear();
  }
}
