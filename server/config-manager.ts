import type { PaseoApi } from "@getpaseo/client";
import type { SecretStore } from "./store";

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
}

function getDictationStt(config: unknown): Record<string, unknown> | null {
  const root = asRecord(config);
  const features = asRecord(root?.features);
  const dictation = asRecord(features?.dictation);
  return asRecord(dictation?.stt);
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

export async function isManagingDictation(paseo: PaseoApi, baseUrl: string): Promise<boolean> {
  const { config } = await paseo.config.get();
  const stt = getDictationStt(config);
  return stt?.provider === "openai" && stt.baseUrl === baseUrl;
}

export async function takeOverDictation(
  paseo: PaseoApi,
  store: SecretStore,
  baseUrl: string,
  token: string,
  model: string,
): Promise<void> {
  const { config } = await paseo.config.get();
  const current = getDictationStt(config);

  // Only snapshot non-loopback configs so a reload never overwrites the real original setting.
  if (current && !isLoopbackUrl(current.baseUrl)) {
    await store.writePreviousDictation(
      omitKeys(current, ["hasApiKey", "hasCustomBaseUrl", "apiKey"]),
    );
  }

  await paseo.config.patch({
    features: {
      dictation: {
        stt: {
          provider: "openai",
          baseUrl,
          apiKey: token,
          model,
        },
      },
    },
  });
}

export async function restoreDictationIfOurs(
  paseo: PaseoApi,
  store: SecretStore,
  baseUrl: string,
): Promise<boolean> {
  const { config } = await paseo.config.get();
  const current = getDictationStt(config);
  if (!current || (current.baseUrl !== baseUrl && !isLoopbackUrl(current.baseUrl))) {
    return false;
  }

  const previous = await store.readPreviousDictation();
  if (!previous || typeof previous.provider !== "string") {
    return false;
  }

  const clean = omitKeys(previous, ["hasApiKey", "hasCustomBaseUrl", "apiKey"]);
  // If restoring native Mistral config, put back the stored Mistral API key so dictation keeps working.
  if (
    clean.provider === "openai" &&
    typeof clean.baseUrl === "string" &&
    clean.baseUrl.includes("api.mistral.ai")
  ) {
    const mistralKey = await store.readMistralKey();
    if (mistralKey) clean.apiKey = mistralKey;
  }

  await paseo.config.patch({
    features: {
      dictation: {
        stt: clean,
      },
    },
  });
  await store.clearPreviousDictation();
  return true;
}
