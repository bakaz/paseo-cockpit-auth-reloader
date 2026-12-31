import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate, setTimeout } from "node:timers/promises";
import { canResume, ResumeGuard } from "../resume";
import { agent, all, antigravity, codex, Daemon, hook, pending } from "./daemon";

const usage = "You’ve hit your usage limit. Try again at 2:30 PM.";
const outOfCredits = "Your workspace is out of credits. Add credits to continue.";
const quota = { kind: "failed", error: { message: usage } } as const;
const bot = { background: true, metadata: { "personal-assistants.bot-id": "resident" } };

test("pages all backgrounds, deduplicates ids, isolates providers and never refs closed/archived/workers", async () => {
  const daemon = new Daemon([
    agent("idle", "idle", "codex", { lastError: usage }),
    agent("agy", "idle", "antigravity/work"),
    agent("closed", "closed"), agent("archived", "idle", "codex", { archivedAt: "past" }),
    agent("external", "idle", "codex-other"),
    agent("child", "idle", "codex/team", { background: true, labels: { "paseo.parent-agent-id": "parent" } }),
    agent("bot", "idle", "codex", bot), agent("idle"),
    ...["personal-assistants.memory-extractor", "personal-assistants.event-run", "plugin.worker"].map(
      key => agent(key, "idle", "codex", { background: true, metadata: { [key]: "internal" } })),
  ]);
  daemon.pageSize = 3;
  const reloader = daemon.create();
  const stats = await reloader.reload(codex);
  assert.deepEqual(stats, { provider: "codex", reloaded: 3, deferred: 0, resumed: 0, skippedClosed: 1, failed: 0 });
  assert.deepEqual(daemon.refs.sort(), ["bot", "child", "idle"]);
  assert.deepEqual(daemon.reloads.sort(), daemon.refs);
  assert.deepEqual(daemon.sends, []);
  assert.deepEqual(daemon.providerCalls, [["codex"]]);
  assert.equal(daemon.lists.length, 4);
  assert.ok(daemon.lists.every(v => v.includeBackground && !v.filter?.excludeSubagents));
  assert.equal(daemon.notices.length, 1);
  await reloader.reload(antigravity);
  assert.deepEqual(daemon.reloads.slice(3), ["agy"]);
  assert.equal(daemon.notices.length, 2);
});

test("all refreshes both providers, emits one summary and never touches unrelated sessions", async () => {
  const daemon = new Daemon([agent("a"), agent("b", "idle", "antigravity"), agent("c", "error", "other")]);
  const stats = await daemon.create().reload(all);
  assert.equal(stats.reloaded, 2);
  assert.deepEqual(daemon.providerCalls, [["codex"], ["antigravity"]]);
  assert.deepEqual(daemon.refs.sort(), ["a", "b"]);
  assert.equal(daemon.notices.length, 1);
});

test("defer running resident and initializing sessions until matching after, no resume on success", async () => {
  const resident = agent("bot", "running", "antigravity", bot);
  const starting = agent("start", "initializing", "antigravity");
  const daemon = new Daemon([resident, starting]);
  const reloader = daemon.create();
  reloader.before(hook(resident));
  assert.equal((await reloader.reload(antigravity)).deferred, 2);
  assert.equal(daemon.reloads.length, 0);
  await reloader.after({ ...hook(resident, "old"), outcome: quota });
  assert.equal(reloader.status().pendingReloadAfterTurn, 2);
  for (const a of [resident, starting]) {
    a.status = "idle";
    await reloader.after({ ...hook(a), outcome: { kind: "completed" } });
  }
  assert.equal(reloader.status().pendingReloadAfterTurn, 0);
  assert.deepEqual(daemon.reloads, ["bot", "start"]);
  assert.equal(daemon.sends.length, 0);
  assert.equal(daemon.notices.length, 1);
});

test("switch overlaps a failed turn, consuming pending exactly once even if after repeats", async () => {
  const a = agent("bot", "running", "codex", bot);
  const daemon = new Daemon([a]);
  const reloader = daemon.create();
  reloader.before(hook(a));
  await reloader.reload(codex);
  await reloader.reload(codex);
  a.status = "error";
  await reloader.after({ ...hook(a), outcome: quota });
  await reloader.after({ ...hook(a), outcome: quota });
  assert.deepEqual(daemon.reloads, ["bot"]);
  assert.deepEqual(daemon.sends, [{
    id: "bot", text: "继续", options: { activeTurnBehavior: "queue" },
  }]);
  assert.equal(reloader.status().lastReload?.resumed, 1);
});

