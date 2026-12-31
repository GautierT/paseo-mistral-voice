import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import {
  buildRestorePatch,
  GATEWAY_BASE_PATH,
  isOurGatewayUrl,
  restoreAllSpeechSitesIfOurs,
  syncAllSpeechSites,
  type PaseoApi,
} from "../server/config-manager";
import { extractBoundary, parseMultipart } from "../server/multipart";
import { buildMistralMultipart, computeSttTimeoutMs } from "../server/proxy";
import { SecretStore, type RawDaemonSpeechSites } from "../server/store";
import { createTestWav16k, extractPcmFromWav } from "../server/wav";
import { MAX_CONTEXT_BIAS_ITEMS, parseContextBias } from "../shared/contracts";
import { messages } from "../client/translations";

/**
 * Mirrors Paseo daemon's exact mergeSpeechSettingsPatch behavior from speech-settings.js:
 * - Same provider: merges fields, deleting keys explicitly set to null/empty, keeping omitted keys.
 * - Different provider: replaces the site cleanly.
 * - Wire read (`config.get()`) redacts `apiKey` into `hasApiKey: boolean` + `hasCustomBaseUrl`.
 */
function createMockPaseoDaemon(initial: {
  dictationStt?: Record<string, unknown>;
  voiceModeStt?: Record<string, unknown>;
  voiceModeTts?: Record<string, unknown>;
}) {
  const persisted: {
    dictationStt?: Record<string, unknown>;
    voiceModeStt?: Record<string, unknown>;
    voiceModeTts?: Record<string, unknown>;
  } = {
    dictationStt: initial.dictationStt ? { ...initial.dictationStt } : undefined,
    voiceModeStt: initial.voiceModeStt ? { ...initial.voiceModeStt } : undefined,
    voiceModeTts: initial.voiceModeTts ? { ...initial.voiceModeTts } : undefined,
  };

  function mergeSite(
    current: Record<string, unknown> | undefined,
    patch: Record<string, unknown>,
  ): Record<string, unknown> {
    const curProv = (current?.provider as string | undefined) ?? "local";
    const providerChanged = patch.provider !== undefined && patch.provider !== curProv;
    const next: Record<string, unknown> = providerChanged ? {} : { ...current };
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) continue;
      if (v === null || (typeof v === "string" && !v.trim())) delete next[k];
      else next[k] = typeof v === "string" ? v.trim() : v;
    }
    if (!next.provider) next.provider = "local";
    return next;
  }

  function toWire(site: Record<string, unknown> | undefined): Record<string, unknown> {
    const s = site ?? { provider: "local" };
    const { apiKey, ...rest } = s;
    if (s.provider === "openai") {
      return {
        ...rest,
        provider: "openai",
        hasApiKey: typeof apiKey === "string" && apiKey.length > 0,
        hasCustomBaseUrl: typeof s.baseUrl === "string" && !s.baseUrl.includes("api.openai.com"),
      };
    }
    return { ...rest, provider: s.provider ?? "local" };
  }

  const paseo = {
    config: {
      async get() {
        return {
          config: {
            features: {
              dictation: { enabled: true, stt: toWire(persisted.dictationStt) },
              voiceMode: {
                enabled: false,
                stt: toWire(persisted.voiceModeStt),
                tts: toWire(persisted.voiceModeTts),
              },
            },
          },
        };
      },
      async patch(patch: {
        features?: {
          dictation?: { stt?: Record<string, unknown> };
          voiceMode?: { stt?: Record<string, unknown>; tts?: Record<string, unknown> };
        };
      }) {
        if (patch.features?.dictation?.stt) {
          persisted.dictationStt = mergeSite(persisted.dictationStt, patch.features.dictation.stt);
        }
        if (patch.features?.voiceMode?.stt) {
          persisted.voiceModeStt = mergeSite(persisted.voiceModeStt, patch.features.voiceMode.stt);
        }
        if (patch.features?.voiceMode?.tts) {
          persisted.voiceModeTts = mergeSite(persisted.voiceModeTts, patch.features.voiceMode.tts);
        }
      },
    },
  } as unknown as PaseoApi;

  const readRawSites = async (): Promise<RawDaemonSpeechSites> => ({
    dictationStt: persisted.dictationStt ? { ...persisted.dictationStt } : null,
    voiceModeStt: persisted.voiceModeStt ? { ...persisted.voiceModeStt } : null,
    voiceModeTts: persisted.voiceModeTts ? { ...persisted.voiceModeTts } : null,
  });

  return { paseo, persisted, readRawSites };
}

