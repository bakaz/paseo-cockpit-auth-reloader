import test from "node:test";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import type { PluginNotifications, PluginServerContext } from "@getpaseo/plugin/server";
import contribute from "../../index.server";
import { cockpitReloader, type Status, type Summary } from "../../shared/contracts";
import { agent, codex, Daemon, hook } from "./daemon";
import { temporaryHome } from "./fixtures";
import { localDay } from "../log-tailer";
import { Monitor } from "../signals";
import { defaults } from "../../shared/preferences";

const registerSettings = () => ({
  read: async () => ({ status: "ready", values: defaults, revision: "test" }),
  subscribe: () => () => {},
});

test("a status RPC before the first switch cannot bind its expired SDK to the daemon monitor", async t => {
  const temp = await temporaryHome(t);
  const homeKey = process.platform === "win32" ? "USERPROFILE" : "HOME";
  const previous = process.env[homeKey];
  process.env[homeKey] = temp;
  t.after(() => {
    if (previous == null) delete process.env[homeKey];
    else process.env[homeKey] = previous;
  });
  assert.equal(homedir(), temp);
  const now = new Date(2026, 11, 31, 12, 12, 4);
  const logs = join(temp, ".cockpit_tools", "logs");
  const file = join(logs, "app.log." + localDay(now));
  await mkdir(logs, { recursive: true });
  const ok = "[AutoSwitch] 自动切号成功\n";
  await writeFile(file, ok);
  const host = new Daemon([agent("agy", "idle", "antigravity")]);
  const caller = new Daemon([agent("code", "idle", "codex")]);
  const expired = new Daemon([]);
  expired.onProvider = expired.onList = async () => { throw Error("caller-scoped context.paseo"); };
  const handlers = new Map<string, (v: unknown, ctx: unknown) => unknown>();
  const server = {
    paseo: host.api, notifications: host.notifications, registerSettings,
    handle: (c: { name: string }, h: (v: unknown, ctx: unknown) => unknown) => handlers.set(c.name, h),
    addHook: () => () => {},
  } as unknown as PluginServerContext;
  t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now });
  const poll = t.mock.method(Monitor.prototype, "poll");
  const stop = await contribute(server);
  t.after(stop);
  const status = () => cockpitReloader.status.output.parse(
    handlers.get(cockpitReloader.status.name)!({}, { paseo: expired.api }));
  assert.ok(status().sdkReady);
  await poll.mock.calls[0].result;
  assert.equal(status().lastReload, null);
  await appendFile(file, ok);
  t.mock.timers.tick(2_000);
  await poll.mock.calls.at(-1)?.result;
  await setImmediate();
  assert.deepEqual(host.reloads, ["agy"]);
  assert.equal(status().lastReload?.failed, 0);
  assert.deepEqual(expired.providerCalls, []);
  await handlers.get(cockpitReloader.reload.name)!(codex, { paseo: caller.api, account: { permissions: ["daemon.manage"] } });
  assert.deepEqual(caller.reloads, ["code"]);
  assert.deepEqual(host.providerCalls, [["antigravity"]]);
});

test("RPC schemas validate provider/default/counts and comply with actual wire naming", () => {
  const { reload, status } = cockpitReloader;
  assert.equal(reload.name, "cockpit-reloader.reload");
  assert.equal(status.name, "cockpit-reloader.status");
  assert.deepEqual(reload.input.parse({ provider: "codex" }), { ...codex, autoResumeErrored: false });
  assert.equal(reload.input.safeParse({ provider: "other" }).success, false);
  assert.equal(status.output.safeParse({ running: true }).success, false);
});

