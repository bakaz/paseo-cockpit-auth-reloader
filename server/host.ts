import type { PluginServerContext } from "@getpaseo/plugin/server";

// The Git installer only supplies the host's plugin SDK. Derive client types
// here so the daemon never has to resolve a separate client package at load time.
export type PaseoApi = PluginServerContext["paseo"];
export type PaseoAgentHandle = ReturnType<PaseoApi["agents"]["ref"]>;
export type PaseoAgent = Awaited<ReturnType<PaseoApi["agents"]["list"]>>["entries"][number]["agent"];
