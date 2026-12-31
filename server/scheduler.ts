/** Serialize each agent first, then take one of three shared slots. */
export class Scheduler {
  private readonly tails = new Map<string, Promise<void>>();
  private readonly waiting: Array<() => void> = [];
  private active = 0;

  async run(id: string, task: () => Promise<void>) {
    const previous = this.tails.get(id) ?? Promise.resolve();
    const current = previous.then(async () => {
      if (this.active >= 3) await new Promise<void>(resolve => this.waiting.push(resolve));
      else this.active++;
      try {
        await task();
      } finally {
        const next = this.waiting.shift();
        if (next) next();
        else this.active--;
      }
    });
    const tail = current.catch(() => {});
    this.tails.set(id, tail);
    try {
      await current;
    } finally {
      if (this.tails.get(id) === tail) this.tails.delete(id);
    }
  }
}
