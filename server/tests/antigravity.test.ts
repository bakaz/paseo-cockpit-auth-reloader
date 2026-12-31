import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { agent, antigravity, codex, Daemon, hook, pending } from "./daemon";

const warning = "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h44m35s.\n";
const turnId = "acp:quota-turn";
const provider = "antigravity";
const ago = (ms = 0) => new Date(Date.now() - ms).toISOString();
const snapshot = (id = "agy") => agent(id, "idle", provider, {
  updatedAt: ago(), lastSettledTurnId: turnId,
});
const terminal = (text = warning, age = 1_000) => ({
  turnId, provider, timestamp: ago(age), item: { type: "assistant_message", text },
});

test("AGY end_turn: exact terminal quota warning eight minutes before switch resumes once", async () => {
  const a = snapshot();
  const host = new Daemon([a]);
  const t = hook(a, turnId);
  const r = host.create();
  const tail = terminal(warning, 8 * 60_000 + 16_000);
  a.updatedAt = tail.timestamp;
  host.timeline.set(a.id, [
    { provider, turnId, item: { type: "user_message", text: "检查文件" } },
    { provider, turnId, item: { type: "tool_call" } },
    tail,
  ]);
  await r.after({ ...t, outcome: { kind: "completed" } });
  r.switched(provider);
  await setImmediate();
  assert.equal(r.status().lastReload?.resumed, 1);
  assert.equal((await r.reload(antigravity)).resumed, 0);
  assert.deepEqual(host.sends, [{ id: a.id, text: "继续", options: { activeTurnBehavior: "queue" } }]);
});

test("AGY switch during a turn waits, then uses the hook API after the manual RPC has expired", async () => {
  const a = snapshot();
  a.status = "running";
  const host = new Daemon([a]);
  const caller = new Daemon([a]);
  const hookHost = new Daemon([a]);
  const r = host.create();
  const t = hook(a, turnId);
  r.before(t);
  assert.equal((await r.reload(antigravity, caller.api)).deferred, 1);
  caller.onRefresh = async () => { throw Error("Caller-scoped context.paseo cannot be used after its handler returned"); };
  a.status = "idle";
  hookHost.timeline.set(a.id, [terminal(warning.replace("⚠", "⚠️"))]);
  await r.after({ ...t, outcome: { kind: "completed" } }, hookHost.api);
  assert.equal(caller.reloads.length, 0);
  assert.equal(host.refs.length, 0);
  assert.equal(hookHost.sends.length, 1);
  assert.equal(r.status().pendingReloadAfterTurn, 0);
});

test("AGY idle excludes old turns, quotations, tool output, canceled work and expired resets", async () => {
  const ids = ["old", "expired", "quoted", "user", "tool", "later", "different", "canceled",
    "pending", "no-turn", "no-clock", "wrong-provider", "text", "echo", "blocked", "old-agent", "wrong-hook"];
  const host = new Daemon(ids.map(id => snapshot(id)));
  const r = host.create();
  for (const a of host.snapshots) {
    const tail = terminal();
    const rows = [tail];
    switch (a.id) {
      case "old": tail.timestamp = ago(16 * 60_000); break;
      case "expired": tail.item.text = warning.replace("1h44m35s", "1s"); tail.timestamp = ago(2_000); break;
      case "quoted": tail.item.text = "解释一下" + warning; break;
      case "user": tail.item.type = "user_message"; break;
      case "tool": tail.item.type = "tool_call"; break;
      case "later": rows.push(terminal("已完成")); break;
      case "different": tail.turnId = "old-turn"; break;
      case "canceled": await r.after({ ...hook(a, turnId), outcome: { kind: "canceled", reason: "user" } }); break;
      case "pending": a.pendingPermissions = pending; break;
      case "no-turn": a.lastSettledTurnId = null; break;
      case "no-clock": tail.timestamp = "invalid"; break;
      case "wrong-provider": tail.provider = "codex"; break;
      case "text": tail.item.text = "HTTP 429 Individual quota reached"; break;
      case "echo": rows.unshift({ ...terminal(), item: { type: "user_message", text: warning } }); break;
      case "blocked": a.lastError = "permission_denied"; break;
      case "old-agent": a.updatedAt = ago(16 * 60_000); break;
      case "wrong-hook": await r.after({ ...hook(a, "other"), outcome: { kind: "failed", error: { message: "429" } } }); break;
    }
    host.timeline.set(a.id, rows);
  }
  const stats = await r.reload(antigravity);
  assert.equal(stats.reloaded, ids.length);
  assert.equal(stats.resumed, 0);
  assert.ok(!host.timelineCalls.some(call => call.id === "old-agent"));
  assert.deepEqual(host.sends, []);
});

test("AGY never acts on a changed settled turn, a queued turn, a failing timeline or opt-out", async t => {
  t.mock.method(console, "warn", () => {});
  const host = new Daemon(["changed", "later", "permission", "busy", "unreadable"].map(id => snapshot(id)));
  const r = host.create();
  const reads = new Map<string, number>();
  for (const a of host.snapshots) host.timeline.set(a.id, [terminal()]);
  await r.reload({ ...antigravity, autoResumeErrored: false });
  assert.equal(host.timelineCalls.length, 0);
  host.onTimeline = async id => { if (id === "unreadable") throw Error("offline"); };
  host.onRefresh = async a => {
    const n = (reads.get(a.id) ?? 0) + 1;
    reads.set(a.id, n);
    return n === 2 && a.id === "changed" ? { ...a, lastSettledTurnId: "new" } : a;
  };
  host.onReload = async a => ({
    ...a, nextTurnPending: a.id === "busy", pendingPermissions: a.id === "permission" ? pending : [],
    lastSettledTurnId: a.id === "later" ? "new" : a.lastSettledTurnId,
  });
  assert.equal((await r.reload(antigravity)).resumed, 0);
  assert.deepEqual(host.sends, []);
});

test("same terminal text on an idle Codex conversation does not resume", async () => {
  const a = snapshot();
  a.provider = "codex";
  const daemon = new Daemon([a]);
  daemon.timeline.set(a.id, [{ ...terminal(), provider: "codex" }]);
  assert.equal((await daemon.create().reload(codex)).resumed, 0);
  assert.deepEqual(daemon.timelineCalls, []);
});

test("an expired manual client is diagnosed without tainting subsequent background switches", async t => {
  const warnings: string[] = [];
  t.mock.method(console, "warn", (s: string) => warnings.push(s));
  const host = new Daemon([snapshot()]);
  const caller = new Daemon([snapshot()]);
  const fail = async () => { throw Error("Caller-scoped context.paseo cannot be used after its handler returned PRIVATE"); };
  caller.onProvider = caller.onList = fail;
  const r = host.create();
  assert.equal((await r.reload(antigravity, caller.api)).failed, 1);
  assert.deepEqual(warnings, ["[Cockpit] stage=refresh reason=scope-expired", "[Cockpit] stage=list reason=scope-expired"]);
  assert.match(host.notices[0].body, /临时接口已失效/);
  assert.doesNotMatch(JSON.stringify(host.notices), /PRIVATE/);
  assert.deepEqual(host.refs, []);
  r.switched(provider);
  await setImmediate();
  assert.equal(r.status().lastReload?.failed, 0);
  assert.deepEqual(host.reloads, ["agy"]);
});
