import type { PaseoAgent, PaseoApi } from "@getpaseo/client";
import type { PluginHookEvents, PluginNotifications } from "@getpaseo/plugin/server";
import { providers, type Provider, type ReloadRequest, type Status, type Summary } from "../shared/contracts";
import { defaults, inScope, type Preferences } from "../shared/preferences";
import { canResume, idleQuota, latestErrors, providerMatches, recent, ResumeGuard, vetoed } from "./resume";
import { report, type Stage } from "./diagnostics";
import { Scheduler } from "./scheduler";

const workers = [
  "personal-assistants.memory-extractor",
  "personal-assistants.event-run",
  "plugin.worker",
];
const openStatuses = ["idle", "running", "initializing", "error"] as const;
const maxFailures = 512;
type Failure = { message: string; code?: string; at: number; turnId: string | null };
type Batch = {
  switchId: number;
  scanVersion: number;
  autoResume: boolean;
  options: Preferences;
  attempted: Set<string>;
  stats: Summary;
  issue?: string;
};
type Work = { batch: Batch; provider: Provider; blocked: boolean };
type Session = { version: number; running?: { turnId: string | null }; latest: number; resumedQuotaTurn?: string };

function eligible(agent: Pick<PaseoAgent, "provider" | "metadata">, provider: Provider) {
  return providerMatches(agent.provider, provider) &&
    !workers.some(key => agent.metadata?.[key] != null && agent.metadata[key] !== false);
}

function busy(agent: PaseoAgent) {
  return agent.status === "running" || agent.status === "initializing" ||
    !!agent.activeTurn || !!agent.nextTurnPending;
}

function record(batch: Batch, stage: Stage, error: unknown) {
  batch.issue = report(stage, error, batch.options.language);
}

export class Reloader {
  private readonly sessions = new Map<string, Session>();
  private readonly pendingReloadAfterTurn = new Map<string, Work>();
  private readonly failures = new Map<string, Failure>();
  private readonly scheduler = new Scheduler();
  private readonly guard = new ResumeGuard();
  private readonly lastSwitchAt: Status["lastSwitchAt"] = { codex: null, antigravity: null };
  private sequence = 0;
  private turnVersion = 0;
  private last?: Batch;

  constructor(
    private readonly notifications: PluginNotifications,
    private readonly signal: AbortSignal,
    private readonly background: PaseoApi,
    private options: Preferences = defaults,
  ) {}

  configure(options: Preferences) {
    // A settings revision invalidates all previously queued work and evidence.
    this.options = options;
    for (const id of this.pendingReloadAfterTurn.keys()) this.takePending(id);
    this.failures.clear();
  }

  switched(provider: Provider) {
    if (!this.options.monitor || this.signal.aborted) return;
    this.lastSwitchAt[provider] = Date.now();
    void this.reload({ provider, autoResumeErrored: this.options.autoResume });
  }

  status(): Status {
    return {
      running: this.options.monitor && !this.signal.aborted,
      sdkReady: !!this.background && !this.signal.aborted,
      lastSwitchAt: { ...this.lastSwitchAt },
      pendingReloadAfterTurn: this.pendingReloadAfterTurn.size,
      lastReload: this.last ? { ...this.last.stats } : null,
    };
  }

  private session(id: string) {
    let state = this.sessions.get(id);
    if (!state) {
      state = { version: 0, latest: 0 };
      this.sessions.set(id, state);
    }
    return state;
  }

  private takePending(id: string) {
    const work = this.pendingReloadAfterTurn.get(id);
    if (work) {
      this.pendingReloadAfterTurn.delete(id);
      work.batch.stats.deferred--;
    }
    return work;
  }

  forget(id: string) {
    this.sessions.delete(id);
    this.takePending(id);
    this.failures.delete(id);
    this.guard.clear(id);
  }

  before({ agent, turnId }: PluginHookEvents["agent.turn.before"]) {
    if (this.signal.aborted || !providers.some(p => eligible(agent, p))) return;
    const state = this.session(agent.id);
    state.running = { turnId };
    state.version = ++this.turnVersion;
    this.failures.delete(agent.id);
  }

