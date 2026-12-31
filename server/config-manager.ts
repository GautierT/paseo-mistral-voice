import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  readRawDaemonSpeechSites,
  type PreviousSpeechSnapshots,
  type RawDaemonSpeechSites,
  type SecretStore,
} from "./store";

export type PaseoApi = PluginServerContext["paseo"];

export const GATEWAY_BASE_PATH = "/mistral-voice/v1";

const READ_ONLY_KEYS = ["hasApiKey", "hasCustomBaseUrl"] as const;
const OPENAI_STT_FIELDS = ["apiKey", "baseUrl", "model", "language", "confidenceThreshold"] as const;
const OPENAI_TTS_FIELDS = ["apiKey", "baseUrl", "model", "voice"] as const;

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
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

/**
 * Matches ONLY URLs belonging to mistral-voice's dedicated loopback route
 * (or the exact active baseUrl). Never matches unrelated local servers such as
 * a user's own Whisper instance on http://127.0.0.1:8000/v1.
 */
export function isOurGatewayUrl(url: unknown, activeBaseUrl?: string): boolean {
  if (typeof url !== "string") return false;
  if (activeBaseUrl && url === activeBaseUrl) return true;
  return /^http:\/\/127\.0\.0\.1:\d+\/mistral-voice\/v1\/?$/.test(url);
}

function extractWireSpeechSites(config: unknown): RawDaemonSpeechSites {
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
  const sites = extractWireSpeechSites(config);
  const matches = (site: Record<string, unknown> | null) =>
    site?.provider === "openai" && site.baseUrl === baseUrl;
  return {
    dictationStt: matches(sites.dictationStt),
    voiceModeStt: matches(sites.voiceModeStt),
    voiceModeTts: matches(sites.voiceModeTts),
  };
}

/**
 * Builds a lossless restore patch for Paseo's mergeSpeechSettingsPatch:
 * - For `openai` -> `openai`, Paseo merges keys instead of replacing, so every
 *   optional OpenAI field absent from the snapshot must be explicitly set to `null`.
 * - For `openai` -> `local`, Paseo replaces the site cleanly when `provider` changes.
 */
export function buildRestorePatch(
  snapshot: Record<string, unknown> | null | undefined,
  kind: "stt" | "tts",
): Record<string, unknown> | null {
  if (!snapshot || typeof snapshot.provider !== "string") return null;
  const clean = omitKeys(snapshot, READ_ONLY_KEYS);

  if (clean.provider === "openai") {
    const fields = kind === "stt" ? OPENAI_STT_FIELDS : OPENAI_TTS_FIELDS;
    const patch: Record<string, unknown> = { provider: "openai" };
    for (const field of fields) {
      const val = clean[field];
      patch[field] = val !== undefined ? val : null;
    }
    return patch;
  }

  return clean;
}

function snapshotSourceSite(
  rawSite: Record<string, unknown> | null,
  wireSite: Record<string, unknown> | null,
): Record<string, unknown> {
  // Prefer the raw config.json block so real apiKey / baseUrl / model values survive restore.
  if (rawSite && typeof rawSite.provider === "string") {
    return omitKeys(rawSite, READ_ONLY_KEYS);
  }
  if (wireSite && typeof wireSite.provider === "string") {
    return omitKeys(wireSite, READ_ONLY_KEYS);
  }
  // Unconfigured site defaults to local in Paseo.
  return { provider: "local" };
}

export interface SyncSpeechParams {
  baseUrl: string;
  token: string;
  hasKey: boolean;
  dictationSttEnabled: boolean;
  voiceModeSttEnabled: boolean;
  voiceModeTtsEnabled: boolean;
  sttModel: string;
  ttsModel: string;
  ttsVoiceId: string;
  readRawSites?: () => Promise<RawDaemonSpeechSites | null>;
}

