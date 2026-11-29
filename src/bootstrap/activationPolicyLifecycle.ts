import type { DynamicConfigCenter } from '../config/DynamicConfigCenter.js';
import type { GroupActivationRegistry } from '../bystander/GroupActivationRegistry.js';
import {
  isActivationEnabled,
  type GroupBystanderPolicy,
} from '../types/bystander-and-memory.js';
import type { ConfigChangeEvent } from '../types/admin-and-console.js';

interface ActivationPolicyLifecycleDeps {
  configCenter: Pick<DynamicConfigCenter, 'getGroupPolicy' | 'listGroupPolicies'>;
  activationRegistry: Pick<GroupActivationRegistry, 'close' | 'conversationIds'>;
  knownConversationIds?: () => Iterable<string>;
  logger?: {
    warn(obj: Record<string, unknown>, msg: string): void;
  };
}

function canActivate(policy: GroupBystanderPolicy): boolean {
  return (
    isActivationEnabled(policy) &&
    policy.bystanderEnabled &&
    policy.proactiveReplyEnabled
  );
}

export async function closeDeactivatedGroupActivations(
  event: ConfigChangeEvent,
  deps: ActivationPolicyLifecycleDeps,
): Promise<void> {
  if (event.scope === 'groupPolicy') {
    const conversationId =
      event.conversationId ??
      (event.after as Partial<GroupBystanderPolicy> | null)?.conversationId;
    const policy = event.after as GroupBystanderPolicy;
    if (conversationId && policy && !canActivate(policy)) {
      await closeGroup(conversationId, deps);
    }
    return;
  }
  if (event.scope !== 'defaultBystanderPolicy') return;

  const defaultPolicy = event.after as GroupBystanderPolicy;
  if (defaultPolicy && canActivate(defaultPolicy)) return;

  const ids = new Set<string>(deps.activationRegistry.conversationIds());
  for (const conversationId of deps.knownConversationIds?.() ?? []) {
    ids.add(conversationId);
  }
  for (const policy of await deps.configCenter.listGroupPolicies()) {
    ids.add(policy.conversationId);
  }
  for (const conversationId of ids) {
    const policy = await deps.configCenter.getGroupPolicy(conversationId);
    if (!canActivate(policy)) await closeGroup(conversationId, deps);
  }
}

async function closeGroup(
  conversationId: string,
  deps: ActivationPolicyLifecycleDeps,
): Promise<void> {
  try {
    await deps.activationRegistry.close(conversationId);
  } catch (error) {
    deps.logger?.warn(
      {
        conversationId,
        error: error instanceof Error ? error.message : String(error),
      },
      'failed to close disabled group activation',
    );
  }
}
