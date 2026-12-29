/** The server work belongs to. Work of no server counts as one more server. */
type ServerId = string | null;
type Line = (() => Promise<void>)[];

/**
 * Work waiting in one line per server. A server's own work runs in order, one after the other. Servers take turns, so one with
 * a long line can't hold up another. Nothing is kept of a server once its work is done.
 */
export class FairQueue {
  /** The lines of servers that wait for their turn. The next one comes first. */
  private readonly lines = new Map<ServerId, Line>();
  /** The lines of servers that have their turn now. */
  private readonly running = new Map<ServerId, Line>();

  /** `atOnce` is how many servers can have their turn at the same time. */
  constructor(private readonly atOnce: number) {}

  /** Resolves or rejects like `work` does, once it ran. */
  add<T>(server: ServerId, work: () => Promise<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      const run = () => work().then(resolve, reject);
      const line = this.lineOf(server);
      if (line) line.push(run);
      else this.lines.set(server, [run]);
      this.startNext();
    });
  }

  /** How much of a server's work hasn't started. */
  waiting(server: ServerId): number {
    return this.lineOf(server)?.length ?? 0;
  }

  /** Whether a server has nothing waiting and nothing running. */
  isIdle(server: ServerId): boolean {
    return !this.lineOf(server);
  }

  private lineOf(server: ServerId): Line | undefined {
    return this.lines.get(server) ?? this.running.get(server);
  }

  private startNext(): void {
    for (const [server, line] of this.lines) {
      if (this.running.size >= this.atOnce) return;
      this.lines.delete(server);
      this.running.set(server, line);
      const run = line.shift()!;
      void run().finally(() => {
        this.running.delete(server);
        // Behind everyone who waited meanwhile.
        if (line.length > 0) this.lines.set(server, line);
        this.startNext();
      });
    }
  }
}
