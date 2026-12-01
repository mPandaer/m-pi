/**
 * 展开选择的内存存储：按会话与稳定行/条目 id 记录。
 *
 * AppShell 在等待新会话快照时会把 ChatView 移出树，组件内的状态会随之丢失；
 * 放在模块级后，切换会话再返回仍保留同一轮与工具的展开选择。页面重新载入
 * 自然回到默认收起，与设计一致。
 */

export type ChatDisclosure = ReadonlySet<string>;

const EMPTY: ChatDisclosure = new Set();
const bySession = new Map<string, ChatDisclosure>();
const listeners = new Set<() => void>();

export function subscribeChatDisclosure(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function chatDisclosureFor(sessionId: string): ChatDisclosure {
  return bySession.get(sessionId) ?? EMPTY;
}

/** 保存一次展开/收起；状态没变时不通知订阅者。 */
export function setChatDisclosure(sessionId: string, id: string, open: boolean): void {
  const current = chatDisclosureFor(sessionId);
  if (current.has(id) === open) return;
  const next = new Set(current);
  if (open) next.add(id);
  else next.delete(id);
  replaceChatDisclosure(sessionId, next);
}

export function replaceChatDisclosure(sessionId: string, next: ChatDisclosure): void {
  const current = chatDisclosureFor(sessionId);
  if (next.size === current.size && [...next].every((id) => current.has(id))) return;
  bySession.set(sessionId, next);
  for (const listener of listeners) listener();
}

/** 清空内存中的展开选择；测试之间用它隔离。 */
export function resetChatDisclosure(): void {
  bySession.clear();
  for (const listener of listeners) listener();
}
