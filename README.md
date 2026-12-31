# Cockpit Auth Reloader

[简体中文](README.zh-CN.md) · [Paseo listing text](OVERVIEW.md) · [License](LICENSE)

When Cockpit Tools switches accounts, an open Paseo session can keep using its previous provider process. This plugin asks Paseo to refresh the affected provider and reload its open sessions. It waits for running turns instead of interrupting them.

The default configuration **reloads sessions without sending a prompt**. It does not open the Codex authentication file. The plugin runs on the daemon host, even with no client connected.

## Install from GitHub

Designed for Windows with Paseo 0.23.0 or newer on both host and client. Run the daemon and Cockpit Tools as the same OS user. Have the Codex or Antigravity CLI configured for that user.

Paseo plugins run trusted code outside a sandbox. Review the pinned source before enabling plugins on a host. In a terminal connected to the intended daemon, run

```sh
paseo plugin add git:bakaz/paseo-cockpit-auth-reloader --ref v0.2.1
paseo plugin ls cockpit-auth-reloader
```

Check that the status is `running`. If plugins are disabled, a host administrator must first enable them under **Settings → Plugins**. Only one installation with this plugin ID should be active per host.

## Use it

1. Open **Settings → Plugins → Cockpit Auth Reloader**. If the host contains projects that must stay on separate accounts, review exclusions before switching accounts. Save changes to apply them across the host.
2. Switch accounts in Cockpit Tools. A Paseo notification summarizes reloads, deferred sessions, queued follow-ups and failures. It can be suppressed by host notification settings.
3. If Cockpit did not emit a recognized signal, open the Command Center and choose **Reload Codex sessions**, **Reload Antigravity sessions** or **Reload Codex and Antigravity sessions**. These commands require `daemon.manage` and never send follow-ups, even with automatic continuation enabled.

![Cockpit Auth Reloader settings in English](assets/settings-en.png)

| Setting | Default | Effect |
| --- | --- | --- |
| Watch Cockpit | On | Monitor new switch signals. Turn this off for manual reloads only. |
| Detect Codex identity changes | Off | While monitoring, also check the local Codex authentication file. |
| Resume interrupted work | Off | After a switch, allow an eligible session to receive a follow-up through Paseo. |
| Follow-up message | `Continue` | One line of up to 240 characters. Never put a secret here. |
| Excluded projects | None | Skip these projects and their worktrees for both automatic and manual reloads. With exclusions, skip sessions with unknown placement too. |
| Notification language | English | Choose English or Simplified Chinese. The settings screen follows the client's language. |

The provider refresh is host-wide. Exclusions filter individual session operations and provide no account isolation. Saving a new settings revision cancels queued work from the previous one. A reload already in progress can still finish. Invalid settings pause reloads.

## What the plugin reads

- The monitor checks new lines in `~/.cockpit_tools/logs/app.log.YYYY-MM-DD` every two seconds. It handles local and UTC dates, skips startup history and coalesces signals per provider for nine seconds.
- It watches and polls `~/.cockpit_tools/current_account.json`. A change in the hash of the normalized email is a fallback signal for Antigravity.
- Only when enabled, it reads `~/.codex/auth.json` to compare hashed account, workspace and user identifiers. This may include identifiers in local token payloads. The plugin does not validate credentials, sign in, write account files or ask a provider to change accounts.
- The daemon lists open sessions for the affected provider, including background agents and subagents. Closed or archived sessions and recognized internal workers are skipped. Reloads are serialized per session with up to three concurrent sessions. Busy sessions wait for a turn completion event.
- Paseo stores the settings on the host. The plugin keeps identity hashes, failure evidence and retry counters in memory. It logs fixed diagnostic categories and sends summary counts through Paseo. It has no external telemetry or independent network client.

## Before enabling automatic continuation

A new turn can submit prior context to the currently signed-in account, run tools under the session's permissions and incur costs. Only enable this on a host where that behavior is appropriate for all included projects. The plugin cannot confirm which account will receive a turn. Follow your provider's terms and your organization's access rules.

With this feature enabled the plugin can read the latest turn. It looks for quota, rate limit or sign-in failures. Some Antigravity CLI versions return a standalone quota warning and leave the session idle. The plugin checks the complete warning, the last settled turn, a 15-minute freshness window and the reset countdown. This is a text-based heuristic.

Cancellation, permission denial, pending approvals, context overflow and invalid encrypted content suppress continuation. The session must be idle after reload. At most one send is attempted per session per switch and two per rolling 15 minutes. Counters clear on close, archive or plugin restart. A queued message does not guarantee task completion.

## Troubleshooting and removal

- If nothing happens, check the plugin status, the OS user's home directory and the current Cockpit log format. Try a manual reload. A switch while the plugin was stopped is not replayed.
- If the session still fails, verify the active account and CLI outside Paseo. A successful reload only reports the session operation.
- For diagnostics, use `paseo plugin logs cockpit-auth-reloader`. Remove personal data from any host logs before sharing.
- Disable with `paseo plugin disable cockpit-auth-reloader` or uninstall with `paseo plugin remove cockpit-auth-reloader`.

## Development

Use Node.js 24 and npm. Paseo supplies the runtime SDK and UI. The test suite uses synthetic records, temporary directories and a simulated daemon.

```sh
npm ci --ignore-scripts
npm run typecheck
npm test
npm pack --dry-run
```

## License

Copyright © 2026 bakaz. [MIT + No Capture 1.1](LICENSE) (`LicenseRef-MITNC-1.1`) is a source-available license. It permits commercial use subject to its exclusions and notice requirements. Review the [full terms](LICENSE) before using or redistributing the code. See the [license project](https://github.com/the-shop/mitnc/tree/v1.1) for background.

Independent community plugin. No affiliation with Paseo, Cockpit Tools, OpenAI or Google.
