/** Allows `limit` hits per key in each window. In memory, which is enough for a single process. */
export class RateLimit {
  private readonly windows = new Map<string, { endsAt: number; hits: number }>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}

  /** Counts a hit. False once the key is over its limit, until its window ends. */
  hit(key: string, now = Date.now()): boolean {
    const current = this.windows.get(key);
    if (!current || now >= current.endsAt) {
      this.windows.set(key, { endsAt: now + this.windowMs, hits: 1 });
      return true;
    }
    current.hits++;
    return current.hits <= this.limit;
  }
}
