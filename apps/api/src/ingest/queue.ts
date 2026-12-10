/** Tiny in-process FIFO queue with bounded concurrency (v1; see README for the production plan). */
export class JobQueue {
  private running = 0;
  private waiting: (() => Promise<void>)[] = [];
  readonly active = new Set<string>();

  constructor(private readonly concurrency: number) {}

  add(id: string, job: () => Promise<void>): void {
    this.active.add(id);
    this.waiting.push(async () => {
      try {
        await job();
      } finally {
        this.active.delete(id);
      }
    });
    this.pump();
  }

  private pump() {
    while (this.running < this.concurrency && this.waiting.length) {
      const next = this.waiting.shift()!;
      this.running++;
      next()
        .catch(() => undefined) // jobs handle their own errors
        .finally(() => {
          this.running--;
          this.pump();
        });
    }
  }
}

export const ingestQueue = new JobQueue(2);
