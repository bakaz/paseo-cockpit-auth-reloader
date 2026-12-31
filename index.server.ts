import { homedir } from "node:os";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { cockpitReloader } from "./shared/contracts";
import { defaults, preferences } from "./shared/preferences";
import { Reloader } from "./server/reloader";
import { Monitor } from "./server/signals";

export default async function contribute(server: PluginServerContext) {
  const lifetime = new AbortController();
  const settings = server.registerSettings(preferences);
  const paused = () => ({ ...defaults, monitor: false });
  const reloader = new Reloader(server.notifications, lifetime.signal, server.paseo, paused());
  let monitor: AbortController | undefined;
  let revision: string | undefined;
  let ready = false;
  let readAuth = false;

  function apply(state: Awaited<ReturnType<typeof settings.read>>) {
    if (lifetime.signal.aborted || revision === state.revision) return;
    revision = state.revision;
    ready = state.status === "ready";
    const options = state.status === "ready" ? state.values : paused();
    reloader.configure(options);
    if (monitor && (!options.monitor || options.codexIdentity !== readAuth)) {
      monitor.abort();
      monitor = undefined;
    }
    if (options.monitor && !monitor) {
      monitor = new AbortController();
      readAuth = options.codexIdentity;
      void new Monitor(homedir(), provider => reloader.switched(provider), monitor.signal, readAuth).start();
    }
  }

  const unsubscribe = settings.subscribe(apply);
  try {
    const initial = await settings.read();
    if (revision === undefined) apply(initial);
  } catch {
    console.warn("[Cockpit] Settings unavailable. Reload paused.");
  }

  // A caller's client expires as soon as the RPC returns. Never cache it.
  // A deferred reload may run on a later daemon hook, so require host management.
  server.handle(cockpitReloader.reload, (input, { paseo, account }) => {
    if (!account.permissions.includes("daemon.manage")) throw new Error("Daemon management required");
    if (!ready) throw new Error("Check Cockpit Auth Reloader settings");
    return reloader.reload({ provider: input.provider, autoResumeErrored: false }, paseo);
  });
  server.handle(cockpitReloader.status, () => reloader.status());

  const remove = [
    unsubscribe,
    server.addHook("agent.turn.before", async event => reloader.before(event)),
    server.addHook("agent.turn.after", async (event, { paseo }) => reloader.after(event, paseo)),
    server.addHook("agent.close.after", async ({ agent }) => reloader.forget(agent.id)),
    server.addHook("agent.archive.after", async ({ agent }) => reloader.forget(agent.id)),
  ];
  return () => {
    lifetime.abort();
    monitor?.abort();
    for (const stop of remove) stop();
  };
}
