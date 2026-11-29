import { describe, expect, it, vi } from 'vitest';
import type { DynamicConfigCenter } from '../config/DynamicConfigCenter.js';
import type { GroupActivationRegistry } from '../bystander/GroupActivationRegistry.js';
import {
  createDefaultBystanderPolicy,
  type GroupBystanderPolicy,
} from '../types/bystander-and-memory.js';
import type { ConfigChangeEvent } from '../types/admin-and-console.js';
import { closeDeactivatedGroupActivations } from './activationPolicyLifecycle.js';

function event(
  scope: 'groupPolicy' | 'defaultBystanderPolicy',
  after: Partial<GroupBystanderPolicy>,
  conversationId?: string,
): ConfigChangeEvent {
  return {
    scope,
    before: {},
    after,
    at: 1_000,
    ...(conversationId ? { conversationId } : {}),
  };
}

describe('closeDeactivatedGroupActivations', () => {
  it.each([
    { activationEnabled: false },
    { bystanderEnabled: false },
    { proactiveReplyEnabled: false },
  ])('群策略停用激活能力时关闭对应激活态：%j', async (patch) => {
    const close = vi.fn(async () => undefined);
    const policy = createDefaultBystanderPolicy('group-1', {
      activationEnabled: true,
      ...patch,
    });

    await closeDeactivatedGroupActivations(
      event('groupPolicy', policy, 'group-1'),
      {
        configCenter: {} as Pick<DynamicConfigCenter, 'getGroupPolicy' | 'listGroupPolicies'>,
        activationRegistry: {
          close,
          conversationIds: () => [],
        } as unknown as Pick<GroupActivationRegistry, 'close' | 'conversationIds'>,
      },
    );

    expect(close).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledWith('group-1');
  });

  it('群策略仍可用时保留激活态', async () => {
    const close = vi.fn(async () => undefined);
    const policy = createDefaultBystanderPolicy('group-1', {
      activationEnabled: true,
    });

    await closeDeactivatedGroupActivations(
      event('groupPolicy', policy, 'group-1'),
      {
        configCenter: {} as Pick<DynamicConfigCenter, 'getGroupPolicy' | 'listGroupPolicies'>,
        activationRegistry: {
          close,
          conversationIds: () => [],
        } as unknown as Pick<GroupActivationRegistry, 'close' | 'conversationIds'>,
      },
    );

    expect(close).not.toHaveBeenCalled();
  });

  it('全局默认停用时关闭继承默认值的群，但保留显式开启的群覆盖', async () => {
    const close = vi.fn(async () => undefined);
    const inherited = createDefaultBystanderPolicy('group-inherited', {
      activationEnabled: false,
    });
    const overridden = createDefaultBystanderPolicy('group-overridden', {
      activationEnabled: true,
    });
    const policies = [inherited, overridden];
    const configCenter = {
      listGroupPolicies: vi.fn(async () => policies),
      getGroupPolicy: vi.fn(async (conversationId: string) =>
        policies.find((policy) => policy.conversationId === conversationId) ??
        createDefaultBystanderPolicy(conversationId, { activationEnabled: false }),
      ),
    };

    await closeDeactivatedGroupActivations(
      event('defaultBystanderPolicy', { activationEnabled: false }),
      {
        configCenter,
        activationRegistry: {
          close,
          conversationIds: () => ['group-inherited', 'group-overridden'],
        },
        knownConversationIds: () => ['group-inherited'],
      },
    );

    expect(close).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledWith('group-inherited');
  });
});