test("Codex workspace runs out of credits after a switch: reload once and queue one continuation", async () => {
  const a = agent("worktree", "running", "codex/team", { background: true });
  const daemon = new Daemon([a]);
  const reloader = daemon.create();
  const turn = hook(a, "in-flight");
  reloader.before(turn);
  reloader.switched("codex");
  await setImmediate();
  assert.equal(reloader.status().pendingReloadAfterTurn, 1);
  assert.equal(daemon.reloads.length, 0);

  // The hook carries the message without an error code. The final timeline
  // message has no turn id and must never be used as error evidence.
  a.status = "error";
  daemon.timeline.set(a.id, [
    { provider: a.provider, turnId: turn.turnId, item: { type: "tool_call" } },
    { provider: a.provider, item: { type: "assistant_message", text: outOfCredits } },
  ]);
  const failed = { ...turn, outcome: { kind: "failed", error: { message: outOfCredits } } } as const;
  await reloader.after(failed);
  await reloader.after(failed);
  assert.deepEqual(daemon.reloads, [a.id]);
  assert.deepEqual(daemon.sends.map(s => [s.id, s.options?.activeTurnBehavior]), [[a.id, "queue"]]);
  assert.equal(reloader.status().lastReload?.resumed, 1);
  assert.equal(reloader.status().pendingReloadAfterTurn, 0);
});

test("workspace credit failure before a switch resumes only an outstanding error", async () => {
  const failed = agent("failed", "error", "codex", { lastError: outOfCredits });
  const idle = agent("idle", "idle", "codex", { lastError: outOfCredits });
  const daemon = new Daemon([failed, idle, agent("quoted", "error")]);
  daemon.timeline.set("quoted", [{ provider: "codex", item: { type: "assistant_message", text: outOfCredits } }]);
  const reloader = daemon.create();
  await reloader.after({ ...hook(idle), outcome: { kind: "failed", error: { message: outOfCredits } } });
  const stats = await reloader.reload(codex);
  assert.equal(stats.reloaded, 3);
  assert.deepEqual(daemon.sends.map(s => s.id), [failed.id]);
});

test("workspace credit recognition is narrow and never overrides a stop", () => {
  for (const text of [outOfCredits, "WORKSPACE_OUT_OF_CREDITS", "out_of_credits"]) assert.ok(canResume(text), text);
  for (const text of ["Add credits to continue.", "workspace is not out of credits", "low credits", "credits unavailable"]) {
    assert.equal(canResume(text), false, text);
  }
  for (const veto of ["canceled", "permission_denied", "context_length_exceeded", "interrupted"]) {
    assert.equal(canResume(outOfCredits, veto), false, veto);
  }
});

test("error whitelist accepts actual usage and RESOURCE_EXHAUSTED failures, queue only", async () => {
  const daemon = new Daemon([
    agent("code", "error", "codex", { lastError: usage }),
    agent("agy", "error", "antigravity", { lastError: "rpc error RESOURCE_EXHAUSTED" }),
    agent("unrelated", "error", "codex", { lastError: "Offline, try again at 2 PM" }),
  ]);
  const stats = await daemon.create().reload(all);
  assert.equal(stats.reloaded, 3);
  assert.equal(stats.resumed, 2);
  assert.deepEqual(daemon.sends.map(s => s.id).sort(), ["agy", "code"]);
  assert.ok(daemon.sends.every(s => s.text === "继续" && s.options?.activeTurnBehavior === "queue"));
  assert.equal(daemon.notices.length, 1);
});

test("deny patterns always win across fields and sources, unknown failures do not resume", async () => {
  for (const sample of ["usage_limit", "rate_limit", "rate limit", "too many requests", "HTTP 429",
    "insufficient_quota", "QUOTA EXCEEDED", "sign-in update needed", "unauthenticated", "token expired",
    "invalid_grant", "credits low, try again at 01:00"]) assert.ok(canResume(sample));
  for (const sample of ["14290", "try again at noon", "timeout", "failed"]) assert.equal(canResume(sample), false);
  const deny = ["invalid_encrypted_content", "context_length_exceeded", "context token budget",
    "context window", "canceled", "cancelled", "interrupted", "permission denied"];
  const daemon = new Daemon(deny.map(text => agent(text, "error", "codex", { lastError: text })));
  const reloader = daemon.create();
  for (const a of daemon.snapshots) await reloader.after({ ...hook(a), outcome: quota });
  assert.equal((await reloader.reload(codex)).reloaded, deny.length);
  assert.equal(daemon.sends.length, 0);
});

