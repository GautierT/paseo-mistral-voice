import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const MAX_CONTEXT_BIAS_ITEMS = 100;

export const DICTATION_PROMPT_HINT =
  "User messages are often dictated by voice: tolerate minor transcription errors.";

export const MISTRAL_MODELS = [
  {
    value: "voxtral-small-transcribe-3-1",
    label: "Voxtral Small Transcribe 3.1 (meilleur)",
  },
  {
    value: "voxtral-mini-transcribe-3-1",
    label: "Voxtral Mini Transcribe 3.1 (rapide)",
  },
  {
    value: "voxtral-mini-latest",
    label: "Voxtral Mini Latest (v2 / 2602)",
  },
] as const;

export const mistralModelSchema = z.enum([
  "voxtral-small-transcribe-3-1",
  "voxtral-mini-transcribe-3-1",
  "voxtral-mini-latest",
]);

export type MistralModelId = z.infer<typeof mistralModelSchema>;

export const DEFAULT_CONTEXT_BIAS = [
  "# Paseo & AI agents",
  "Paseo",
  "Mistral",
  "Voxtral",
  "Claude Code",
  "Codex",
  "Gemini",
  "OpenCode",
  "handoff",
  "subagent",
  "worktree",
  "worktrees",
  "MCP",
  "daemon",
  "",
  "# Git & Dev",
  "Git",
  "GitHub",
  "TypeScript",
  "React Native",
  "Docker",
  "OpenAPI",
  "webhook",
  "rebase",
  "cherry-pick",
  "squash",
  "PR",
].join("\n");

export function parseContextBias(raw: string): string[] {
  const seen = new Set<string>();
  const items: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmedLine = line.trim();
    if (!trimmedLine || trimmedLine.startsWith("#")) continue;
    for (const part of trimmedLine.split(",")) {
      const term = part.trim();
      if (!term) continue;
      const key = term.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      items.push(term);
    }
  }
  return items;
}

export const mistralVoiceSettings = defineSettings({
  id: "mistral-voice",
  scope: "host",
  version: 1,
  schema: z.object({
    enabled: z.boolean().default(true),
    model: mistralModelSchema.default("voxtral-small-transcribe-3-1"),
    language: z.string().default(""),
    dictationPromptHint: z.boolean().default(true),
    contextBias: z.string().default(DEFAULT_CONTEXT_BIAS),
  }),
});

export type MistralVoiceSettingsValues = z.infer<typeof mistralVoiceSettings.schema>;

export const statusRpc = defineRpc({
  name: "voice.status",
  permissions: ["daemon.manage"],
  input: z.object({}),
  output: z.object({
    proxyRunning: z.boolean(),
    baseUrl: z.string().nullable(),
    port: z.number().nullable(),
    managingDictation: z.boolean(),
    hasApiKey: z.boolean(),
    model: mistralModelSchema,
    language: z.string(),
    activeBiasCount: z.number(),
    totalParsedBiasCount: z.number(),
    lastTranscriptionAt: z.string().nullable(),
    lastDurationMs: z.number().nullable(),
    lastError: z.string().nullable(),
  }),
});

export const setApiKeyRpc = defineRpc({
  name: "voice.set_api_key",
  permissions: ["daemon.manage"],
  input: z.object({
    apiKey: z.string().trim().min(1),
  }),
  output: z.object({
    ok: z.boolean(),
  }),
});

export const clearApiKeyRpc = defineRpc({
  name: "voice.clear_api_key",
  permissions: ["daemon.manage"],
  input: z.object({}),
  output: z.object({
    ok: z.boolean(),
  }),
});

export const testConnectionRpc = defineRpc({
  name: "voice.test_connection",
  permissions: ["daemon.manage"],
  input: z.object({}),
  output: z.object({
    ok: z.boolean(),
    status: z.number(),
    durationMs: z.number(),
    model: z.string(),
    biasCount: z.number(),
    promptTokens: z.number().nullable(),
    message: z.string(),
  }),
});
