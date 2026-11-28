export interface LoginRateLimiterOptions {
  windowMs?: number;
  maxFailures?: number;
  now?: () => number;
}

export class LoginRateLimiter {
  private readonly failures = new Map<string, number[]>();
  private readonly windowMs: number;
  private readonly maxFailures: number;
  private readonly clock: () => number;

  constructor(options: LoginRateLimiterOptions = {}) {
    this.windowMs = options.windowMs ?? 300_000;
    this.maxFailures = options.maxFailures ?? 5;
    this.clock = options.now ?? Date.now;
  }

  allow(ip: string): boolean {
    return this.activeFailures(ip, this.clock()).length < this.maxFailures;
  }

  recordFailure(ip: string): void {
    const now = this.clock();
    const recent = this.activeFailures(ip, now);
    recent.push(now);
    this.failures.set(ip, recent);
  }

  reset(ip: string): void {
    this.failures.delete(ip);
  }

  private activeFailures(ip: string, now: number): number[] {
    const cutoff = now - this.windowMs;
    const existing = this.failures.get(ip);
    const recent = (existing ?? []).filter((timestamp) => timestamp > cutoff);
    if (recent.length === 0) this.failures.delete(ip);
    else if (existing) this.failures.set(ip, recent);
    return recent;
  }
}
