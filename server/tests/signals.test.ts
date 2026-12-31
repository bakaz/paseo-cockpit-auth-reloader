import { appendFile, mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { codexIdentity, readCurrentAccount } from "../identity";
import { localDay } from "../log-tailer";
import { logProvider, Monitor, SwitchSignals } from "../signals";
import { temporaryHome } from "./fixtures";

const finish = "[Codex Switch][Backend] switch_codex_account finished";
const auto = "[AutoSwitch][Codex] 自动切号完成";
const agy = "[AutoSwitch] 自动切号成功";

function setup(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100_000 });
  const events: string[] = [];
  const controller = new AbortController();
  const signals = new SwitchSignals(p => events.push(p), controller.signal);
  t.after(() => controller.abort());
  return { signals, events, controller, tick: (ms: number) => t.mock.timers.tick(ms) };
}

function identity(id: string, rotation = 1) {
  const bytes = Buffer.from(JSON.stringify({
    auth_mode: "chatgpt",
    tokens: { account_id: id, access_token: "test-" + rotation, refresh_token: "test-" + rotation },
    last_refresh: rotation,
  }));
  const result = codexIdentity(bytes);
  assert.ok(result?.workspace && /^[a-f0-9]{16}$/.test(result.workspace));
  assert.ok(bytes.every(value => value === 0));
  return result;
}

test("Codex only reacts to completion, merges the 1ms pair and rejects cross-provider lines", t => {
  const { signals, tick, events } = setup(t);
  for (const line of [
    "[Codex Session Visibility] sqlite start", "[Codex Switch][Backend] switch_codex_account",
    "[AutoSwitch][Codex] 自动切号成功", agy + " provider=codex", "[Antigravity] 切号失败",
    "[Antigravity] 保存当前账号失败", "[AutoSwitch] 计划切号",
  ]) assert.equal(logProvider(line), undefined);
  signals.line(finish);
  tick(1);
  signals.line(auto);
  signals.line(agy);
  assert.deepEqual(events, ["codex", "antigravity"]);
  tick(9_000);
  signals.line(auto);
  assert.deepEqual(events, ["codex", "antigravity", "codex"]);
});

test("Codex ignores credential refresh and incomplete input, waits the full 5s for a new identity", t => {
  const { signals, tick, events } = setup(t);
  signals.auth(identity("profile-a"));
  signals.auth(identity("profile-a", 2));
  signals.auth(codexIdentity(Buffer.from('{"tokens":{')));
  signals.auth(codexIdentity(Buffer.from('{"tokens":{"access_token":"stub"}}')));
  tick(15_000);
  assert.deepEqual(events, []);
  signals.auth(identity("profile-b"));
  tick(4_999);
  signals.auth(identity("profile-b", 3));
  assert.equal(events.length, 0);
  tick(1);
  assert.deepEqual(events, ["codex"]);
  signals.line(finish);
  assert.equal(events.length, 1);
});

test("Codex completion cancels a pending fallback and suppresses later observations within 9s", t => {
  const { signals, events, tick } = setup(t);
  signals.auth(identity("a"));
  signals.auth(identity("b"));
  tick(4_999);
  signals.line(finish);
  tick(8_000);
  signals.auth(identity("c"));
  tick(5_001);
  assert.deepEqual(events, ["codex"]);
  signals.auth(identity("d"));
  tick(2_000);
  signals.auth(identity("e"));
  tick(4_999);
  assert.equal(events.length, 1);
  tick(1);
  assert.equal(events.length, 2);
});

test("identity projection ignores key-only and nested unrelated fields, accepts public aliases", () => {
  assert.equal(codexIdentity(Buffer.from('{"OPENAI_API_KEY":"stub"}')), undefined);
  assert.equal(codexIdentity(Buffer.from('{"extra":{"account_id":"stub"}}')), undefined);
  assert.deepEqual(codexIdentity(Buffer.from('{"tokens":{"chatgpt_account_id":"example"}}')), identity("example"));
  assert.equal(codexIdentity(Buffer.from('{"sub":"example"}'))?.subject, identity("example").workspace);
  assert.equal(codexIdentity(Buffer.from('{"user_id":"example"}'))?.user, identity("example").workspace);
  assert.equal(codexIdentity(Buffer.from('{"extra":{"user_id":"stub"}}')), undefined);
});

