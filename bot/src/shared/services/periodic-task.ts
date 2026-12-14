// One in-flight task, awaited shutdown, and no timer creation after stop.
export class PeriodicTask {
  #running = false;
  #generation = 0;
  #timer: NodeJS.Timeout | null = null;
  #pending: Promise<void> | null = null;
  constructor(
    private readonly options: {
      intervalMs: number;
      run: () => Promise<void>;
      onError: (error: unknown) => Promise<void>;
      onStart?: () => void;
    },
  ) {}
  async start(): Promise<void> {
    if (this.#running) return;
    this.#running = true;
    const generation = ++this.#generation;
    await this.poll();
    if (!this.#running || generation !== this.#generation) return;
    this.#timer = setInterval(() => void this.poll(), this.options.intervalMs);
    this.options.onStart?.();
  }
  async stop(): Promise<void> {
    this.#running = false;
    this.#generation += 1;
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    await this.#pending;
  }
  async poll(): Promise<void> {
    if (this.#pending) return this.#pending;
    this.#pending = Promise.resolve().then(this.options.run).catch(this.options.onError);
    try {
      await this.#pending;
    } finally {
      this.#pending = null;
    }
  }
}
