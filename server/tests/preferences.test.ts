import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import contribute from "../../index.server";
import { defaults, preferences, type Preferences } from "../../shared/preferences";
import { cockpitReloader } from "../../shared/contracts";
import { agent, all, codex, Daemon, hook } from "./daemon";
import { temporaryHome } from "./fixtures";
import { Monitor } from "../signals";

const error = () => agent("failed", "error", "codex", { lastError: "usage_limit" });

test("new hosts reload on switch without reading a timeline or sending a prompt", async () => {
  assert.deepEqual(defaults, {
    monitor: true, autoResume: false, codexIdentity: false, prompt: "Continue", language: "en", excludedProjects: [],
  });
  const host = new Daemon([error()]);
  const r = host.create(defaults);
  r.switched("codex");
  await setImmediate();
  await r.reload(codex);
  assert.deepEqual(host.reloads, ["failed", "failed"]);
  assert.deepEqual(host.timelineCalls, []);
  assert.deepEqual(host.sends, []);
  assert.match(host.notices[0].title, /session reload/);
});

test("the default monitor ignores Codex identity changes, including after the fallback delay", async t => {
  const home = await temporaryHome(t);
  const dir = join(home, ".codex");
  await mkdir(dir);
  const identity = (value: string) => writeFile(join(dir, "auth.json"), JSON.stringify({ account_id: value }));
  const events: string[] = [];
  const abort = new AbortController();
  t.after(() => abort.abort());
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const monitor = new Monitor(home, p => events.push(p), abort.signal);
  await identity("one");
  await monitor.poll();
  await identity("two");
  await monitor.poll();
  t.mock.timers.tick(6_000);
  assert.deepEqual(events, []);
});

test("exclusions cover every worktree, missing placements and a project change during refresh", async () => {
  const host = new Daemon(["base", "worktree", "orphan", "ok", "moved"].map(id => agent(id)));
  for (const id of ["base", "worktree"]) host.projects.set(id, "excluded");
  for (const id of ["ok", "moved"]) host.projects.set(id, "allowed");
  host.onRefresh = async a => {
    if (a.id === "moved") host.projects.set("moved", "excluded");
    return a;
  };
  const r = host.create({ ...defaults, excludedProjects: ["excluded"] });
  await r.reload(all);
  assert.deepEqual(host.refs.sort(), ["moved", "ok"]);
  assert.deepEqual(host.reloads, ["ok"]);
});

test("the post-reload placement is checked before sending a custom prompt", async () => {
  const host = new Daemon([error()]);
  const opts = { ...defaults, autoResume: true, prompt: "Please continue", excludedProjects: ["skip"] };
  host.projects.set("failed", "ok");
  const r = host.create(opts);
  await r.reload(codex);
  assert.equal(host.sends[0].text, opts.prompt);
  host.onReload = async a => {
    host.projects.set("failed", "skip");
    return { ...a, status: "idle" };
  };
  await r.reload(codex);
  assert.equal(host.reloads.length, 2);
  assert.equal(host.sends.length, 1);
});

test("settings changes cancel both in-flight sends and deferred reloads", async () => {
  const busy = agent("busy", "running");
  const host = new Daemon([busy, error()]);
  const r = host.create();
  r.before(hook(busy));
  host.onReload = async a => {
    r.configure({ ...defaults, monitor: false });
    return { ...a, status: "idle" };
  };
  await r.reload(codex);
  busy.status = "idle";
  await r.after({ ...hook(busy), outcome: { kind: "completed" } });
  r.switched("codex");
  await setImmediate();
  assert.equal(r.status().pendingReloadAfterTurn, 0);
  assert.equal(r.status().running, false);
  assert.deepEqual(host.reloads, ["failed"]);
  assert.deepEqual(host.sends, []);
});

test("invalid settings fail closed, host management is required, and manual calls never send", async t => {
  const host = new Daemon([error()]);
  type State = { revision: string; status: "invalid" } | { revision: string; status: "ready"; values: Preferences };
  let apply!: (s: State) => void;
  let reload!: (input: unknown, context: unknown) => unknown;
  const ctx = (permissions: string[]) => ({ paseo: host.api, account: { permissions } });
  const admin = ctx(["daemon.manage"]);
  const start = t.mock.method(Monitor.prototype, "start", async () => {});
  const stop = await contribute({
    paseo: host.api, notifications: host.notifications,
    registerSettings: () => ({
      read: async () => ({ status: "invalid", revision: "0" }),
      subscribe: (listener: typeof apply) => { apply = listener; return () => {}; },
    }),
    addHook: () => () => {},
    handle: (contract: unknown, handler: typeof reload) => {
      if (contract === cockpitReloader.reload) reload = handler;
    },
  } as unknown as PluginServerContext);
  t.after(stop);
  assert.equal(start.mock.callCount(), 0);
  assert.throws(() => reload(codex, admin), /settings/);
  apply({ status: "ready", revision: "1", values: { ...defaults, autoResume: true } });
  assert.equal(start.mock.callCount(), 1);
  assert.throws(() => reload(codex, ctx(["daemon.read"])), /management/);
  await reload(codex, admin);
  assert.deepEqual(host.reloads, ["failed"]);
  assert.deepEqual(host.timelineCalls, []);
  assert.deepEqual(host.sends, []);
  apply({ status: "invalid", revision: "2" });
  assert.throws(() => reload(codex, admin), /settings/);
});

test("prompt must be one nonempty line of at most 240 characters", () => {
  for (const prompt of [" ", "x".repeat(241), "x\ny", "x\u0001y"]) {
    assert.equal(preferences.schema.safeParse({ prompt }).success, false);
  }
  assert.equal(preferences.schema.parse({ prompt: "  继续  " }).prompt, "继续");
});