describe("WAV -> PCM16 extraction", () => {
  it("extracts PCM16 payload and sample rate from standard WAV", () => {
    const wav = createTestWav16k(0.25, 24000);
    const out = extractPcmFromWav(wav);
    assert.equal(out.sampleRate, 24000);
    assert.equal(out.channels, 1);
    assert.equal(out.bitsPerSample, 16);
    assert.equal(out.pcm.length, 24000 * 0.25 * 2);
  });

  it("skips extra JUNK/LIST chunks before data chunk", () => {
    const pcmData = Buffer.from([0x10, 0x00, 0x20, 0x00, 0x30, 0x00, 0x40, 0x00]);
    const fmtBody = Buffer.alloc(16);
    fmtBody.writeUInt16LE(1, 0); // PCM
    fmtBody.writeUInt16LE(1, 2); // mono
    fmtBody.writeUInt32LE(24000, 4);
    fmtBody.writeUInt32LE(48000, 8);
    fmtBody.writeUInt16LE(2, 12);
    fmtBody.writeUInt16LE(16, 14);

    const junkChunk = Buffer.concat([
      Buffer.from("JUNK"),
      Buffer.from([0x04, 0x00, 0x00, 0x00]),
      Buffer.from([0xde, 0xad, 0xbe, 0xef]),
    ]);
    const fmtChunk = Buffer.concat([Buffer.from("fmt "), Buffer.from([16, 0, 0, 0]), fmtBody]);
    const dataChunk = Buffer.concat([Buffer.from("data"), Buffer.from([8, 0, 0, 0]), pcmData]);
    const body = Buffer.concat([Buffer.from("WAVE"), fmtChunk, junkChunk, dataChunk]);
    const riff = Buffer.alloc(8);
    riff.write("RIFF", 0);
    riff.writeUInt32LE(body.length, 4);

    const out = extractPcmFromWav(Buffer.concat([riff, body]));
    assert.equal(out.sampleRate, 24000);
    assert.deepEqual(out.pcm, pcmData);
  });

  it("rejects float32 WAV (audioFormat=3) instead of emitting noise", () => {
    const wav = createTestWav16k(0.1, 24000);
    wav.writeUInt16LE(3, 20); // IEEE float
    wav.writeUInt16LE(32, 34);
    assert.throws(() => extractPcmFromWav(wav), /Unsupported WAV audio format/);
  });
});

describe("context_bias parsing & adaptive timeout", () => {
  it("ignores comments, splits commas and newlines, deduplicates case-insensitively", () => {
    const parsed = parseContextBias(
      "# Header\nPaseo, paseo, TypeScript\n  \n# Another\nworktree, Worktree\nOpenAPI",
    );
    assert.deepEqual(parsed, ["Paseo", "TypeScript", "worktree", "OpenAPI"]);
  });

  it("scales STT timeout with upload size and caps at 4 minutes", () => {
    assert.equal(computeSttTimeoutMs(100_000), 40_000);
    assert.equal(computeSttTimeoutMs(19 * 1024 * 1024), 220_000);
    assert.equal(computeSttTimeoutMs(50 * 1024 * 1024), 240_000);
  });
});

