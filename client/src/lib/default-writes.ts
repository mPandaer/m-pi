let latestWrite = 0;

export interface DefaultWriteToken {
  readonly isLatest: () => boolean;
}

/** 每次新的默认项写意图取一次令牌；更强的意图会让旧令牌失效。 */
export function beginDefaultWrite(): DefaultWriteToken {
  const token = ++latestWrite;
  return { isLatest: () => token === latestWrite };
}

export function resetDefaultWritesForTest(): void {
  latestWrite = 0;
}
