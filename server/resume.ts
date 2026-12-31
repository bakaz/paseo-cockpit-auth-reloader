import type { PaseoAgentHandle } from "@getpaseo/client";
import type { Provider } from "../shared/contracts";
import { report } from "./diagnostics";

const blocked = /invalid[_ -]encrypted[_ -]content|context[_ -]length[_ -]exceeded|context[_ -]token[_ -]budget|context[_ -]window|cancelled|canceled|interrupted|permission[_ -]denied/i;
const allowed = /hit your usage limit|usage[_ -]limit|rate[_ -]limit|too many requests|\b429\b|insufficient[_ -]quota|quota[_ -]exceeded|\bindividual quota reached\b|resource[_ -]exhausted|sign[_ -]in update needed|unauthenticated|token[_ -]expired|invalid[_ -]grant/i;

// Codex can report an exhausted workspace without an error code or reset time.
const outOfCredits = /\b(?:workspace is out of credits|(?:workspace[_-])?out[_-]of[_-]credits)\b/i;

export function vetoed(...evidence: (string | undefined)[]): boolean {
  return evidence.some(text => text && blocked.test(text));
}

export function canResume(...evidence: (string | undefined)[]): boolean {
  if (vetoed(...evidence)) return false;
  return evidence.some(text => text && (allowed.test(text) || outOfCredits.test(text) ||
    (/try again at/i.test(text) && /\b(?:limit|usage|quota|credits)\b/i.test(text))));
}

export function providerMatches(value: string, provider: Provider) {
  return value === provider || value.startsWith(provider + "/");
}

/** Conversation text, tool output and notifications below error severity are not evidence. */
export async function latestErrors(ref: PaseoAgentHandle, provider: Provider, turnId?: string | null) {
  const errors: string[] = [];
  try {
    const page = await ref.timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true });
    if (page.error) {
      report("timeline", page.error);
      return errors;
    }
    // Undefined vetoes continuation. An empty list simply adds no evidence.
    if (page.agentId !== ref.id || page.agent?.pendingPermissions.length) return;
    const latest = page.entries.findLast(entry => entry.turnId)?.turnId;
    if (turnId && latest && latest !== turnId) return;
    for (const entry of page.entries) {
      if (!providerMatches(entry.provider, provider)) continue;
      if (entry.turnId !== (turnId ?? latest)) continue;
      const { item } = entry;
      if (item.type === "error" || (item.type === "notification" && item.level === "error")) {
        errors.push(item.message);
      }
    }
  } catch (error) {
    // The hook and snapshot can still supply explicit evidence.
    report("timeline", error);
  }
  return errors;
}

const WINDOW_MS = 15 * 60_000;

export function recent(timestamp: string) {
  const age = Date.now() - Date.parse(timestamp);
  return age >= 0 && age <= WINDOW_MS;
}

// AGY 1.6.6 sometimes emits end_turn plus a single warning, without an error event.
// This exception is only for a standalone CLI warning on the last settled AGY turn.
const quotaWarning = /^(?:\r?\n)?⚠\ufe0f?[ \t]+Individual quota reached\. Please upgrade your subscription to increase your limits\. Resets in (?:(\d{1,3})h)?(?:(\d{1,2})m)?(?:(\d{1,2})s)?\.(?:\r?\n)?$/u;

export async function idleQuota(ref: PaseoAgentHandle, turnId: string) {
  try {
    const page = await ref.timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true });
    if (page.error) {
      report("timeline", page.error);
      return false;
    }
    if (page.agentId !== ref.id || page.hasNewer || page.gap || page.staleCursor ||
        page.agent?.pendingPermissions.length ||
        (page.agent?.lastSettledTurnId && page.agent.lastSettledTurnId !== turnId)) return false;
    const tail = page.entries.at(-1);
    if (!tail || tail.turnId !== turnId || !providerMatches(tail.provider, "antigravity") ||
        tail.item.type !== "assistant_message" || !recent(tail.timestamp)) return false;
    const match = quotaWarning.exec(tail.item.text);
    if (!match) return false;
    const seconds = Number(match[1] || 0) * 3600 + Number(match[2] || 0) * 60 + Number(match[3] || 0);
    if (Date.parse(tail.timestamp) + seconds * 1000 <= Date.now()) return false;
    for (const entry of page.entries) {
      if (entry.turnId !== turnId) continue;
      const { item } = entry;
      if (item.type === "user_message" && /individual quota reached/i.test(item.text)) return false;
      if ((item.type === "error" || item.type === "notification") && blocked.test(item.message)) return false;
    }
    return true;
  } catch (error) {
    report("timeline", error);
    return false;
  }
}

export class ResumeGuard {
  private readonly attempts = new Map<string, number[]>();

  // The switch owns its set for the entire lifetime of its deferred work.
  // Reserve before send: even a rejected RPC might already have reached the daemon.
  reserve(id: string, attemptedThisSwitch: Set<string>): boolean {
    const now = Date.now();
    const recent = (this.attempts.get(id) ?? []).filter(at => now - at < WINDOW_MS);
    if (recent.length >= 2 || attemptedThisSwitch.has(id)) return false;
    attemptedThisSwitch.add(id);
    this.attempts.set(id, [...recent, now]);
    return true;
  }

  clear(id: string) {
    this.attempts.delete(id);
  }
}
