import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const MAX_CONTEXT_BIAS_ITEMS = 100;

export const DICTATION_PROMPT_HINT =
  "User messages are often dictated by voice: tolerate minor transcription errors.";

export const MISTRAL_MODELS = [
  {
    value: "voxtral-small-transcribe-3-1",
    label: "Voxtral Small Transcribe 3.1 (best accuracy)",
    usdPerMinute: 0.004,
  },
  {
    value: "voxtral-mini-transcribe-3-1",
    label: "Voxtral Mini Transcribe 3.1 (fast)",
    usdPerMinute: 0.0035,
  },
  {
    value: "voxtral-mini-latest",
    label: "Voxtral Mini Latest (v2 / 2602)",
    usdPerMinute: 0.003,
  },
] as const;

export const MISTRAL_TTS_MODELS = [
  {
    value: "voxtral-mini-tts-3-1",
    label: "Voxtral Mini TTS 3.1",
  },
  {
    value: "voxtral-mini-tts-latest",
    label: "Voxtral Mini TTS Latest",
  },
] as const;

export const DEFAULT_TTS_VOICE_ID = "01a27ceb-a5db-7580-ab00-1a5666437bed"; // Baptiste (FR)

export const FALLBACK_TTS_VOICES = [
  { id: "01a27ceb-a5db-7580-ab00-1a5666437bed", label: "Baptiste (fr · male)" },
  { id: "01a151d2-8c1f-75cf-8cdf-20f328c00764", label: "Camille (fr · female)" },
  { id: "01a1536e-a46c-7101-b6e9-1ebda46309fd", label: "Marie (fr · female)" },
  { id: "01a27ceb-a5ae-7126-bbc1-e3abb137b262", label: "Julien (fr · male)" },
  { id: "01a151d2-8c29-766d-9ca2-30f33707cef6", label: "Lea (fr · female)" },
  { id: "01a14675-dc30-778a-8d01-b5dead5a522a", label: "James (en_us · male)" },
  { id: "01a0f6db-3095-7682-b70f-6a15ebfba70a", label: "Sheila (en_us · female)" },
  { id: "01a14675-dc1f-7473-9675-43fb05d7d230", label: "Hugo (en_GB · male)" },
] as const;

export const mistralModelSchema = z.enum([
  "voxtral-small-transcribe-3-1",
  "voxtral-mini-transcribe-3-1",
  "voxtral-mini-latest",
]);

export type MistralModelId = z.infer<typeof mistralModelSchema>;

export const mistralTtsModelSchema = z.enum([
  "voxtral-mini-tts-3-1",
  "voxtral-mini-tts-latest",
]);

export type MistralTtsModelId = z.infer<typeof mistralTtsModelSchema>;

export function getUsdPerMinute(model: MistralModelId): number {
  const entry = MISTRAL_MODELS.find((m) => m.value === model);
  return entry?.usdPerMinute ?? 0.004;
}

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
    dictationPromptHint: z.boolean().default(false),
    contextBias: z.string().default(DEFAULT_CONTEXT_BIAS),
    voiceModeSttEnabled: z.boolean().default(false),
    voiceModeTtsEnabled: z.boolean().default(false),
    ttsModel: mistralTtsModelSchema.default("voxtral-mini-tts-3-1"),
    ttsVoiceId: z.string().default(DEFAULT_TTS_VOICE_ID),
  }),
});

export type MistralVoiceSettingsValues = z.infer<typeof mistralVoiceSettings.schema>;

export const usageStatsSchema = z.object({
  month: z.string(),
  monthAudioSeconds: z.number(),
  monthRequests: z.number(),
  monthEstimatedUsd: z.number(),
  monthTtsChars: z.number(),
  monthTtsRequests: z.number(),
  totalAudioSeconds: z.number(),
  totalRequests: z.number(),
  totalEstimatedUsd: z.number(),
});

export type UsageStats = z.infer<typeof usageStatsSchema>;

export const statusRpc = defineRpc({
  name: "voice.status",
  permissions: ["daemon.manage"],
  input: z.object({}),
  output: z.object({
    proxyRunning: z.boolean(),
    baseUrl: z.string().nullable(),
    port: z.number().nullable(),
    managingDictation: z.boolean(),
    managingVoiceModeStt: z.boolean(),
    managingVoiceModeTts: z.boolean(),
    hasApiKey: z.boolean(),
    model: mistralModelSchema,
    ttsModel: mistralTtsModelSchema,
    ttsVoiceId: z.string(),
    language: z.string(),
    activeBiasCount: z.number(),
    totalParsedBiasCount: z.number(),
    lastTranscriptionAt: z.string().nullable(),
    lastDurationMs: z.number().nullable(),
    lastError: z.string().nullable(),
    usage: usageStatsSchema,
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

export const resetUsageRpc = defineRpc({
  name: "voice.reset_usage",
  permissions: ["daemon.manage"],
  input: z.object({}),
  output: usageStatsSchema,
});

export const listTtsVoicesRpc = defineRpc({
  name: "voice.list_tts_voices",
  permissions: ["daemon.manage"],
  input: z.object({}),
  output: z.object({
    voices: z.array(
      z.object({
        id: z.string(),
        name: z.string(),
        languages: z.array(z.string()),
        gender: z.string().nullable(),
      }),
    ),
  }),
});

export const previewTtsRpc = defineRpc({
  name: "voice.preview_tts",
  permissions: ["daemon.manage"],
  input: z.object({
    voiceId: z.string().min(1),
    locale: z.string().optional(),
  }),
  output: z.object({
    base64: z.string(),
    mimeType: z.string(),
    durationMs: z.number(),
  }),
});