test("server registration exposes two RPCs, four observational hooks and releases everything on cleanup", async t => {
  const temp = await temporaryHome(t);
  const homeKey = process.platform === "win32" ? "USERPROFILE" : "HOME";
  const previous = process.env[homeKey];
  process.env[homeKey] = temp;
  t.after(() => {
    if (previous == null) delete process.env[homeKey];
    else process.env[homeKey] = previous;
  });
  assert.equal(homedir(), temp);
  const daemon = new Daemon([agent("a", "running")]);
  const handlers = new Map<string, (value: unknown, ctx: unknown) => unknown>();
  const hooks = new Map<string, (value: unknown, ctx: unknown) => Promise<void>>();
  const server = {
    paseo: daemon.api, registerSettings,
    notifications: daemon.notifications,
    handle: (contract: { name: string }, handler: (input: unknown, ctx: unknown) => unknown) =>
      handlers.set(contract.name, handler),
    addHook: (name: string, handler: (value: unknown, ctx: unknown) => Promise<void>) => {
      hooks.set(name, handler);
      return () => hooks.delete(name);
    },
  } as unknown as PluginServerContext;
  const stop = await contribute(server);
  t.after(stop);
  const ctx = { paseo: daemon.api, signal: daemon.controller.signal, account: { permissions: ["daemon.manage"] } };
  assert.deepEqual([...hooks.keys()].sort(), [
    "agent.archive.after", "agent.close.after", "agent.turn.after", "agent.turn.before",
  ]);
  assert.equal(handlers.size, 2);
  const status = () => cockpitReloader.status.output.parse(handlers.get(cockpitReloader.status.name)!({}, ctx));
  const reload = async () => cockpitReloader.reload.output.parse(await handlers.get(cockpitReloader.reload.name)!(codex, ctx));
  assert.ok(status().sdkReady);
  for (const close of ["agent.close.after", "agent.archive.after"]) {
    const event = hook(daemon.snapshots[0]);
    await hooks.get("agent.turn.before")!(event, ctx);
    assert.equal((await reload()).deferred, 1);
    assert.equal(status().pendingReloadAfterTurn, 1);
    await hooks.get(close)!(event, ctx);
    assert.equal(status().pendingReloadAfterTurn, 0);
  }
  stop();
  assert.equal(status().running, false);
  assert.equal(hooks.size, 0);
  assert.equal(daemon.reloads.length, 0);
});

test("no secrets in errors, notification, logs, continuation or either RPC result, queue rejection never retries", async t => {
  const captured: unknown[] = [];
  for (const method of ["log", "error", "warn", "info", "debug"] as const) {
    t.mock.method(console, method, (...args: unknown[]) => captured.push(args));
  }
  const sensitive = ["example@example.invalid", "mock-secret-value", "access_token", "refresh_token",
    "id_token", "account_id", "raw-user-identifier", "Bearer "];
  const text = sensitive.join(" ");
  const fail = async (): Promise<never> => { throw new Error(text); };
  const a = agent(text, "error", "codex", { lastError: "usage_limit " + text, title: text });
  const daemon = new Daemon([a]);
  daemon.onProvider = fail;
  daemon.onSend = fail;
  const reloader = daemon.create();
  await reloader.after({ ...hook(a), outcome: { kind: "failed", error: { message: text, code: text } } });
  const stats: Summary = cockpitReloader.reload.output.parse(await reloader.reload(codex));
  const status: Status = cockpitReloader.status.output.parse(reloader.status());
  assert.equal(stats.reloaded, 1);
  assert.equal(stats.resumed, 0);
  assert.equal(stats.failed, 1);
  assert.equal(daemon.sends.length, 1);
  assert.equal(daemon.sends[0].options?.activeTurnBehavior, "queue");
  assert.ok(daemon.notices[0].body.includes("失败 1"));
  daemon.onReload = fail;
  await reloader.reload(codex);
  daemon.onList = fail;
  daemon.notifications.send = fail;
  await reloader.reload(codex);
  const exposed = JSON.stringify([captured, daemon.notices, stats, status, reloader.status(), daemon.sends[0].text]);
  assert.ok(captured.length > 0);
  assert.ok(!sensitive.some(value => exposed.includes(value)));
});

test("all notification dispositions are terminal and do not change reload counts", async t => {
  t.mock.method(console, "warn", () => {});
  const daemon = new Daemon([agent("a")]);
  const reloader = daemon.create();
  const outcomes: Awaited<ReturnType<PluginNotifications["send"]>>[] = [
    { status: "sent", notificationId: "n" }, { status: "deduplicated" },
    { status: "suppressed", reason: "focused" }, { status: "rate_limited" },
  ];
  for (const result of outcomes) {
    daemon.notification = result;
    const stats = await reloader.reload(codex);
    assert.equal(stats.reloaded, 1);
    assert.equal(stats.failed, 0);
  }
  assert.equal(daemon.notices.length, 4);
});

test("abort while a reload is in flight cancels queued work, messages and notifications", async () => {
  const daemon = new Daemon([agent("a", "error", "codex", { lastError: "429" })]);
  const reloader = daemon.create();
  daemon.onReload = async a => {
    daemon.controller.abort();
    return { ...a, status: "idle" };
  };
  await reloader.reload(codex);
  reloader.switched("codex");
  await setImmediate();
  assert.equal(daemon.sends.length, 0);
  assert.equal(daemon.notices.length, 0);
  assert.equal(daemon.reloads.length, 1);
});
