import type { PluginClientContext } from "@getpaseo/plugin/client";
import { commands, messages } from "./client/commands";
import { Settings } from "./client/settings";
import { cockpitReloader } from "./shared/contracts";

export default function contribute(client: PluginClientContext) {
  const screen = client.addSettingsScreen({
    id: "cockpit-reloader", icon: "RefreshCw",
    title: messages.message("title"), Component: Settings,
  });
  const remove = commands.map(provider =>
    client.addCommandCenterItem({
      id: "cockpit-reload-" + provider,
      title: messages.message(provider),
      icon: "RefreshCw",
      context: "global",
      async onSelect({ rpc }) {
        await rpc(cockpitReloader.reload, { provider, autoResumeErrored: false });
      },
    }),
  );
  return async () => {
    await screen();
    for (const stop of remove) await stop();
  };
}
