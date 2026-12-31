import { watch, type FSWatcher } from "node:fs";
import { join } from "node:path";
import type { Provider } from "../shared/contracts";
import { readCodexIdentity, readCurrentAccount, type CodexIdentity, type CurrentAccount } from "./identity";
import { LogTailer, POLL_MS } from "./log-tailer";

const DEDUP_MS = 9_000;
const DELAY = { codex: 5_000, antigravity: 300 };

export function logProvider(line: string): Provider | undefined {
  if (/失败|未成功|\bfailed\b/i.test(line)) return;
  if (/\[Codex Switch\]\[Backend\]\s*switch_(?:codex_account|account_managed) finished\b|\[AutoSwitch\]\[Codex\]\s*自动切号完成/i.test(line)) {
    return "codex";
  }
  if (/codex|failed|(?:准备|正在|开始)保存/i.test(line)) return;
  if (/\[AutoSwitch\]\s*自动切号成功/i.test(line) ||
      /\[Antigravity\].*?(?:切(?:号|换(?:账号|账户)?)(?:完成|成功)|(?:已)?保存(?:了)?当前(?:账号|账户)|当前(?:账号|账户)(?:已保存|保存成功)|account switch(?:ed| completed)|saved current account)/i.test(line)) {
    return "antigravity";
  }
}

export class SwitchSignals {
  private codex?: CodexIdentity;
  private current?: CurrentAccount;
  private readonly timers: Partial<Record<Provider, NodeJS.Timeout>> = {};
  private readonly last: Partial<Record<Provider, number>> = {};
  private readonly lastLog: Partial<Record<Provider, number>> = {};

  constructor(
    private readonly onSwitch: (provider: Provider) => void,
    private readonly signal: AbortSignal,
  ) {
    signal.addEventListener("abort", () => {
      this.cancel("codex");
      this.cancel("antigravity");
      this.codex = this.current = undefined;
    }, { once: true });
  }

  line(line: string) {
    const provider = logProvider(line);
    if (!provider || this.signal.aborted) return;
    this.cancel(provider);
    this.lastLog[provider] = Date.now();
    this.emit(provider);
  }

  auth(identity: CodexIdentity | undefined) {
    if (!identity || this.signal.aborted) return;
    const prev = this.codex;
    if (!prev) {
      this.codex = identity;
      return;
    }
    const workspaceChanged = prev.workspace && identity.workspace && prev.workspace !== identity.workspace;
    const userChanged = prev.user && identity.user
      ? prev.user !== identity.user
      : prev.subject && identity.subject && prev.subject !== identity.subject;
    if (workspaceChanged || userChanged) {
      this.codex = identity;
      this.schedule("codex");
      return;
    }
    // During credential refresh some fields may vanish briefly. Compare only
    // corresponding fields and keep known values until the next complete read.
    this.codex = {
      workspace: identity.workspace ?? prev.workspace,
      user: identity.user ?? prev.user,
      subject: identity.subject ?? prev.subject,
    };
  }

  account(value: CurrentAccount | undefined) {
    if (!value || this.signal.aborted) return;
    if (this.current && value.emailHash !== this.current.emailHash) this.schedule("antigravity");
    this.current = value;
  }

  private cancel(provider: Provider) {
    clearTimeout(this.timers[provider]);
    delete this.timers[provider];
  }

  private recent(provider: Provider) {
    return Date.now() - (this.last[provider] ?? -Infinity) < DEDUP_MS;
  }

  private schedule(provider: Provider) {
    this.cancel(provider);
    // Suppress at observation time as well as timer expiry: a log 8s earlier
    // must still veto the Codex fallback even though it would fire at +13s.
    if (this.recent(provider) || Date.now() - (this.lastLog[provider] ?? -Infinity) < DEDUP_MS) return;
    this.timers[provider] = setTimeout(() => {
      delete this.timers[provider];
      this.emit(provider);
    }, DELAY[provider]);
  }

  private emit(provider: Provider) {
    if (this.signal.aborted || this.recent(provider)) return;
    this.last[provider] = Date.now();
    this.onSwitch(provider);
  }
}

/** Watch the parent, since atomic replacement invalidates a file watcher. */
export class Monitor {
  private readonly tail: LogTailer;
  private readonly signals: SwitchSignals;
  private readonly cockpit: string;
  private readonly authPath: string;
  private watcher?: FSWatcher;
  private interval?: NodeJS.Timeout;
  private reading?: Promise<void>;
  private dirty = false;
  private includeAuth = false;

  constructor(home: string, onSwitch: (provider: Provider) => void, private readonly signal: AbortSignal,
    private readonly readAuth = false) {
    this.cockpit = join(home, ".cockpit_tools");
    this.authPath = join(home, ".codex", "auth.json");
    this.signals = new SwitchSignals(onSwitch, signal);
    this.tail = new LogTailer({
      directory: join(this.cockpit, "logs"),
      signal,
      onLine: line => this.signals.line(line),
    });
    signal.addEventListener("abort", () => {
      clearInterval(this.interval);
      this.watcher?.close();
    }, { once: true });
  }

  start() {
    if (!this.interval && !this.signal.aborted) {
      this.interval = setInterval(() => void this.poll(), POLL_MS);
    }
    return this.poll();
  }

  async poll() {
    if (this.signal.aborted) return;
    this.ensureWatcher();
    await Promise.all([this.tail.poll(), this.readAccounts(this.readAuth)]);
  }

  private ensureWatcher() {
    if (this.watcher) return;
    try {
      const watcher = watch(this.cockpit, { persistent: false }, (_, name) => {
        if (!name || name.toLowerCase() === "current_account.json") void this.readAccounts();
      });
      this.watcher = watcher;
      watcher.on("error", () => watcher.close());
      watcher.on("close", () => {
        if (this.watcher === watcher) this.watcher = undefined;
      });
    } catch {
      // A missing directory or unsupported watcher still gets the 2s poll.
    }
  }

  private readAccounts(includeAuth = false) {
    if (this.signal.aborted) return;
    this.dirty = true;
    this.includeAuth ||= includeAuth;
    return this.reading ??= this.drainAccounts().finally(() => { this.reading = undefined; });
  }

  private async drainAccounts() {
    while (this.dirty && !this.signal.aborted) {
      this.dirty = false;
      const includeAuth = this.includeAuth;
      this.includeAuth = false;
      const [account, auth] = await Promise.all([
        readCurrentAccount(join(this.cockpit, "current_account.json")),
        includeAuth ? readCodexIdentity(this.authPath) : undefined,
      ]);
      this.signals.account(account);
      this.signals.auth(auth);
    }
  }
}