export async function syncAllSpeechSites(
  paseo: PaseoApi,
  store: SecretStore,
  params: SyncSpeechParams,
): Promise<void> {
  const [{ config }, rawSites, snapshots] = await Promise.all([
    paseo.config.get(),
    (params.readRawSites ?? readRawDaemonSpeechSites)(),
    store.readPreviousSpeech(),
  ]);

  const wireSites = extractWireSpeechSites(config);
  const nextSnapshots: PreviousSpeechSnapshots = { ...snapshots };

  const wantDictationStt = params.hasKey && params.dictationSttEnabled;
  const wantVoiceModeStt = params.hasKey && params.voiceModeSttEnabled;
  const wantVoiceModeTts = params.hasKey && params.voiceModeTtsEnabled;

  let snapshotsChanged = false;
  const featuresPatch: {
    dictation?: { stt?: Record<string, unknown> };
    voiceMode?: { stt?: Record<string, unknown>; tts?: Record<string, unknown> };
  } = {};

  // 1. Dictation STT
  const dictOurs = isOurGatewayUrl(wireSites.dictationStt?.baseUrl, params.baseUrl);
  if (wantDictationStt) {
    if (!dictOurs) {
      nextSnapshots.dictationStt = snapshotSourceSite(
        rawSites?.dictationStt ?? null,
        wireSites.dictationStt,
      );
      snapshotsChanged = true;
    }
    featuresPatch.dictation = {
      stt: {
        provider: "openai",
        baseUrl: params.baseUrl,
        apiKey: params.token,
        model: params.sttModel,
        language: null,
        confidenceThreshold: null,
      },
    };
  } else if (dictOurs) {
    const restored = buildRestorePatch(nextSnapshots.dictationStt, "stt");
    if (restored) {
      featuresPatch.dictation = { stt: restored };
      delete nextSnapshots.dictationStt;
      snapshotsChanged = true;
    }
  }

  // 2. Voice Mode STT
  const vmSttOurs = isOurGatewayUrl(wireSites.voiceModeStt?.baseUrl, params.baseUrl);
  if (wantVoiceModeStt) {
    if (!vmSttOurs) {
      nextSnapshots.voiceModeStt = snapshotSourceSite(
        rawSites?.voiceModeStt ?? null,
        wireSites.voiceModeStt,
      );
      snapshotsChanged = true;
    }
    featuresPatch.voiceMode = {
      ...featuresPatch.voiceMode,
      stt: {
        provider: "openai",
        baseUrl: params.baseUrl,
        apiKey: params.token,
        model: params.sttModel,
        language: null,
        confidenceThreshold: null,
      },
    };
  } else if (vmSttOurs) {
    const restored = buildRestorePatch(nextSnapshots.voiceModeStt, "stt");
    if (restored) {
      featuresPatch.voiceMode = { ...featuresPatch.voiceMode, stt: restored };
      delete nextSnapshots.voiceModeStt;
      snapshotsChanged = true;
    }
  }

  // 3. Voice Mode TTS
  const vmTtsOurs = isOurGatewayUrl(wireSites.voiceModeTts?.baseUrl, params.baseUrl);
  if (wantVoiceModeTts) {
    if (!vmTtsOurs) {
      nextSnapshots.voiceModeTts = snapshotSourceSite(
        rawSites?.voiceModeTts ?? null,
        wireSites.voiceModeTts,
      );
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
  } else if (vmTtsOurs) {
    const restored = buildRestorePatch(nextSnapshots.voiceModeTts, "tts");
    if (restored) {
      featuresPatch.voiceMode = { ...featuresPatch.voiceMode, tts: restored };
      delete nextSnapshots.voiceModeTts;
      snapshotsChanged = true;
    }
  }

  // Persist snapshots BEFORE mutating Paseo config so a crash mid-patch never loses them.
  if (snapshotsChanged && (wantDictationStt || wantVoiceModeStt || wantVoiceModeTts)) {
    await store.writePreviousSpeech(nextSnapshots);
  }

  if (featuresPatch.dictation || featuresPatch.voiceMode) {
    await paseo.config.patch({ features: featuresPatch });
  }

  // Clear consumed snapshots only AFTER Paseo accepted the restore patch.
  if (snapshotsChanged && !(wantDictationStt || wantVoiceModeStt || wantVoiceModeTts)) {
    await store.writePreviousSpeech(nextSnapshots);
  } else if (snapshotsChanged) {
    await store.writePreviousSpeech(nextSnapshots);
  }
}

export async function restoreAllSpeechSitesIfOurs(
  paseo: PaseoApi,
  store: SecretStore,
  baseUrl: string,
  readRawSites?: () => Promise<RawDaemonSpeechSites | null>,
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
    readRawSites,
  });
}
