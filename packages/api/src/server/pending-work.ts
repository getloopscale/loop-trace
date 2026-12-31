/**
 * Background work a request starts and answers without waiting for (the auto-eval enqueue of
 * an ingest, ADR D5). The response stays fast, but the work is not lost from sight: shutdown
 * waits for it before it closes the pool, and a caller can wait for the writes it caused.
 */
export class PendingWork {
  readonly #running = new Set<Promise<void>>();

  /** Track `work` until it settles. Returns `work` unchanged, so its failure stays the caller's. */
  track<T>(work: Promise<T>): Promise<T> {
    const done: Promise<void> = work.then(
      () => {
        this.#running.delete(done);
      },
      () => {
        this.#running.delete(done);
      },
    );
    this.#running.add(done);
    return work;
  }

  /** How many tracked pieces of work are still running. */
  get size(): number {
    return this.#running.size;
  }

  /** Resolves once nothing tracked is running, work tracked while waiting included. Never rejects. */
  async settled(): Promise<void> {
    while (this.#running.size > 0) {
      await Promise.all(this.#running);
    }
  }
}