  async after({ agent, turnId, outcome }: PluginHookEvents["agent.turn.after"], api = this.background) {
    const { id } = agent;
    if (this.signal.aborted) return;
    if (!providers.some(p => eligible(agent, p))) return this.forget(id);
    const state = this.session(id);
    if (state.running?.turnId && turnId && state.running.turnId !== turnId) return;
    state.running = undefined;
    state.version = ++this.turnVersion;
    this.failures.delete(id);
    if (this.options.monitor && this.options.autoResume && outcome.kind !== "completed") {
      const error = outcome.kind === "failed" ? outcome.error : { message: "canceled" };
      this.failures.set(id, { message: error.message, code: error.code, at: Date.now(), turnId });
      if (this.failures.size > maxFailures) this.failures.delete(this.failures.keys().next().value!);
    }

    const work = this.takePending(id);
    if (!work || !eligible(agent, work.provider)) return;
    // Consume the flag synchronously, before an SDK call can start another turn.
    await this.enqueue(id, state, work, api);
  }

  async reload({ provider, autoResumeErrored }: ReloadRequest, api = this.background): Promise<Summary> {
    const stats = { provider, reloaded: 0, deferred: 0, resumed: 0, skippedClosed: 0, failed: 0 };
    const batch: Batch = {
      switchId: ++this.sequence, scanVersion: this.turnVersion,
      options: this.options,
      autoResume: this.options.monitor && this.options.autoResume && autoResumeErrored,
      attempted: new Set(), stats,
    };
    const targets = provider === "all" ? providers : [provider] as const;
    if (!api || this.signal.aborted) return { ...stats, failed: 1 };
    for (const p of targets) {
      if (this.signal.aborted || batch.options !== this.options) break;
      try {
        const result = await api.providers.refresh({ providers: [p] });
        if (result.acknowledged === false) record(batch, "refresh", "not acknowledged");
      } catch (error) {
        record(batch, "refresh", error);
      }
    }

    // Finish paging before mutating sessions. Reload can change their sort order.
    batch.scanVersion = this.turnVersion;
    const selected = new Map<string, { agent: PaseoAgent; provider: Provider; state: Session }>();
    const seen = new Set<string>();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    try {
      while (!this.signal.aborted && batch.options === this.options) {
        const page = await api.agents.list({
          includeBackground: true,
          filter: { includeArchived: false, excludeSubagents: false, statuses: [...openStatuses] },
          page: { limit: 100, cursor },
        });
        if (batch.options !== this.options || this.signal.aborted) break;
        for (const { agent, project } of page.entries) {
          if (!inScope(batch.options, project?.projectKey)) continue;
          const p = targets.find(value => eligible(agent, value));
          if (!p || agent.archivedAt || seen.has(agent.id)) continue;
          seen.add(agent.id);
          if (agent.status === "closed") {
            stats.skippedClosed++;
            continue;
          }
          if (!openStatuses.includes(agent.status)) continue;
          const state = this.session(agent.id);
          if (state.latest > batch.switchId) continue;
          state.latest = batch.switchId;
          selected.set(agent.id, { agent, provider: p, state });
        }
        if (!page.pageInfo.hasMore) break;
        const next = page.pageInfo.nextCursor;
        if (!next || cursors.has(next)) throw new Error("Invalid pagination");
        cursors.add(next);
        cursor = next;
      }
    } catch (error) {
      stats.failed++;
      record(batch, "list", error);
    }

    await Promise.all(Array.from(selected, ([id, { agent, provider, state }]) => {
      const work = { batch, provider, blocked: agent.pendingPermissions.length > 0 };
      return this.enqueue(id, state, work, api, agent);
    }));
    // Freeze the RPC and single notification together. Status continues to
    // reflect completions of the most recent batch's deferred work.
    const summary = { ...stats };
    if (!this.signal.aborted && batch.options === this.options) {
      if (!this.last || this.last.switchId < batch.switchId) this.last = batch;
      await this.notify(summary, batch.issue);
    }
    return summary;
  }

  private enqueue(id: string, state: Session, work: Work, api: PaseoApi, listed?: PaseoAgent) {
    return this.scheduler.run(id, async () => {
      try {
        await this.process(id, state, work, api, listed);
      } catch (error) {
        work.batch.stats.failed++;
        record(work.batch, "snapshot", error);
      }
    });
  }

