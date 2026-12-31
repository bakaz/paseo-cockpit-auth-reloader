import { defineRpc, type RpcInput, type RpcOutput } from "@getpaseo/plugin";
import { z } from "zod";

export const providers = ["codex", "antigravity"] as const;
export type Provider = (typeof providers)[number];
const target = z.enum([...providers, "all"]);
const count = z.number().int().nonnegative();
const summary = z.object({
  provider: target,
  reloaded: count,
  deferred: count,
  resumed: count,
  skippedClosed: count,
  failed: count,
});

// The 0.21.3 wire format rejects uppercase letters in RPC names.
const reload = defineRpc({
  name: "cockpit-reloader.reload",
  input: z.object({ provider: target, autoResumeErrored: z.boolean().default(false) }),
  output: summary,
});

const status = defineRpc({
  name: "cockpit-reloader.status",
  input: z.object({}),
  output: z.object({
    running: z.boolean(),
    sdkReady: z.boolean(),
    lastSwitchAt: z.object({ codex: count.nullable(), antigravity: count.nullable() }),
    pendingReloadAfterTurn: count,
    lastReload: summary.nullable(),
  }),
});

export const cockpitReloader = { reload, status } as const;

export type ReloadRequest = RpcInput<typeof reload>;
export type Summary = RpcOutput<typeof reload>;
export type Status = RpcOutput<typeof status>;