describe("multipart round-trip", () => {
  it("preserves binary WAV bytes and caps context_bias at 100 entries", () => {
    const wav = createTestWav16k(0.1, 16000);
    const terms = Array.from({ length: 120 }, (_, i) => `term-${i}`);
    const built = buildMistralMultipart({
      audio: wav,
      filename: "sample.wav",
      contentType: "audio/wav",
      model: "voxtral-small-transcribe-3-1",
      language: "fr",
      contextBiasTerms: terms,
    });
    const boundary = extractBoundary(built.contentType);
    assert.ok(boundary);
    const parsed = parseMultipart(built.body, boundary);
    assert.equal(parsed.files.length, 1);
    assert.deepEqual(parsed.files[0]?.data, wav);
    assert.equal(parsed.fields.get("model"), "voxtral-small-transcribe-3-1");
    assert.equal(parsed.fields.get("language"), "fr");

    const biasCount = built.body.toString("utf8").split('name="context_bias"').length - 1;
    assert.equal(biasCount, MAX_CONTEXT_BIAS_ITEMS);
  });
});

describe("config-manager lossless snapshot & restore", () => {
  const gatewayUrl = `http://127.0.0.1:18765${GATEWAY_BASE_PATH}`;

  it("only matches /mistral-voice/v1 URLs, never unrelated local Whisper servers", () => {
    assert.equal(isOurGatewayUrl(gatewayUrl), true);
    assert.equal(isOurGatewayUrl("http://127.0.0.1:8000/v1"), false);
    assert.equal(isOurGatewayUrl("http://127.0.0.1:18765/v1"), false);
  });

  it("losslessly restores official OpenAI config (clears baseUrl, keeps apiKey & model)", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "mv-test-"));
    try {
      const store = new SecretStore(tmpDir);
      const { paseo, persisted, readRawSites } = createMockPaseoDaemon({
        dictationStt: { provider: "openai", apiKey: "sk-real-openai", model: "gpt-transcribe" },
      });

      await syncAllSpeechSites(paseo, store, {
        baseUrl: gatewayUrl,
        token: "mv_tok",
        hasKey: true,
        dictationSttEnabled: true,
        voiceModeSttEnabled: false,
        voiceModeTtsEnabled: false,
        sttModel: "voxtral-small-transcribe-3-1",
        ttsModel: "voxtral-mini-tts-3-1",
        ttsVoiceId: "v1",
        readRawSites,
      });
      assert.equal(persisted.dictationStt?.baseUrl, gatewayUrl);
      assert.equal(persisted.dictationStt?.apiKey, "mv_tok");

      await restoreAllSpeechSitesIfOurs(paseo, store, gatewayUrl, readRawSites);
      assert.deepEqual(persisted.dictationStt, {
        provider: "openai",
        apiKey: "sk-real-openai",
        model: "gpt-transcribe",
      });
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("losslessly restores Groq and local Whisper on 127.0.0.1:8000/v1", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "mv-test-"));
    try {
      const store = new SecretStore(tmpDir);
      const { paseo, persisted, readRawSites } = createMockPaseoDaemon({
        dictationStt: {
          provider: "openai",
          baseUrl: "http://127.0.0.1:8000/v1",
          model: "whisper-1",
        },
        voiceModeStt: {
          provider: "openai",
          baseUrl: "https://api.groq.com/openai/v1",
          apiKey: "gsk-secret",
          model: "whisper-large-v3-turbo",
        },
      });

      await syncAllSpeechSites(paseo, store, {
        baseUrl: gatewayUrl,
        token: "mv_tok",
        hasKey: true,
        dictationSttEnabled: true,
        voiceModeSttEnabled: true,
        voiceModeTtsEnabled: false,
        sttModel: "voxtral-small-transcribe-3-1",
        ttsModel: "voxtral-mini-tts-3-1",
        ttsVoiceId: "v1",
        readRawSites,
      });
      assert.equal(persisted.dictationStt?.baseUrl, gatewayUrl);
      assert.equal(persisted.voiceModeStt?.baseUrl, gatewayUrl);

      await restoreAllSpeechSitesIfOurs(paseo, store, gatewayUrl, readRawSites);
      assert.deepEqual(persisted.dictationStt, {
        provider: "openai",
        baseUrl: "http://127.0.0.1:8000/v1",
        model: "whisper-1",
      });
      assert.deepEqual(persisted.voiceModeStt, {
        provider: "openai",
        baseUrl: "https://api.groq.com/openai/v1",
        apiKey: "gsk-secret",
        model: "whisper-large-v3-turbo",
      });
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("does not overwrite config if user manually switched away from gateway", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "mv-test-"));
    try {
      const store = new SecretStore(tmpDir);
      const { paseo, persisted, readRawSites } = createMockPaseoDaemon({
        dictationStt: { provider: "local", model: "parakeet-tdt-0.6b-v3-int8" },
      });

      await syncAllSpeechSites(paseo, store, {
        baseUrl: gatewayUrl,
        token: "mv_tok",
        hasKey: true,
        dictationSttEnabled: true,
        voiceModeSttEnabled: false,
        voiceModeTtsEnabled: false,
        sttModel: "voxtral-small-transcribe-3-1",
        ttsModel: "voxtral-mini-tts-3-1",
        ttsVoiceId: "v1",
        readRawSites,
      });
      // User switches manually to Groq in Paseo UI
      persisted.dictationStt = {
        provider: "openai",
        baseUrl: "https://api.groq.com/openai/v1",
        apiKey: "gsk-manual",
      };

      await restoreAllSpeechSitesIfOurs(paseo, store, gatewayUrl, readRawSites);
      assert.equal(persisted.dictationStt.baseUrl, "https://api.groq.com/openai/v1");
      assert.equal(persisted.dictationStt.apiKey, "gsk-manual");
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("buildRestorePatch explicitly nulls missing OpenAI fields", () => {
    const patch = buildRestorePatch({ provider: "openai", apiKey: "sk-1" }, "stt");
    assert.deepEqual(patch, {
      provider: "openai",
      apiKey: "sk-1",
      baseUrl: null,
      model: null,
      language: null,
      confidenceThreshold: null,
    });
  });
});