test("Antigravity normalizes email, ignores timestamp-only edits and merges either signal order", async t => {
  const home = await temporaryHome(t);
  const path = join(home, "current_account.json");
  const { signals, events, tick } = setup(t);
  async function update(email: string, updated_at: number) {
    await writeFile(path, JSON.stringify({ email, updated_at }));
    const account = await readCurrentAccount(path);
    assert.ok(account && !JSON.stringify(account).includes("@"));
    signals.account(account);
  }
  await update("TEST@example.invalid", 1);
  await update("test@example.invalid", 2);
  tick(1_000);
  assert.equal(events.length, 0);
  await update("other@example.invalid", 2);
  tick(299);
  assert.equal(events.length, 0);
  tick(1);
  signals.line(agy);
  signals.line("[Antigravity] 已保存当前账号");
  assert.deepEqual(events, ["antigravity"]);
  tick(9_001);
  signals.line("[Antigravity] 切号完成");
  await update("third@example.invalid", 3);
  tick(301);
  assert.equal(events.length, 2);
  tick(9_001);
  await update("fourth@example.invalid", 4);
  tick(80);
  signals.line(agy);
  tick(1_000);
  assert.equal(events.length, 3);
});

test("abort clears both fallback timers and blocks all further observations", t => {
  const { signals, events, controller, tick } = setup(t);
  signals.auth(identity("a"));
  signals.auth(identity("b"));
  signals.account({ emailHash: "a", updatedAt: 0 });
  signals.account({ emailHash: "b", updatedAt: 1 });
  controller.abort();
  tick(10_000);
  signals.line(auto);
  assert.deepEqual(events, []);
});

test("parent watcher catches atomic account replacement before next poll, log polling is independent", async t => {
  const home = await temporaryHome(t);
  const cockpit = join(home, ".cockpit_tools");
  const path = join(cockpit, "current_account.json");
  const log = join(cockpit, "logs", "app.log." + localDay(new Date()));
  await mkdir(join(cockpit, "logs"), { recursive: true });
  await writeFile(log, finish + "\n");
  await writeFile(path, '{"email":"one@example.invalid","updated_at":1}');
  const controller = new AbortController();
  t.after(() => controller.abort());
  const events: string[] = [];
  let observed!: () => void;
  const first = new Promise<void>(resolve => { observed = resolve; });
  const monitor = new Monitor(home, provider => {
    events.push(provider);
    observed();
  }, controller.signal);
  // Manual poll sets up the watcher but no interval, so only fs.watch can win.
  await monitor.poll();
  assert.equal(events.length, 0);
  await writeFile(path + ".next", '{"email":"two@example.invalid","updated_at":2}');
  await rename(path + ".next", path);
  const timeout = setTimeout(observed, 3_000);
  await first;
  clearTimeout(timeout);
  assert.deepEqual(events, ["antigravity"]);
  await appendFile(log, agy + "\n" + finish + "\n" + auto + "\n");
  await monitor.poll();
  assert.deepEqual(events, ["antigravity", "codex"]);
  controller.abort();
});

test("a merged confirmation still vetoes a subsequent file observation near the window boundary", t => {
  const { signals, tick, events } = setup(t);
  signals.auth(identity("a"));
  signals.line(finish);
  tick(8_990);
  signals.line(auto);
  tick(20);
  signals.auth(identity("b"));
  tick(5_000);
  assert.deepEqual(events, ["codex"]);
});