  private async process(id: string, state: Session, work: Work, api: PaseoApi, listed?: PaseoAgent): Promise<void> {
    const { batch, provider } = work;
    const { stats } = batch;
    const valid = () => !this.signal.aborted && batch.options === this.options &&
      this.sessions.get(id) === state &&
      state.latest === batch.switchId;
    if (!valid()) return;
    this.takePending(id);
    const defer = () => {
      this.pendingReloadAfterTurn.set(id, work);
      stats.deferred++;
    };
    if (state.running) return defer();

    const ref = api.agents.ref(id);
    const current = async () => {
      const entry = await ref.refresh();
      if (!valid() || !inScope(batch.options, entry?.project?.projectKey)) return;
      const snapshot = entry?.agent;
      if (!snapshot || snapshot.id !== id || !eligible(snapshot, provider) || snapshot.archivedAt) return;
      if (snapshot.status === "closed") {
        stats.skippedClosed++;
        return;
      }
      if (!openStatuses.includes(snapshot.status)) return;
      if (snapshot.pendingPermissions.length) work.blocked = true;
      if (state.running || busy(snapshot)) return defer();
      return snapshot;
    };

    let version: number;
    let resume: boolean;
    let quotaTurn: string | undefined;
    do {
      version = state.version;
      resume = false;
      quotaTurn = undefined;
      // A before/after notification during paging, slot acquisition or timeline
      // lookup invalidates all earlier evidence, including the original list row.
      const original = version <= batch.scanVersion ? listed : undefined;
      const agent = await current();
      if (!agent || !valid()) return;
      const failure = this.failures.get(id);
      if (batch.autoResume && !work.blocked && agent.status === "error" &&
          (original ? original.status !== "idle" : !!failure)) {
        const errors = await latestErrors(ref, provider, failure?.turnId);
        if (!valid()) return;
        const fresh = await current();
        if (!fresh || !valid()) return;
        resume = errors !== undefined && !work.blocked && fresh.status === "error" && canResume(
          failure?.message, failure?.code, original?.lastError, agent.lastError, fresh.lastError, ...errors,
        );
      } else if (batch.autoResume && !work.blocked && provider === "antigravity" &&
          agent.status === "idle" && agent.lastSettledTurnId && recent(agent.updatedAt) &&
          agent.lastSettledTurnId !== state.resumedQuotaTurn &&
          (!failure || (failure.turnId === agent.lastSettledTurnId && canResume(failure.message, failure.code)))) {
        const turnId = agent.lastSettledTurnId;
        const quota = await idleQuota(ref, turnId);
        if (!valid()) return;
        const fresh = await current();
        if (!fresh || !valid()) return;
        if (quota && !work.blocked && fresh.status === "idle" && fresh.lastSettledTurnId === turnId &&
            !vetoed(original?.lastError, agent.lastError, fresh.lastError)) {
          quotaTurn = turnId;
          resume = true;
        }
      }
      if (state.running) return defer();
    } while (state.version !== version);

    let result: PaseoAgent | undefined;
    try {
      const entry = await ref.reload();
      result = entry?.agent;
      if (!inScope(batch.options, entry?.project?.projectKey)) resume = false;
    } catch (error) {
      stats.failed++;
      record(batch, "reload", error);
      return;
    }
    if (!result || result.id !== id || !eligible(result, provider) || result.archivedAt ||
        result.status === "closed" || result.status === "error") {
      stats.failed++;
      record(batch, "reload", "invalid result");
      return;
    }
    stats.reloaded++;
    if (!resume || !valid() || state.version !== version || result.status !== "idle" ||
        busy(result) || result.pendingPermissions.length) return;
    if (quotaTurn && result.lastSettledTurnId && result.lastSettledTurnId !== quotaTurn) return;
    if (!this.guard.reserve(id, batch.attempted)) return;
    if (quotaTurn) state.resumedQuotaTurn = quotaTurn;
    try {
      await ref.send(batch.options.prompt, { activeTurnBehavior: "queue" });
      stats.resumed++;
    } catch (error) {
      stats.failed++;
      record(batch, "queue", error);
    }
  }

  private async notify(stats: Summary, issue?: string) {
    try {
      const zh = this.options.language === "zh-CN";
      const totals = [
        stats.provider,
        (zh ? "立即重载 " : "Reloaded ") + stats.reloaded,
        (zh ? "等待本轮结束 " : "Deferred ") + stats.deferred,
        (zh ? "自动续跑 " : "Resumed ") + stats.resumed,
        stats.failed ? (zh ? "失败 " : "Failed ") + stats.failed : "",
        issue,
      ];
      const result = await this.notifications.send({
        title: zh ? "Cockpit 会话重载" : "Cockpit session reload",
        body: totals.filter(Boolean).join(" · "),
      });
      switch (result.status) {
        case "sent":
        case "suppressed":
        case "deduplicated":
          return;
        case "rate_limited":
          console.warn("[Cockpit] stage=notify reason=rate-limited");
      }
    } catch (error) {
      report("notify", error);
    }
  }
}
