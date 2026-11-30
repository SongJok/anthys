import { existsSync, readFileSync } from 'node:fs';
import {
  MultiBotProfileSchema,
  type MultiBotProfileContract,
} from '@anthys/contracts';

export type BotProfile = MultiBotProfileContract;

export interface BotInstanceSummary {
  id: string;
  name: string;
  clientId: string;
  robotCode: string;
  cardTemplateId: string;
  enabled: boolean;
  personaName?: string;
  deptId?: string;
  allowedConversationCount: number;
  running: boolean;
}

export interface ManagedBotConnector {
  start(): Promise<void>;
  stop(): Promise<void>;
}

export type BotConnectorFactory = (
  profile: BotProfile,
) => ManagedBotConnector | Promise<ManagedBotConnector>;

/**
 * 解析 MULTI_BOT_CONFIG 环境变量或 JSON 文件路径。
 * 格式：JSON 数组（或 `{ bots: [...] }`），空值返回空数组。
 */
export function parseMultiBotConfig(rawOrPath: string | undefined): BotProfile[] {
  const raw = rawOrPath?.trim();
  if (!raw) return [];

  const text =
    !raw.startsWith('[') && !raw.startsWith('{') && existsSync(raw)
      ? readFileSync(raw, 'utf8')
      : raw;

  const parsed: unknown = JSON.parse(text);
  const list = Array.isArray(parsed)
    ? parsed
    : parsed &&
        typeof parsed === 'object' &&
        Array.isArray((parsed as { bots?: unknown }).bots)
      ? (parsed as { bots: unknown[] }).bots
      : null;

  if (!list) {
    throw new Error('MULTI_BOT_CONFIG 必须是机器人配置数组或包含 bots 数组的对象');
  }

  const profiles = list.map((item, idx) => {
    const res = MultiBotProfileSchema.safeParse(item);
    if (!res.success) {
      throw new Error(
        `MULTI_BOT_CONFIG[${idx}] 格式非法: ${res.error.issues[0]?.message ?? 'unknown'}`,
      );
    }
    return res.data;
  });

  const ids = new Set<string>();
  for (const profile of profiles) {
    if (ids.has(profile.id)) {
      throw new Error(`MULTI_BOT_CONFIG 存在重复机器人 ID: ${profile.id}`);
    }
    ids.add(profile.id);
  }
  return profiles;
}

/**
 * 多机器人实例管理器：
 * 支持在同一进程内托管多个钉钉企业应用/部门机器人，按 robotCode / conversationId 路由归属，
 * 对后台输出自动脱敏 clientSecret。
 */
export class BotInstanceManager {
  private readonly profiles = new Map<string, BotProfile>();
  private readonly connectors = new Map<string, ManagedBotConnector>();

  constructor(
    profiles: BotProfile[] = [],
    private readonly connectorFactory?: BotConnectorFactory,
  ) {
    for (const profile of profiles) {
      this.register(profile);
    }
  }

  public static fromEnv(
    env: NodeJS.ProcessEnv = process.env,
    connectorFactory?: BotConnectorFactory,
  ): BotInstanceManager {
    return new BotInstanceManager(
      parseMultiBotConfig(env.MULTI_BOT_CONFIG),
      connectorFactory,
    );
  }

  public register(profile: BotProfile): void {
    const validated = MultiBotProfileSchema.parse(profile);
    this.profiles.set(validated.id, validated);
  }

  public unregister(id: string): boolean {
    return this.profiles.delete(id);
  }

  public get(id: string): BotProfile | undefined {
    return this.profiles.get(id);
  }

  public findByRobotCode(robotCode: string): BotProfile | undefined {
    const target = robotCode.trim();
    if (!target) return undefined;
    for (const profile of this.profiles.values()) {
      if (profile.enabled && profile.robotCode === target) {
        return profile;
      }
    }
    return undefined;
  }

  public resolveForConversation(conversationId: string): BotProfile | undefined {
    const target = conversationId.trim();
    if (!target) return undefined;
    for (const profile of this.profiles.values()) {
      if (
        profile.enabled &&
        profile.allowedConversationIds?.includes(target)
      ) {
        return profile;
      }
    }
    return undefined;
  }

  public list(): BotProfile[] {
    return [...this.profiles.values()];
  }

  public listSummaries(): BotInstanceSummary[] {
    return [...this.profiles.values()].map((profile) => ({
      id: profile.id,
      name: profile.name,
      clientId: profile.clientId,
      robotCode: profile.robotCode,
      cardTemplateId: profile.cardTemplateId,
      enabled: profile.enabled,
      ...(profile.personaName ? { personaName: profile.personaName } : {}),
      ...(profile.deptId ? { deptId: profile.deptId } : {}),
      allowedConversationCount: profile.allowedConversationIds?.length ?? 0,
      running: this.connectors.has(profile.id),
    }));
  }

  public async startAll(): Promise<number> {
    if (!this.connectorFactory) return 0;
    let started = 0;
    for (const profile of this.profiles.values()) {
      if (!profile.enabled || this.connectors.has(profile.id)) continue;
      const connector = await this.connectorFactory(profile);
      await connector.start();
      this.connectors.set(profile.id, connector);
      started++;
    }
    return started;
  }

  public async stopAll(): Promise<void> {
    for (const [id, connector] of this.connectors) {
      try {
        await connector.stop();
      } finally {
        this.connectors.delete(id);
      }
    }
  }
}
