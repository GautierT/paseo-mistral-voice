import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  clearApiKeyRpc,
  DICTATION_PROMPT_HINT,
  listTtsVoicesRpc,
  MAX_CONTEXT_BIAS_ITEMS,
  mistralVoiceSettings,
  parseContextBias,
  previewTtsRpc,
  resetUsageRpc,
  setApiKeyRpc,
  statusRpc,
  testConnectionRpc,
  type MistralVoiceSettingsValues,
} from "./shared/contracts";
import {
  getManagedSitesStatus,
  restoreAllSpeechSitesIfOurs,
  syncAllSpeechSites,
} from "./server/config-manager";
import {
  listMistralTtsVoices,
  startMistralProxy,
  synthesizePreviewWav,
  testMistralConnection,
  type StartedProxy,
} from "./server/proxy";
import { SecretStore } from "./server/store";

export default async function contribute(server: PluginServerContext) {
  const store = new SecretStore(server.dataDir);
  const settingsHandle = server.registerSettings(mistralVoiceSettings);

  let currentSettings: MistralVoiceSettingsValues = mistralVoiceSettings.schema.parse({});
  const initialState = await settingsHandle.read();
  if (initialState.status === "ready") {
    currentSettings = initialState.values;
  }

  const imported = await store.bootstrapKeyFromDaemonConfig();
  if (imported) {
    console.log("[mistral-voice] Imported existing Mistral API key from Paseo config.");
  }

  let cachedHasApiKey = (await store.readMistralKey()) !== null;
  const shimToken = await store.getOrCreateShimToken();
  let lastTranscriptionAt: string | null = null;
  let lastDurationMs: number | null = null;
  let lastError: string | null = null;
  let stopping = false;

  const proxy: StartedProxy = await startMistralProxy({
    getToken: () => shimToken,
    getApiKey: () => store.readMistralKey(),
    getSettings: () => currentSettings,
    onSttSuccess: (durationMs, audioSeconds, model) => {
      lastTranscriptionAt = new Date().toISOString();
      lastDurationMs = durationMs;
      lastError = null;
      void store.recordSttUsage(audioSeconds, model).catch((err: unknown) => {
        console.error("[mistral-voice] Failed to persist STT usage:", err);
      });
    },
    onTtsSuccess: (chars) => {
      lastError = null;
      void store.recordTtsUsage(chars).catch((err: unknown) => {
        console.error("[mistral-voice] Failed to persist TTS usage:", err);
      });
    },
    onError: (msg) => {
      lastError = msg;
    },
  });

  console.log(`[mistral-voice] Loopback proxy listening on ${proxy.baseUrl}`);

  // Single serialized queue so concurrent ON/OFF/model changes or teardown never race.
  let syncChain: Promise<void> = Promise.resolve();
  const enqueueSync = (options?: { forceRestore?: boolean }): Promise<void> => {
    const task = syncChain.then(async () => {
      if (stopping && !options?.forceRestore) return;
      try {
        const hasKey = options?.forceRestore ? false : (await store.readMistralKey()) !== null;
        if (!options?.forceRestore) cachedHasApiKey = hasKey;
        await syncAllSpeechSites(server.paseo, store, {
          baseUrl: proxy.baseUrl,
          token: shimToken,
          hasKey,
          dictationSttEnabled: currentSettings.enabled,
          voiceModeSttEnabled: currentSettings.voiceModeSttEnabled,
          voiceModeTtsEnabled: currentSettings.voiceModeTtsEnabled,
          sttModel: currentSettings.model,
          ttsModel: currentSettings.ttsModel,
          ttsVoiceId: currentSettings.ttsVoiceId,
        });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        lastError = `Config sync failed: ${msg}`;
        console.error(`[mistral-voice] ${lastError}`);
      }
    });
    syncChain = task.catch(() => {});
    return task;
  };

  await enqueueSync();

  const stopPromptHook = server.addHook("agent.open.before", async ({ request }) => {
    if (request.background) return;
    if (!currentSettings.dictationPromptHint) return;
    if (!currentSettings.enabled || !cachedHasApiKey) return;
    if (!request.capabilities.appendSystemPrompt) return;
    return {
      ...request,
      appendSystemPrompt: [...(request.appendSystemPrompt ?? []), DICTATION_PROMPT_HINT],
    };
  });

  const stopSettingsSub = settingsHandle.subscribe((next) => {
    if (next.status !== "ready") return;
    const prev = currentSettings;
    currentSettings = next.values;
    if (
      prev.enabled !== currentSettings.enabled ||
      prev.model !== currentSettings.model ||
      prev.voiceModeSttEnabled !== currentSettings.voiceModeSttEnabled ||
      prev.voiceModeTtsEnabled !== currentSettings.voiceModeTtsEnabled ||
      prev.ttsModel !== currentSettings.ttsModel ||
      prev.ttsVoiceId !== currentSettings.ttsVoiceId
    ) {
      void enqueueSync();
    }
  });

  server.handle(statusRpc, async (_input, ctx) => {
    const [hasApiKey, managed, usage] = await Promise.all([
      store.readMistralKey().then((k) => k !== null),
      getManagedSitesStatus(ctx.paseo, proxy.baseUrl).catch(() => ({
        dictationStt: false,
        voiceModeStt: false,
        voiceModeTts: false,
      })),
      store.readUsage(),
    ]);
    cachedHasApiKey = hasApiKey;
    const parsedBias = parseContextBias(currentSettings.contextBias);
    return {
      proxyRunning: true,
      baseUrl: proxy.baseUrl,
      port: proxy.port,
      managingDictation: managed.dictationStt,
      managingVoiceModeStt: managed.voiceModeStt,
      managingVoiceModeTts: managed.voiceModeTts,
      hasApiKey,
      model: currentSettings.model,
      ttsModel: currentSettings.ttsModel,
      ttsVoiceId: currentSettings.ttsVoiceId,
      language: currentSettings.language,
      activeBiasCount: Math.min(parsedBias.length, MAX_CONTEXT_BIAS_ITEMS),
      totalParsedBiasCount: parsedBias.length,
      lastTranscriptionAt,
      lastDurationMs,
      lastError,
      usage,
    };
  });

  server.handle(setApiKeyRpc, async ({ apiKey }) => {
    await store.writeMistralKey(apiKey);
    cachedHasApiKey = true;
    lastError = null;
    await enqueueSync();
    return { ok: true };
  });

  server.handle(clearApiKeyRpc, async () => {
    // Restore previous speech settings BEFORE deleting the key, and mark bootstrap cleared
    // so the removed key is never silently re-imported on reload.
    cachedHasApiKey = false;
    await enqueueSync({ forceRestore: true });
    await store.clearMistralKey();
    return { ok: true };
  });

  server.handle(testConnectionRpc, async () => {
    const apiKey = await store.readMistralKey();
    if (!apiKey) {
      return {
        ok: false,
        status: 0,
        durationMs: 0,
        model: currentSettings.model,
        biasCount: 0,
        promptTokens: null,
        message: "No Mistral API key configured.",
      };
    }
    const result = await testMistralConnection(apiKey, currentSettings);
    lastError = result.ok ? null : result.message;
    return result;
  });

  server.handle(resetUsageRpc, async () => store.resetUsage());

  server.handle(listTtsVoicesRpc, async () => {
    const apiKey = await store.readMistralKey();
    if (!apiKey) return { voices: [] };
    const voices = await listMistralTtsVoices(apiKey);
    return { voices };
  });

  server.handle(previewTtsRpc, async ({ voiceId, locale }) => {
    const apiKey = await store.readMistralKey();
    if (!apiKey) throw new Error("Mistral API key is not configured.");
    return synthesizePreviewWav(apiKey, currentSettings.ttsModel, voiceId, locale);
  });

  return async () => {
    stopping = true;
    stopPromptHook();
    stopSettingsSub();
    await syncChain;
    await restoreAllSpeechSitesIfOurs(server.paseo, store, proxy.baseUrl).catch((err: unknown) => {
      console.error("[mistral-voice] Failed to restore speech config on stop:", err);
    });
    await proxy.stop();
    console.log("[mistral-voice] Stopped.");
  };
}