test("timeline reads only the latest turn's errors and never trusts prompts, tool output or other providers", async () => {
  const daemon = new Daemon(["yes", "no", "veto", "stale"].map(id => agent(id, "error")));
  const item = { type: "error", message: "rate_limit" };
  daemon.timeline.set("yes", [{ turnId: "t1", provider: "codex/team", item }]);
  daemon.timeline.set("no", [
    { provider: "codex", item: { type: "user_message", text: "429" } },
    { provider: "codex", item: { type: "assistant_message", text: usage } },
    { provider: "codex", item: { type: "tool_call", text: usage } },
    { provider: "antigravity", item },
  ]);
  daemon.snapshots[2].lastError = usage;
  daemon.timeline.set("veto", [{ provider: "codex", item: { type: "notification", level: "error", message: "context window" } }]);
  daemon.timeline.set("stale", [{ provider: "codex", turnId: "prior", item },
    { provider: "codex", turnId: "latest", item: { type: "error", message: "offline" } }]);
  const stats = await daemon.create().reload(codex);
  assert.equal(stats.reloaded, 4);
  assert.deepEqual(daemon.sends.map(v => v.id), ["yes"]);
  assert.equal(daemon.timelineCalls.length, 4);
  for (const call of daemon.timelineCalls) assert.deepEqual(call.options, { direction: "tail", limit: 1, wholeTurns: true });
});

test("detect from hook code or refresh, clear on completion, never resume canceled or disabled", async () => {
  const daemon = new Daemon(["code", "refresh", "clear", "cancel"].map(id => agent(id, "error")));
  const reloader = daemon.create();
  for (const a of daemon.snapshots) {
    if (a.id === "refresh") continue;
    await reloader.after({ ...hook(a), outcome: { kind: "failed", error: { code: "invalid_grant", message: "other" } } });
  }
  await reloader.after({ ...hook(daemon.snapshots[2]), outcome: { kind: "completed" } });
  daemon.snapshots[3].lastError = usage;
  await reloader.after({ ...hook(daemon.snapshots[3]), outcome: { kind: "canceled", reason: "user" } });
  daemon.onRefresh = async a => a.id === "refresh" ? { ...a, lastError: "429" } : a;
  assert.equal((await reloader.reload({ ...codex, autoResumeErrored: false })).resumed, 0);
  await reloader.reload(codex);
  assert.deepEqual(daemon.sends.map(s => s.id).sort(), ["code", "refresh"]);
});

test("permission before or after, non-idle or missing reload result forbids any message", async () => {
  const daemon = new Daemon(["pre", "post", "running", "missing", "archived", "other"].map(
    id => agent(id, "error", "codex", { lastError: usage, pendingPermissions: id === "pre" ? pending : [] })));
  daemon.onReload = async a => a.id === "missing" ? null : {
    ...a, status: a.id === "running" ? "running" : "idle",
    provider: a.id === "other" ? "antigravity" : "codex",
    archivedAt: a.id === "archived" ? "later" : null,
    pendingPermissions: a.id === "post" ? pending : [],
  };
  const stats = await daemon.create().reload(codex);
  assert.equal(daemon.reloads.length, 6);
  assert.ok(stats.failed >= 1);
  assert.equal(daemon.sends.length, 0);
});

test("close/archival cancels pending work and clears failure and rolling budget", async () => {
  const a = agent("a", "error");
  const daemon = new Daemon([a]);
  const reloader = daemon.create();
  await reloader.after({ ...hook(a), outcome: quota });
  await reloader.reload(codex);
  await reloader.reload(codex);
  assert.equal(daemon.sends.length, 2);
  a.status = "running";
  await reloader.reload(codex);
  reloader.forget("a");
  assert.equal(reloader.status().pendingReloadAfterTurn, 0);
  a.status = "error";
  assert.equal((await reloader.reload(codex)).resumed, 0);
  a.lastError = usage;
  assert.equal((await reloader.reload(codex)).resumed, 1);
});

test("only one attempt per switch and two per rolling 15 minutes across manual and auto", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 10_000 });
  const guard = new ResumeGuard();
  const same = new Set<string>();
  assert.ok(guard.reserve("a", same));
  assert.equal(guard.reserve("a", same), false);
  assert.ok(guard.reserve("b", same));
  const daemon = new Daemon([agent("a", "error", "codex", { lastError: usage })]);
  const reloader = daemon.create();
  reloader.switched("codex");
  await setImmediate();
  t.mock.timers.tick(100_000);
  await reloader.reload(codex);
  t.mock.timers.tick(799_999);
  assert.equal((await reloader.reload(codex)).resumed, 0);
  t.mock.timers.tick(1);
  assert.equal((await reloader.reload(codex)).resumed, 1);
  assert.equal(guard.reserve("a", same), false);
  assert.equal(daemon.sends.length, 3);
  assert.equal(daemon.reloads.length, 4);
});

