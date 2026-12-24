/** Lets each key use up to `limit` in each window. In memory, which is enough for a single process. */
export class RateLimit {
  private readonly windows = new Map<string, { endsAt: number; used: number }>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}

  /** False when `cost` doesn't fit in what the key has left until its window ends. */
  hit(key: string, cost = 1): boolean {
    const now = Date.now();
    let current = this.windows.get(key);
    if (!current || now >= current.endsAt) {
      current = { endsAt: now + this.windowMs, used: 0 };
      this.windows.set(key, current);
    }
    if (current.used + cost > this.limit) return false;
    current.used += cost;
    return true;
  }
}
