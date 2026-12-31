import { open } from "node:fs/promises";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";

export const POLL_MS = 2_000;
const MAX_LINE = 256 * 1024;

export function localDay(date: Date): string {
  const part = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${part(date.getMonth() + 1)}-${part(date.getDate())}`;
}

interface TailOptions {
  directory: string;
  onLine: (line: string) => void;
  signal: AbortSignal;
  now?: () => Date;
  intervalMs?: number;
  chunkSize?: number;
  openFile?: typeof open;
}

/** Reopen and read by byte position. NTFS directory timestamps can lag a writer. */
export class LogTailer {
  private readonly cursors = new Map<string, LogCursor>();
  private reading?: Promise<void>;
  private interval?: NodeJS.Timeout;

  constructor(private readonly options: TailOptions) {
    options.signal.addEventListener("abort", () => {
      clearInterval(this.interval);
      this.cursors.clear();
    }, { once: true });
  }

  start() {
    if (!this.interval && !this.options.signal.aborted) {
      this.interval = setInterval(() => void this.poll(), this.options.intervalMs ?? POLL_MS);
    }
    return this.poll();
  }

  poll(): Promise<void> {
    if (this.options.signal.aborted) return Promise.resolve();
    return this.reading ??= this.readDays().finally(() => { this.reading = undefined; });
  }

  private async readDays() {
    const now = this.options.now?.() ?? new Date();
    // Cockpit can date the filename in UTC even when each entry uses local time.
    const days = new Set([localDay(now), now.toISOString().slice(0, 10)]);
    const startup = this.cursors.size === 0;
    for (const day of days) {
      if (!this.cursors.has(day)) this.cursors.set(day, new LogCursor(this.options, day, startup));
    }
    // Insertion order gives a retiring file one last read before its successor.
    for (const [day, cursor] of this.cursors) {
      if (this.options.signal.aborted) return;
      await cursor.drain();
      if (!days.has(day)) this.cursors.delete(day);
    }
  }
}

/** Each file owns its byte offset, partial UTF-8 sequence and unfinished line. */
class LogCursor {
  private fileId?: string;
  private offset = 0;
  private decoder = new StringDecoder("utf8");
  private partial = "";
  private oversized = false;

  constructor(
    private readonly options: TailOptions,
    private readonly day: string,
    private seekEnd: boolean,
  ) {}

  private reset() {
    this.offset = 0;
    this.fileId = undefined;
    this.decoder = new StringDecoder("utf8");
    this.partial = "";
    this.oversized = false;
  }

  async drain() {
    const { directory, signal, chunkSize = 64 * 1024, openFile = open } = this.options;
    const path = join(directory, "app.log." + this.day);
    try {
      const file = await openFile(path, "r");
      try {
        const stat = await file.stat({ bigint: true });
        if (signal.aborted || !stat.isFile()) return;
        const id = [stat.dev, stat.ino, stat.birthtimeNs].join("/");
        const size = Number(stat.size);
        if (id !== this.fileId || size < this.offset) this.reset();
        this.fileId = id;
        if (this.seekEnd) {
          this.offset = size;
          this.seekEnd = false;
          return;
        }
        // Probe even at apparent EOF, but do not chase an unbounded writer.
        const end = Math.max(size, this.offset + chunkSize);
        const buffer = Buffer.allocUnsafe(chunkSize);
        while (!signal.aborted && this.offset < end) {
          const length = Math.min(buffer.length, end - this.offset);
          const { bytesRead } = await file.read(buffer, 0, length, this.offset);
          if (!bytesRead || signal.aborted) break;
          this.offset += bytesRead;
          this.accept(this.decoder.write(buffer.subarray(0, bytesRead)));
        }
      } finally {
        await file.close();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        // A file first created after startup must be read from byte zero.
        this.seekEnd = false;
        // Preserve a known cursor if the same file reappears after a brief gap.
        // A new identity or a shorter file resets it on the next successful open.
      }
      // Busy or inaccessible files retain the previous cursor for the next tick.
    }
  }

  private accept(text: string) {
    let start = 0;
    while (start < text.length && !this.options.signal.aborted) {
      const newline = text.indexOf("\n", start);
      const end = newline < 0 ? text.length : newline;
      if (this.partial.length + end - start > MAX_LINE) this.oversized = true;
      if (!this.oversized) this.partial += text.slice(start, end);
      if (newline < 0) return;
      const line = this.partial;
      this.partial = "";
      const skip = this.oversized;
      this.oversized = false;
      if (!skip) this.options.onLine(line.replace(/\r$/, ""));
      start = end + 1;
    }
  }
}