test("public claim fallback ignores rotation, expiry, signature and unrelated credentials", t => {
  const { signals, events, tick } = setup(t);
  function payload(claims: object, rotation: number) {
    const middle = Buffer.from(JSON.stringify({ ...claims, exp: rotation, other: "ignored" })).toString("base64url");
    return "fixture." + middle + ".ignored" + rotation;
  }
  function probe(tokens: object) {
    return codexIdentity(Buffer.from(JSON.stringify({ tokens })));
  }
  const claims = { "https://api.openai.com/auth": { chatgpt_account_id: "a" }, sub: "user" };
  const first = probe({ id_token: payload(claims, 1) });
  assert.equal(first?.workspace, identity("a").workspace);
  assert.equal(first?.subject, identity("user").workspace);
  assert.equal(probe({ account_id: "b", id_token: payload(claims, 2) })?.workspace, identity("b").workspace);
  assert.equal(probe({ refresh_token: payload(claims, 3) }), undefined);
  assert.equal(probe({ access_token: "opaque" }), undefined);
  assert.equal(probe({ id_token: payload({ sub: "user" }, 4) })?.subject, identity("user").workspace);
  signals.auth(first);
  signals.auth(probe({ access_token: payload({ chatgpt_account_id: "a" }, 5) }));
  tick(6_000);
  assert.deepEqual(events, []);
  signals.auth(probe({ id_token: payload({ chatgpt_account_id: "b" }, 6) }));
  tick(5_000);
  assert.deepEqual(events, ["codex"]);
});

function login(workspace: string, user?: string, sub?: string, rotation = 1, viaAccess = false) {
  const fields = { chatgpt_account_id: workspace, chatgpt_user_id: user };
  const claims = { "https://api.openai.com/auth": fields, sub, exp: rotation };
  const middle = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const tokens = {
    account_id: workspace, refresh_token: "fixture-" + rotation,
    [viaAccess ? "access_token" : "id_token"]: "fixture." + middle + ".signature" + rotation,
  };
  const bytes = Buffer.from(JSON.stringify({ tokens }));
  const result = codexIdentity(bytes);
  assert.ok(result && bytes.every(value => value === 0));
  assert.doesNotMatch(JSON.stringify(result), /team-|member-|subject-|fixture|signature/);
  return result;
}

test("same workspace, different user triggers fallback even with explicit account_id", t => {
  const { signals, tick, events } = setup(t);
  signals.auth(login("team-1", "member-1", "subject-1"));
  signals.auth(login("team-1", "member-1", "subject-1", 2, true));
  signals.auth(login("team-1")); // incomplete rotation must not erase the known user
  tick(6_000);
  assert.deepEqual(events, []);
  signals.auth(login("team-1", "member-2", "subject-2", 3, true));
  tick(4_999);
  assert.deepEqual(events, []);
  tick(1);
  assert.deepEqual(events, ["codex"]);
  tick(10_000);
  signals.auth(login("team-2", "member-2", "subject-2"));
  tick(5_000);
  assert.deepEqual(events, ["codex", "codex"]);
});

test("subject is a fallback for missing user IDs, not a replacement for a known stable user", t => {
  const { signals, tick, events } = setup(t);
  signals.auth(login("team-1", "member-1", "subject-1"));
  signals.auth(login("team-1", "member-1", "subject-2", 2));
  tick(6_000);
  assert.deepEqual(events, []);
  signals.auth(login("team-1", undefined, "subject-2"));
  signals.auth(login("team-1", undefined, "subject-3"));
  tick(5_000);
  assert.deepEqual(events, ["codex"]);
});

test("a team switch observed via both the managed completion and credentials reloads once", t => {
  const { signals, tick, events } = setup(t);
  signals.auth(login("team-1", "member-1"));
  signals.auth(login("team-1", "member-2"));
  assert.equal(logProvider("[Codex Switch][Backend] switch_account_managed started"), undefined);
  assert.equal(logProvider("[Codex Switch][Backend] switch_account_managed finished: failed"), undefined);
  signals.line("[Codex Switch][Backend] switch_account_managed finished: elapsed_ms=193");
  assert.deepEqual(events, ["codex"]);
  signals.line(auto);
  tick(10_000);
  assert.deepEqual(events, ["codex"]);
});
