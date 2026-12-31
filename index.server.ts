import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  clearApiKeyRpc,
  DICTATION_PROMPT_HINT,
  MAX_CONTEXT_BIAS_ITEMS,
  mistralVoiceSettings,
  parseContextBias,
  setApiKeyRpc,
  statusRpc,
  testConnectionRpc,
  type MistralVoiceSettingsValues,
} from "./shared/contracts";
import {
  isManagingDictation,
  restoreDictationIfOurs,
  takeOverDictation,
} from "./server/config-manager";
import { startMistralProxy, testMistralConnection, type StartedProxy } from "./server/proxy";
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

  const shimToken = await store.getOrCreateShimToken();
  let lastTranscriptionAt: string | null = null;
  let lastDurationMs: number | null = null;
  let lastError: string | null = null;

  const proxy: StartedProxy = await startMistralProxy({
    getToken: () => shimToken,
    getApiKey: () => store.readMistralKey(),
    getSettings: () => currentSettings,
    onSuccess: (durationMs) => {
      lastTranscriptionAt = new Date().toISOString();
      lastDurationMs = durationMs;
      lastError = null;
    },
    onError: (msg) => {
      lastError = msg;
    },
  });

  console.log(`[mistral-voice] Loopback proxy listening on ${proxy.baseUrl}`);

  const syncDictationRouting = async () => {
    try {
      const hasKey = (await store.readMistralKey()) !== null;
      if (currentSettings.enabled && hasKey) {
        await takeOverDictation(
          server.paseo,
          store,
          proxy.baseUrl,
          shimToken,
          currentSettings.model,
        );
      } else {
        await restoreDictationIfOurs(server.paseo, store, proxy.baseUrl);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      lastError = `Config sync failed: ${msg}`;
      console.error(`[mistral-voice] ${lastError}`);
    }
  };

  await syncDictationRouting();

  const stopPromptHook = server.addHook("agent.open.before", async ({ request }) => {
    if (request.background) return;
    if (!currentSettings.dictationPromptHint) return;
    if (!request.capabilities.appendSystemPrompt) return;
    return {
      ...request,
      appendSystemPrompt: [...(request.appendSystemPrompt ?? []), DICTATION_PROMPT_HINT],
    };
  });

  const stopSettingsSub = settingsHandle.subscribe((next) => {
    if (next.status !== "ready") return;
    const prevEnabled = currentSettings.enabled;
    const prevModel = currentSettings.model;
    currentSettings = next.values;
    if (prevEnabled !== currentSettings.enabled || prevModel !== currentSettings.model) {
      void syncDictationRouting();
    }
  });

  server.handle(statusRpc, async (_input, ctx) => {
    const hasApiKey = (await store.readMistralKey()) !== null;
    const managingDictation = await isManagingDictation(ctx.paseo, proxy.baseUrl).catch(
      () => false,
    );
    const parsedBias = parseContextBias(currentSettings.contextBias);
    return {
      proxyRunning: true,
      baseUrl: proxy.baseUrl,
      port: proxy.port,
      managingDictation,
      hasApiKey,
      model: currentSettings.model,
      language: currentSettings.language,
      activeBiasCount: Math.min(parsedBias.length, MAX_CONTEXT_BIAS_ITEMS),
      totalParsedBiasCount: parsedBias.length,
      lastTranscriptionAt,
      lastDurationMs,
      lastError,
    };
  });

  server.handle(setApiKeyRpc, async ({ apiKey }) => {
    await store.writeMistralKey(apiKey);
    lastError = null;
    await syncDictationRouting();
    return { ok: true };
  });

  server.handle(clearApiKeyRpc, async () => {
    await store.clearMistralKey();
    await syncDictationRouting();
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
        message: "Aucune clé API Mistral enregistrée.",
      };
    }
    const result = await testMistralConnection(apiKey, currentSettings);
    if (result.ok) {
      lastError = null;
    } else {
      lastError = result.message;
    }
    return result;
  });

  return async () => {
    stopPromptHook();
    stopSettingsSub();
    await restoreDictationIfOurs(server.paseo, store, proxy.baseUrl).catch((err: unknown) => {
      console.error("[mistral-voice] Failed to restore dictation config on stop:", err);
    });
    await proxy.stop();
    console.log("[mistral-voice] Stopped.");
  };
}
