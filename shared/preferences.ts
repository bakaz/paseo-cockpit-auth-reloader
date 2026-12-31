import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const preferences = defineSettings({
  id: "reloader",
  scope: "host",
  version: 1,
  schema: z.object({
    monitor: z.boolean().default(true),
    codexIdentity: z.boolean().default(false),
    autoResume: z.boolean().default(false),
    prompt: z.string().trim().min(1).max(240).regex(/^[^\r\n\u0000-\u001f]+$/).default("Continue"),
    language: z.enum(["en", "zh-CN"]).default("en"),
    excludedProjects: z.array(z.string().min(1)).default([]),
  }),
});

export type Preferences = z.output<typeof preferences.schema>;
export const defaults = preferences.schema.parse({});

// Placement.projectKey in Paseo 0.23 holds the project descriptor's projectId.
// If exclusions exist, missing placement must never implicitly opt a session in.
export function inScope(options: Preferences, key?: string | null) {
  return !options.excludedProjects.length || (!!key && !options.excludedProjects.includes(key));
}