test("global concurrency cap of three and per-agent serialization across overlapping batches", async () => {
  const daemon = new Daemon(Array.from({ length: 7 }, (_, i) => agent(String(i))));
  const reloader = daemon.create();
  const busy = new Set<string>();
  let overlap = false, peak = 0;
  daemon.onReload = async a => {
    if (busy.has(a.id)) overlap = true;
    busy.add(a.id);
    peak = Math.max(busy.size, peak);
    await setTimeout(5);
    busy.delete(a.id);
    return a;
  };
  const first = reloader.reload(codex);
  await setImmediate();
  await Promise.all([first, reloader.reload(all), reloader.reload(codex)]);
  assert.equal(overlap, false);
  assert.equal(peak, 3);
  assert.equal(new Set(daemon.reloads).size, 7);
});

test("fresh snapshots prevent acting after close, reassignment or a turn starting during classification", async () => {
  const daemon = new Daemon(["close", "provider", "race", "hook"].map(id => agent(id, "error", "codex", { lastError: usage })));
  const reloader = daemon.create();
  let reads = 0;
  daemon.onRefresh = async a => {
    if (a.id === "close") return { ...a, status: "closed" };
    if (a.id === "provider") return { ...a, provider: "antigravity" };
    if (a.id === "race" && ++reads === 2) return { ...a, status: "running" };
    if (a.id === "hook") reloader.before(hook(a));
    return a;
  };
  const stats = await reloader.reload(codex);
  assert.equal(stats.deferred, 2);
  assert.equal(daemon.reloads.length, 0);
  assert.equal(daemon.sends.length, 0);
});

test("background switch works at startup without a client, status RPC or hook", async () => {
  const daemon = new Daemon([agent("a")]);
  const reloader = daemon.create();
  assert.equal(reloader.status().sdkReady, true);
  reloader.switched("codex");
  await setImmediate();
  assert.deepEqual(daemon.reloads, ["a"]);
  assert.equal(daemon.notices.length, 1);
  assert.ok(reloader.status().lastSwitchAt.codex);
  assert.equal(reloader.status().lastSwitchAt.antigravity, null);
});

test("if a new turn finishes while classifying, do not reuse a quota error from the old snapshot", async () => {
  const a = agent("changed", "error", "codex", { lastError: usage });
  const daemon = new Daemon([a]);
  const reloader = daemon.create();
  let count = 0;
  daemon.onRefresh = async snapshot => {
    if (++count === 2) {
      const event = hook(a, "new");
      reloader.before(event);
      a.lastError = "network failed";
      await reloader.after({ ...event, outcome: { kind: "failed", error: { message: a.lastError } } });
    }
    return snapshot;
  };
  const stats = await reloader.reload(codex);
  assert.equal(stats.reloaded, 1);
  assert.equal(daemon.sends.length, 0);
});

test("a different turn in the timeline vetoes cached quota evidence", async () => {
  const a = agent("changed", "error");
  const daemon = new Daemon([a]);
  const reloader = daemon.create();
  await reloader.after({ ...hook(a, "first"), outcome: quota });
  daemon.timeline.set(a.id, [{ turnId: "second", provider: "codex", item: { type: "error", message: "offline" } }]);
  assert.equal((await reloader.reload(codex)).resumed, 0);
  assert.equal(daemon.reloads.length, 1);
});

test("closing a session during reload invalidates the continuation even with an idle reply", async () => {
  const a = agent("closed-late", "error", "codex", { lastError: usage });
  const daemon = new Daemon([a]);
  const reloader = daemon.create();
  daemon.onReload = async snapshot => {
    reloader.forget(snapshot.id);
    return { ...snapshot, status: "idle" };
  };
  await reloader.reload(codex);
  assert.equal(daemon.sends.length, 0);
});

test("deferred work honors opt-out, updates live status and leaves the original RPC result unchanged", async () => {
  const a = agent("bot", "running", "codex", bot);
  const daemon = new Daemon([a]);
  const reloader = daemon.create();
  const summary = await reloader.reload({ ...codex, autoResumeErrored: false });
  a.status = "error";
  await reloader.after({ ...hook(a), outcome: quota });
  assert.equal(summary.deferred, 1);
  assert.equal(summary.reloaded, 0);
  assert.equal(reloader.status().lastReload?.deferred, 0);
  assert.equal(reloader.status().lastReload?.reloaded, 1);
  assert.equal(daemon.sends.length, 0);
  assert.equal(daemon.notices.length, 1);
});
