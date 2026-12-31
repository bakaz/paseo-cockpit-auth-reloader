import assert from "node:assert/strict";
import { appendFile, mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { localDay } from "../log-tailer";
import { Monitor } from "../signals";
import { temporaryHome } from "./fixtures";
import { agent, Daemon, hook } from "./daemon";

test("offline file-to-daemon flow: timed polls, credential rotation, manual account change and Cockpit pair", async t => {
  const home = await temporaryHome(t);
  const logs = join(home, ".cockpit_tools", "logs");
  const auth = join(home, ".codex", "auth.json");
  await mkdir(logs, { recursive: true });
  await mkdir(join(home, ".codex"));
  const now = new Date(2026, 5, 18, 12, 30, 0);
  const file = join(logs, "app.log." + localDay(now));
  const finish = "[Codex Switch][Backend] switch_codex_account finished\n";
  const pair = finish + "[AutoSwitch][Codex] 自动切号完成\n";
  const writeAuth = async (account_id: string, rotation: number) => {
    const tokens = { account_id, access_token: "fixture-" + rotation, refresh_token: "dummy" };
    await writeFile(auth + ".new", JSON.stringify({ tokens, last_refresh: rotation }));
    await rename(auth + ".new", auth);
  };
  await writeFile(file, pair);
  await writeAuth("first", 1);
  const agy = agent("bot", "running", "antigravity", {
    background: true, metadata: { "personal-assistants.bot-id": "resident" },
  });
  const daemon = new Daemon([agent("idle"), agent("old", "closed"), agy]);
  const reloader = daemon.create();
  reloader.before(hook(agy));
  const monitor = new Monitor(home, provider => reloader.switched(provider), daemon.controller.signal, true);
  const poll = t.mock.method(monitor, "poll");
  t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now });
  t.after(() => daemon.controller.abort());
  await monitor.start();
  async function tick(ms: number) {
    t.mock.timers.tick(ms);
    await poll.mock.calls.at(-1)?.result;
    await setImmediate();
  }
  await writeAuth("first", 2);
  await tick(1_999);
  assert.equal(poll.mock.callCount(), 1);
  await tick(1);
  assert.equal(poll.mock.callCount(), 2);
  await tick(6_000);
  assert.equal(daemon.notices.length, 0);
  await writeAuth("second", 3);
  await tick(2_000);
  await tick(4_999);
  assert.equal(daemon.reloads.length, 0);
  await tick(1);
  assert.deepEqual(daemon.reloads, ["idle"]);
  await appendFile(file, pair + "[AutoSwitch] 自动切号成功\n");
  await tick(2_000);
  assert.deepEqual(daemon.providerCalls, [["codex"], ["antigravity"]]);
  assert.equal(daemon.notices.length, 2);
  assert.equal(reloader.status().pendingReloadAfterTurn, 1);
  agy.status = "error";
  await reloader.after({ ...hook(agy), outcome: {
    kind: "failed", error: { message: "RESOURCE_EXHAUSTED" },
  } });
  assert.deepEqual(daemon.reloads, ["idle", "bot"]);
  assert.deepEqual(daemon.sends.map(v => v.id), ["bot"]);
  assert.equal(daemon.notices.length, 2);
  const calls = poll.mock.callCount();
  daemon.controller.abort();
  await tick(20_000);
  assert.equal(poll.mock.callCount(), calls);
});

test("midnight team switch reaches the mock daemon once, then auth alone recovers the next switch", async t => {
  const home = await temporaryHome(t);
  const logs = join(home, ".cockpit_tools", "logs");
  const auth = join(home, ".codex", "auth.json");
  const log = join(logs, "app.log.2026-12-17");
  await mkdir(logs, { recursive: true });
  await mkdir(join(home, ".codex"));
  const completions = [
    "[Codex Switch][Backend] switch_account_managed finished: elapsed_ms=193",
    "[Codex Switch][Backend] switch_codex_account finished",
    "[AutoSwitch][Codex] 自动切号完成",
  ].join("\n") + "\n";
  const writeUser = async (user: string) => {
    const claims = { "https://api.openai.com/auth": { chatgpt_user_id: user } };
    const middle = Buffer.from(JSON.stringify(claims)).toString("base64url");
    const tokens = { account_id: "shared-team", id_token: "test." + middle + ".test" };
    await writeFile(auth, JSON.stringify({ tokens }));
  };
  await writeFile(log, completions);
  await writeUser("first");
  const busy = agent("busy", "running");
  const daemon = new Daemon([agent("idle"), busy, agent("agy", "idle", "antigravity")]);
  t.after(() => daemon.controller.abort());
  const reloader = daemon.create();
  reloader.before(hook(busy));
  const monitor = new Monitor(home, p => reloader.switched(p), daemon.controller.signal, true);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: new Date("2026-12-17T23:59:58+08:00") });
  await monitor.poll();
  t.mock.timers.tick(4_000);
  await monitor.poll();
  assert.equal(daemon.providerCalls.length, 0);
  t.mock.timers.tick(1_304_000);
  await writeUser("second");
  await appendFile(log, completions);
  await monitor.poll();
  await setImmediate();
  assert.deepEqual(daemon.reloads, ["idle"]);
  assert.equal(reloader.status().pendingReloadAfterTurn, 1);
  busy.status = "idle";
  await reloader.after({ ...hook(busy), outcome: { kind: "completed" } });
  t.mock.timers.tick(10_000);
  await setImmediate();
  assert.deepEqual(daemon.reloads, ["idle", "busy"]);
  assert.deepEqual(daemon.providerCalls, [["codex"]]);
  await writeUser("third");
  await monitor.poll();
  t.mock.timers.tick(5_000);
  await setImmediate();
  assert.deepEqual(daemon.providerCalls, [["codex"], ["codex"]]);
  assert.deepEqual(daemon.reloads.slice(2).sort(), ["busy", "idle"]);
  assert.equal(daemon.sends.length, 0);
});
