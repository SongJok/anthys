/**
 * 外部群成员的 Stream 消息没有 senderStaffId，只能退回加密的 senderId（`$:LWCP_v1:$…`）。
 * 这种 id 既不能当 staffId 投递卡片，也不能放进 atUserIds，否则钉钉返回 400。
 */
export function isStaffUserId(value: string | undefined): boolean {
  const id = value?.trim();
  return (
    !!id &&
    !id.startsWith('$:') &&
    !id.startsWith('cid') &&
    id !== 'scheduler' &&
    id !== 'admin-api'
  );
}

/** 从 dws_event 消息中提取已反查到的真实企业员工 staffId */
export function resolvedDwsEventStaffId(message: {
  rawPayload?: Record<string, unknown>;
}): string | null {
  const raw = message.rawPayload?.senderStaffId;
  return typeof raw === 'string' && isStaffUserId(raw) ? raw.trim() : null;
}

/** 判断消息是否仍是未解析出企业员工 staffId 的 DWS 个人事件（仅含 openDingTalkId） */
export function isUnresolvedDwsEventSender(message: {
  senderStaffId: string;
  rawPayload?: Record<string, unknown>;
}): boolean {
  return (
    message.rawPayload?.source === 'dws_event' &&
    resolvedDwsEventStaffId(message) === null
  );
}