describe("SecretStore atomic usage & bootstrap-once", () => {
  it("serializes concurrent usage updates and resetUsage cleanly", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "mv-store-"));
    try {
      const store = new SecretStore(tmpDir);
      await Promise.all([
        store.recordSttUsage(30, "voxtral-small-transcribe-3-1"),
        store.recordSttUsage(30, "voxtral-small-transcribe-3-1"),
        store.recordTtsUsage(42),
      ]);
      const stats = await store.readUsage();
      assert.equal(stats.monthAudioSeconds, 60);
      assert.equal(stats.monthRequests, 2);
      assert.equal(stats.monthTtsChars, 42);
      assert.ok(Math.abs(stats.monthEstimatedUsd - 0.004) < 1e-9);

      const reset = await store.resetUsage();
      assert.equal(reset.monthRequests, 0);
      assert.equal(reset.totalRequests, 0);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("imports key once and never re-imports after explicit clearMistralKey", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "mv-boot-"));
    const fakeHome = await fs.mkdtemp(path.join(os.tmpdir(), "mv-home-"));
    try {
      await fs.writeFile(
        path.join(fakeHome, "config.json"),
        JSON.stringify({
          features: {
            dictation: {
              stt: {
                provider: "openai",
                baseUrl: "https://api.mistral.ai/v1",
                apiKey: "mistral-secret-key",
              },
            },
          },
        }),
      );
      const store = new SecretStore(tmpDir, fakeHome);
      assert.equal(await store.bootstrapKeyFromDaemonConfig(), true);
      assert.equal(await store.readMistralKey(), "mistral-secret-key");

      await store.clearMistralKey();
      assert.equal(await store.readMistralKey(), null);
      // Must NOT re-import on next startup after explicit removal!
      assert.equal(await store.bootstrapKeyFromDaemonConfig(), false);
      assert.equal(await store.readMistralKey(), null);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
      await fs.rm(fakeHome, { recursive: true, force: true });
    }
  });
});

describe("client translations runtime validation", () => {
  it("loads defineTranslations without invalid key or placeholder errors", () => {
    assert.ok(messages.message("plugin.title"));
    assert.ok(messages.message("command.openSettings"));
    assert.ok(messages.message("status.activeSummary", { baseUrl: "http://127.0.0.1", count: 72 }));
    assert.ok(messages.message("bias.savedMsg", { count: 24 }));
    assert.ok(messages.message("voiceMode.ttsVoiceHint", { count: 74 }));
  });
});
