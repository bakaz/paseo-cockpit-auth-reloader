import type { PaseoAgent, PaseoAgentListOptions, PaseoAgentSendOptions, PaseoApi } from "@getpaseo/client";
import type { PluginHookAgent, PluginNotifications, PluginNotificationSendResult,
  PluginNotificationSendInput } from "@getpaseo/plugin/server";
import { Reloader } from "../reloader";
import { defaults, type Preferences } from "../../shared/preferences";

export function agent(id: string, status: PaseoAgent["status"] = "idle", provider = "codex",
  fields: Partial<PaseoAgent> = {}): PaseoAgent {
  return { id, status, provider, labels: {}, metadata: {}, pendingPermissions: [], ...fields } as PaseoAgent;
}

export function hook(snapshot: PaseoAgent, turnId = "turn") {
  const agent: PluginHookAgent = {
    id: snapshot.id, provider: snapshot.provider, metadata: snapshot.metadata ?? {},
    workspaceId: null, parentAgentId: null, title: null, cwd: ".", background: !!snapshot.background,
  };
  return { agent, turnId };
}

export const pending = [{}] as PaseoAgent["pendingPermissions"];
export const codex = { provider: "codex", autoResumeErrored: true } as const;
export const antigravity = { provider: "antigravity", autoResumeErrored: true } as const;
export const all = { provider: "all", autoResumeErrored: true } as const;

type Row = { provider: string; turnId?: string; timestamp?: string; item: { type: string; message?: string; level?: string; text?: string } };

export class Daemon {
  readonly controller = new AbortController();
  readonly notices: PluginNotificationSendInput[] = [];
  readonly providerCalls: string[][] = [];
  readonly lists: PaseoAgentListOptions[] = [];
  readonly refs: string[] = [];
  readonly projects = new Map<string, string>();
  private project(id: string) {
    const projectKey = this.projects.get(id);
    return projectKey ? { projectKey } : null;
  }
  readonly reloads: string[] = [];
  readonly sends: { id: string; text: string; options?: PaseoAgentSendOptions }[] = [];
  readonly timelineCalls: { id: string; options: unknown }[] = [];
  readonly timeline = new Map<string, Row[]>();
  pageSize = 100;
  notification: PluginNotificationSendResult = { status: "sent", notificationId: "notice" };
  onRefresh?: (a: PaseoAgent) => Promise<PaseoAgent | null>;
  onReload?: (a: PaseoAgent) => Promise<PaseoAgent | null>;
  onSend?: () => Promise<void>;
  onProvider?: () => Promise<void>;
  onList?: () => Promise<void>;
  onTimeline?: (id: string) => Promise<void>;

  constructor(readonly snapshots: PaseoAgent[]) {}

  readonly notifications: PluginNotifications = {
    send: async input => {
      this.notices.push(input);
      return this.notification;
    },
  };

  // The only partial SDK is in this test double. Model the real page envelopes,
  // nullable { agent, project } results and timeline entries, not a flattened API.
  readonly api = {
    providers: {
      refresh: async ({ providers }: { providers: string[] }) => {
        this.providerCalls.push(providers);
        await this.onProvider?.();
        return { acknowledged: true };
      },
    },
    agents: {
      list: async (options: PaseoAgentListOptions) => {
        this.lists.push(options);
        await this.onList?.();
        const start = Number(options.page?.cursor ?? 0);
        const end = start + this.pageSize;
        const more = end < this.snapshots.length;
        return {
          entries: this.snapshots.slice(start, end).map(a => ({ agent: { ...a }, project: this.project(a.id) })),
          pageInfo: { nextCursor: more ? String(end) : null, prevCursor: null, hasMore: more },
        };
      },
      ref: (id: string) => {
        this.refs.push(id);
        const a = this.snapshots.find(v => v.id === id)!;
        const wrap = (agent: PaseoAgent | null) => agent && { agent: { ...agent }, project: this.project(id) };
        return {
          id,
          refresh: async () => wrap(this.onRefresh ? await this.onRefresh(a) : a),
          reload: async () => {
            this.reloads.push(id);
            return wrap(this.onReload ? await this.onReload(a) : { ...a, status: "idle", lastError: undefined });
          },
          send: async (text: string, options?: PaseoAgentSendOptions) => {
            this.sends.push({ id, text, options });
            await this.onSend?.();
          },
          timeline: {
            refetch: async (options: unknown) => {
              this.timelineCalls.push({ id, options });
              await this.onTimeline?.(id);
              return { agentId: id, error: null, entries: this.timeline.get(id) ?? [] };
            },
          },
        };
      },
    },
  } as unknown as PaseoApi;

  create(options: Preferences = { ...defaults, autoResume: true, prompt: "继续", language: "zh-CN" }) {
    return new Reloader(this.notifications, this.controller.signal, this.api, options);
  }
}
