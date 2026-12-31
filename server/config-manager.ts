import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { PreviousSpeechSnapshots, SecretStore } from "./store";

type PaseoApi = PluginServerContext["paseo"];

const READ_ONLY_KEYS = ["hasApiKey", "hasCustomBaseUrl", "apiKey"] as const;

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
}

function omitKeys(
  record: Record<string, unknown>,
  keys: readonly string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(record)) {
    if (!keys.includes(k)) out[k] = v;
  }
  return out;
}

export function isLoopbackUrl(url: unknown): boolean {
  return typeof url === "string" && /^http:\/\/127\.0\.0\.1:\d+\/v1\/?$/.test(url);
}

interface SpeechSites {
  dictationStt: Record<string, unknown> | null;
  voiceModeStt: Record<string, unknown> | null;
  voiceModeTts: Record<string, unknown> | null;
}

function extractSpeechSites(config: unknown): SpeechSites {
  const root = asRecord(config);
  const features = asRecord(root?.features);
  const dictation = asRecord(features?.dictation);
  const voiceMode = asRecord(features?.voiceMode);
  return {
    dictationStt: asRecord(dictation?.stt),
    voiceModeStt: asRecord(voiceMode?.stt),
    voiceModeTts: asRecord(voiceMode?.tts),
  };
}

export async function getManagedSitesStatus(
  paseo: PaseoApi,
  baseUrl: string,
): Promise<{ dictationStt: boolean; voiceModeStt: boolean; voiceModeTts: boolean }> {
  const { config } = await paseo.config.get();
  const sites = extractSpeechSites(config);
  const matches = (site: Record<string, unknown> | null) =>
    site?.provider === "openai" && site.baseUrl === baseUrl;
  return {
    dictationStt: matches(sites.dictationStt),
    voiceModeStt: matches(sites.voiceModeStt),
    voiceModeTts: matches(sites.voiceModeTts),
  };
}

function prepareRestoreSite(
  snapshot: Record<string, unknown> | null | undefined,
  mistralKey: string | null,
): Record<string, unknown> | null {
  if (!snapshot || typeof snapshot.provider !== "string") return null;
  const clean = omitKeys(snapshot, READ_ONLY_KEYS);
  if (
    clean.provider === "openai" &&
    typeof clean.baseUrl === "string" &&
    clean.baseUrl.includes("api.mistral.ai") &&
    mistralKey
  ) {
    clean.apiKey = mistralKey;
  }
  return clean;
}

export async function syncAllSpeechSites(
  paseo: PaseoApi,
  store: SecretStore,
  params: {
    baseUrl: string;
    token: string;
    hasKey: boolean;
    dictationSttEnabled: boolean;
    voiceModeSttEnabled: boolean;
    voiceModeTtsEnabled: boolean;
    sttModel: string;
    ttsModel: string;
    ttsVoiceId: string;
  },
): Promise<void> {
  const { config } = await paseo.config.get();
  const current = extractSpeechSites(config);
  const snapshots: PreviousSpeechSnapshots = await store.readPreviousSpeech();
  const mistralKey = await store.readMistralKey();

  const wantDictationStt = params.hasKey && params.dictationSttEnabled;
  const wantVoiceModeStt = params.hasKey && params.voiceModeSttEnabled;
  const wantVoiceModeTts = params.hasKey && params.voiceModeTtsEnabled;

  let snapshotsChanged = false;
  const featuresPatch: {
    dictation?: { stt?: Record<string, unknown> };
    voiceMode?: { stt?: Record<string, unknown>; tts?: Record<string, unknown> };
  } = {};

  // 1. Dictation STT
  if (wantDictationStt) {
    if (current.dictationStt && !isLoopbackUrl(current.dictationStt.baseUrl)) {
      snapshots.dictationStt = omitKeys(current.dictationStt, READ_ONLY_KEYS);
      snapshotsChanged = true;
    }
    featuresPatch.dictation = {
      stt: {
        provider: "openai",
        baseUrl: params.baseUrl,
        apiKey: params.token,
        model: params.sttModel,
      },
    };
  } else if (current.dictationStt && isLoopbackUrl(current.dictationStt.baseUrl)) {
    const restored = prepareRestoreSite(snapshots.dictationStt, mistralKey);
    if (restored) {
      featuresPatch.dictation = { stt: restored };
      delete snapshots.dictationStt;
      snapshotsChanged = true;
    }
  }

  // 2. Voice Mode STT
  if (wantVoiceModeStt) {
    if (current.voiceModeStt && !isLoopbackUrl(current.voiceModeStt.baseUrl)) {
      snapshots.voiceModeStt = omitKeys(current.voiceModeStt, READ_ONLY_KEYS);
      snapshotsChanged = true;
    }
    featuresPatch.voiceMode = {
      ...featuresPatch.voiceMode,
      stt: {
        provider: "openai",
        baseUrl: params.baseUrl,
        apiKey: params.token,
        model: params.sttModel,
      },
    };
  } else if (current.voiceModeStt && isLoopbackUrl(current.voiceModeStt.baseUrl)) {
    const restored = prepareRestoreSite(snapshots.voiceModeStt, mistralKey);
    if (restored) {
      featuresPatch.voiceMode = { ...featuresPatch.voiceMode, stt: restored };
      delete snapshots.voiceModeStt;
      snapshotsChanged = true;
    }
  }

  // 3. Voice Mode TTS
  if (wantVoiceModeTts) {
    if (current.voiceModeTts && !isLoopbackUrl(current.voiceModeTts.baseUrl)) {
      snapshots.voiceModeTts = omitKeys(current.voiceModeTts, READ_ONLY_KEYS);
      snapshotsChanged = true;
    }
    featuresPatch.voiceMode = {
      ...featuresPatch.voiceMode,
      tts: {
        provider: "openai",
        baseUrl: params.baseUrl,
        apiKey: params.token,
        model: params.ttsModel,
        voice: params.ttsVoiceId,
      },
    };
  } else if (current.voiceModeTts && isLoopbackUrl(current.voiceModeTts.baseUrl)) {
    const restored = prepareRestoreSite(snapshots.voiceModeTts, mistralKey);
    if (restored) {
      featuresPatch.voiceMode = { ...featuresPatch.voiceMode, tts: restored };
      delete snapshots.voiceModeTts;
      snapshotsChanged = true;
    }
  }

  if (snapshotsChanged) {
    await store.writePreviousSpeech(snapshots);
  }

  if (featuresPatch.dictation || featuresPatch.voiceMode) {
    await paseo.config.patch({ features: featuresPatch });
  }
}

export async function restoreAllSpeechSitesIfOurs(
  paseo: PaseoApi,
  store: SecretStore,
  baseUrl: string,
): Promise<void> {
  await syncAllSpeechSites(paseo, store, {
    baseUrl,
    token: "",
    hasKey: false,
    dictationSttEnabled: false,
    voiceModeSttEnabled: false,
    voiceModeTtsEnabled: false,
    sttModel: "",
    ttsModel: "",
    ttsVoiceId: "",
  });
}
