Cockpit Auth Reloader refreshes open Codex and Antigravity sessions in Paseo after Cockpit Tools changes accounts. Idle sessions reload right away. A running session waits for its current turn to finish. You can also reload either provider or both from the Command Center.

## Before you start

Use Paseo 0.23.0 or later on the host and client. The plugin targets Windows. Run Cockpit Tools and the Paseo daemon under the same OS user, with the relevant provider CLI already signed in. The plugin never selects an account, changes credentials or verifies which account a provider will use.

## Choose what runs

In **Settings → Plugins → Cockpit Auth Reloader**, changes apply to the whole host after you save.

- **Watch Cockpit** is on by default. The plugin watches for new switch signals. It ignores existing log history at startup and coalesces signals for the same provider within nine seconds.
- **Detect Codex identity changes** is off by default. Enable it only if Cockpit logs miss Codex switches and you trust the host with access to the local authentication file.
- **Resume interrupted work** is off by default. If enabled, the plugin can send a follow-up after reloading a session with evidence of a quota, rate limit or sign-in failure. A new turn can send session context to the new account and incur costs. Manual reloads never send a message.
- **Excluded projects** are skipped for both automatic and manual session reloads. When this list is nonempty, the plugin also skips sessions with no project placement. Provider refresh still applies to the host.

## Access and limits

The plugin reads daily logs under `~/.cockpit_tools/logs` and `~/.cockpit_tools/current_account.json`. With Codex identity detection enabled it also reads `~/.codex/auth.json`. It compares identity hashes in memory. It has no external telemetry. Paseo handles session operations and summary notifications. If automatic continuation is enabled, the plugin can inspect the last turn and queue the saved message through Paseo.

Open background sessions and subagents are in scope. Closed and archived sessions and recognized internal workers are skipped. Manual commands require daemon management permission. Monitoring depends on Cockpit's file layout and log format. A reload does not guarantee that a provider accepts the new account or that a task resumes.
