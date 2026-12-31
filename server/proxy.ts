import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
  DEFAULT_TTS_VOICE_ID,
  MAX_CONTEXT_BIAS_ITEMS,
  parseContextBias,
  type MistralModelId,
  type MistralVoiceSettingsValues,
} from "../shared/contracts";
import { extractBoundary, parseMultipart } from "./multipart";

const MISTRAL_TRANSCRIPTIONS_URL = "https://api.mistral.ai/v1/audio/transcriptions";
const MISTRAL_SPEECH_URL = "https://api.mistral.ai/v1/audio/speech";
const MISTRAL_VOICES_URL = "https://api.mistral.ai/v1/audio/voices?limit=100";

const MAX_BODY_BYTES = 25 * 1024 * 1024;
const PREFERRED_PORT = 18765;
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_RETRIES = 1;
const RETRY_DELAY_MS = 350;

export interface ProxyCallbacks {
  getToken: () => string;
  getApiKey: () => Promise<string | null>;
  getSettings: () => MistralVoiceSettingsValues;
  onSttSuccess: (durationMs: number, audioSeconds: number, model: MistralModelId) => void;
  onTtsSuccess: (chars: number) => void;
  onError: (message: string) => void;
}

export interface StartedProxy {
  server: Server;
  port: number;
  baseUrl: string;
  stop: () => Promise<void>;
}

export interface MistralVoiceSummary {
  id: string;
  name: string;
  languages: string[];
  gender: string | null;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

function openAiError(message: string): unknown {
  return { error: { message, type: "server_error", code: "mistral_voice_error" } };
}

function checkBearer(req: IncomingMessage, expectedToken: string): boolean {
  const header = req.headers.authorization;
  if (!header) return false;
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match?.[1]) return false;
  const provided = Buffer.from(match[1].trim());
  const expected = Buffer.from(expectedToken);
  if (provided.length !== expected.length) return false;
  return timingSafeEqual(provided, expected);
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buf.length;
    if (total > MAX_BODY_BYTES) throw new Error("Audio payload exceeds 25 MB limit.");
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

function normalizeLanguage(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === "auto") return undefined;
  return trimmed.split(/[-_]/)[0]?.toLowerCase() || undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

async function fetchWithTimeoutRetry(
  url: string,
  init: RequestInit,
  label: string,
): Promise<Response> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const res = await fetch(url, {
        ...init,
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (!res.ok && isRetryableStatus(res.status) && attempt < MAX_RETRIES) {
        console.warn(
          `[mistral-voice] ${label} HTTP ${res.status}, retrying (${attempt + 1}/${MAX_RETRIES})…`,
        );
        await sleep(RETRY_DELAY_MS * (attempt + 1));
        continue;
      }
      return res;
    } catch (err: unknown) {
      clearTimeout(timer);
      lastError = err;
      if (attempt < MAX_RETRIES) {
        const reason = err instanceof Error ? err.message : String(err);
        console.warn(
          `[mistral-voice] ${label} failed (${reason}), retrying (${attempt + 1}/${MAX_RETRIES})…`,
        );
        await sleep(RETRY_DELAY_MS * (attempt + 1));
        continue;
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

function estimateWavDurationSeconds(audio: Buffer): number {
  if (audio.length > 44 && audio.subarray(0, 4).toString("ascii") === "RIFF") {
    const byteRate = audio.readUInt32LE(28);
    if (byteRate > 0) return (audio.length - 44) / byteRate;
  }
  // Fallback for 16 kHz mono PCM16
  return Math.max(0, audio.length / 32000);
}

export function buildMistralMultipart(params: {
  audio: Buffer;
  filename: string;
  contentType: string;
  model: string;
  language?: string;
  contextBiasTerms: string[];
}): { body: Buffer; contentType: string } {
  const boundary = `----MistralVoice${randomBytes(12).toString("hex")}`;
  const chunks: Buffer[] = [];
  const pushField = (name: string, value: string) => {
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
        "utf8",
      ),
    );
  };

  pushField("model", params.model);
  if (params.language) {
    pushField("language", params.language);
  }
  for (const term of params.contextBiasTerms.slice(0, MAX_CONTEXT_BIAS_ITEMS)) {
    pushField("context_bias", term);
  }

  const safeFilename = params.filename.replace(/["\r\n]/g, "_") || "audio.wav";
  const safeType = params.contentType.replace(/[\r\n]/g, "") || "audio/wav";
  chunks.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${safeFilename}"\r\nContent-Type: ${safeType}\r\n\r\n`,
      "utf8",
    ),
  );
  chunks.push(params.audio);
  chunks.push(Buffer.from(`\r\n--${boundary}--\r\n`, "utf8"));

  return {
    body: Buffer.concat(chunks),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

export async function startMistralProxy(callbacks: ProxyCallbacks): Promise<StartedProxy> {
  const server = createServer((req, res) => {
    void handleRequest(req, res, callbacks).catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      callbacks.onError(msg);
      if (!res.headersSent) sendJson(res, 500, openAiError(msg));
    });
  });

  await listenWithFallback(server, PREFERRED_PORT);
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : PREFERRED_PORT;

  return {
    server,
    port,
    baseUrl: `http://127.0.0.1:${port}/v1`,
    stop: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

function listenWithFallback(server: Server, preferredPort: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException) => {
      if (error.code === "EADDRINUSE" && preferredPort !== 0) {
        server.removeListener("listening", onListening);
        server.listen(0, "127.0.0.1", () => resolve());
        server.once("error", reject);
      } else {
        reject(error);
      }
    };
    const onListening = () => {
      server.removeListener("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(preferredPort, "127.0.0.1");
  });
}

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  callbacks: ProxyCallbacks,
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const settings = callbacks.getSettings();
  const biasTerms = parseContextBias(settings.contextBias).slice(0, MAX_CONTEXT_BIAS_ITEMS);

  if (req.method === "GET" && url.pathname === "/health") {
    sendJson(res, 200, {
      ok: true,
      service: "mistral-voice",
      model: settings.model,
      ttsModel: settings.ttsModel,
      biasCount: biasTerms.length,
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/v1/audio/transcriptions") {
    await handleStt(req, res, callbacks, settings, biasTerms);
    return;
  }

  if (req.method === "POST" && url.pathname === "/v1/audio/speech") {
    await handleTts(req, res, callbacks, settings);
    return;
  }

  sendJson(res, 404, openAiError(`Unsupported endpoint: ${req.method} ${url.pathname}`));
}

async function handleStt(
  req: IncomingMessage,
  res: ServerResponse,
  callbacks: ProxyCallbacks,
  settings: MistralVoiceSettingsValues,
  biasTerms: string[],
): Promise<void> {
  if (!checkBearer(req, callbacks.getToken())) {
    sendJson(res, 401, openAiError("Invalid loopback token."));
    return;
  }

  const apiKey = await callbacks.getApiKey();
  if (!apiKey) {
    const msg = "Mistral API key is not configured in Mistral Voice settings.";
    callbacks.onError(msg);
    sendJson(res, 503, openAiError(msg));
    return;
  }

  const boundary = extractBoundary(req.headers["content-type"]);
  if (!boundary) {
    sendJson(res, 400, openAiError("Expected multipart/form-data."));
    return;
  }

  const rawBody = await readBody(req);
  const parsed = parseMultipart(rawBody, boundary);
  const file = parsed.files.find((f) => f.name === "file") ?? parsed.files[0];
  if (!file || file.data.length === 0) {
    sendJson(res, 400, openAiError("Missing audio file in multipart payload."));
    return;
  }

  const language =
    normalizeLanguage(settings.language) ?? normalizeLanguage(parsed.fields.get("language"));

  const payload = buildMistralMultipart({
    audio: file.data,
    filename: file.filename,
    contentType: file.contentType,
    model: settings.model,
    language,
    contextBiasTerms: biasTerms,
  });

  const t0 = Date.now();
  const upstream = await fetchWithTimeoutRetry(
    MISTRAL_TRANSCRIPTIONS_URL,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": payload.contentType,
      },
      body: payload.body,
    },
    "STT",
  );
  const durationMs = Date.now() - t0;
  const textBody = await upstream.text();

  if (!upstream.ok) {
    const msg = `Mistral STT HTTP ${upstream.status}: ${textBody.slice(0, 300)}`;
    callbacks.onError(msg);
    console.error(`[mistral-voice] ${msg}`);
    res.writeHead(upstream.status, { "content-type": "application/json" });
    res.end(textBody || JSON.stringify(openAiError(msg)));
    return;
  }

  let transcriptLen = 0;
  let audioSeconds = estimateWavDurationSeconds(file.data);
  try {
    const parsedJson = JSON.parse(textBody) as {
      text?: string;
      usage?: { prompt_audio_seconds?: number };
    };
    transcriptLen = typeof parsedJson.text === "string" ? parsedJson.text.length : 0;
    if (
      typeof parsedJson.usage?.prompt_audio_seconds === "number" &&
      parsedJson.usage.prompt_audio_seconds > 0
    ) {
      audioSeconds = parsedJson.usage.prompt_audio_seconds;
    }
  } catch {
    // Pass through raw response.
  }

  callbacks.onSttSuccess(durationMs, audioSeconds, settings.model);
  console.log(
    `[mistral-voice] transcribed model=${settings.model} bias=${biasTerms.length} lang=${language ?? "auto"} audio=${audioSeconds.toFixed(1)}s chars=${transcriptLen} ms=${durationMs}`,
  );

  res.writeHead(200, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(textBody),
  });
  res.end(textBody);
}

async function handleTts(
  req: IncomingMessage,
  res: ServerResponse,
  callbacks: ProxyCallbacks,
  settings: MistralVoiceSettingsValues,
): Promise<void> {
  if (!checkBearer(req, callbacks.getToken())) {
    sendJson(res, 401, openAiError("Invalid loopback token."));
    return;
  }

  const apiKey = await callbacks.getApiKey();
  if (!apiKey) {
    const msg = "Mistral API key is not configured in Mistral Voice settings.";
    callbacks.onError(msg);
    sendJson(res, 503, openAiError(msg));
    return;
  }

  const rawBody = await readBody(req);
  let body: { input?: string; response_format?: string; voice?: string };
  try {
    body = JSON.parse(rawBody.toString("utf8")) as typeof body;
  } catch {
    sendJson(res, 400, openAiError("Invalid JSON body."));
    return;
  }

  const input = typeof body.input === "string" ? body.input.trim() : "";
  if (!input) {
    sendJson(res, 400, openAiError("Missing input text for TTS."));
    return;
  }

  const requestedFormat =
    body.response_format === "wav" ||
    body.response_format === "mp3" ||
    body.response_format === "opus" ||
    body.response_format === "flac"
      ? body.response_format
      : "pcm";

  const voiceId = settings.ttsVoiceId.trim() || DEFAULT_TTS_VOICE_ID;
  const t0 = Date.now();
  const upstream = await fetchWithTimeoutRetry(
    MISTRAL_SPEECH_URL,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: settings.ttsModel,
        input,
        voice_id: voiceId,
        response_format: requestedFormat,
      }),
    },
    "TTS",
  );
  const durationMs = Date.now() - t0;

  if (!upstream.ok) {
    const errText = await upstream.text();
    const msg = `Mistral TTS HTTP ${upstream.status}: ${errText.slice(0, 300)}`;
    callbacks.onError(msg);
    console.error(`[mistral-voice] ${msg}`);
    sendJson(res, upstream.status, openAiError(msg));
    return;
  }

  // Mistral returns JSON { audio_data: "<base64>" }; decode to raw audio bytes for Paseo.
  const upstreamContentType = upstream.headers.get("content-type") ?? "";
  let audioBuffer: Buffer;
  if (upstreamContentType.includes("application/json")) {
    const parsed = (await upstream.json()) as { audio_data?: string };
    if (!parsed.audio_data) {
      const msg = "Mistral TTS response missing audio_data.";
      callbacks.onError(msg);
      sendJson(res, 502, openAiError(msg));
      return;
    }
    audioBuffer = Buffer.from(parsed.audio_data, "base64");
  } else {
    audioBuffer = Buffer.from(await upstream.arrayBuffer());
  }

  callbacks.onTtsSuccess(input.length);
  console.log(
    `[mistral-voice] synthesized tts model=${settings.ttsModel} fmt=${requestedFormat} chars=${input.length} bytes=${audioBuffer.length} ms=${durationMs}`,
  );

  // Voxtral TTS outputs 24 kHz 16-bit mono PCM; signal sample rate explicitly for Paseo OpenAITTS.
  const responseContentType =
    requestedFormat === "pcm"
      ? "audio/pcm;rate=24000"
      : requestedFormat === "wav"
        ? "audio/wav"
        : requestedFormat === "mp3"
          ? "audio/mpeg"
          : requestedFormat === "opus"
            ? "audio/opus"
            : "audio/flac";

  res.writeHead(200, {
    "content-type": responseContentType,
    "content-length": audioBuffer.length,
  });
  res.end(audioBuffer);
}

function createSilentWav16k(seconds = 1): Buffer {
  const sampleRate = 16000;
  const numSamples = Math.floor(sampleRate * seconds);
  const pcmLen = numSamples * 2;
  const buf = Buffer.alloc(44 + pcmLen);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + pcmLen, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(pcmLen, 40);
  for (let i = 0; i < numSamples; i++) {
    const sample = Math.round(6000 * Math.sin((2 * Math.PI * 440 * i) / sampleRate));
    buf.writeInt16LE(sample, 44 + i * 2);
  }
  return buf;
}

export async function testMistralConnection(
  apiKey: string,
  settings: MistralVoiceSettingsValues,
): Promise<{
  ok: boolean;
  status: number;
  durationMs: number;
  model: string;
  biasCount: number;
  promptTokens: number | null;
  message: string;
}> {
  const biasTerms = parseContextBias(settings.contextBias).slice(0, MAX_CONTEXT_BIAS_ITEMS);
  const payload = buildMistralMultipart({
    audio: createSilentWav16k(1),
    filename: "test.wav",
    contentType: "audio/wav",
    model: settings.model,
    language: normalizeLanguage(settings.language),
    contextBiasTerms: biasTerms,
  });

  const t0 = Date.now();
  const res = await fetchWithTimeoutRetry(
    MISTRAL_TRANSCRIPTIONS_URL,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": payload.contentType,
      },
      body: payload.body,
    },
    "STT-test",
  );
  const durationMs = Date.now() - t0;
  const raw = await res.text();

  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      durationMs,
      model: settings.model,
      biasCount: biasTerms.length,
      promptTokens: null,
      message: `Mistral HTTP ${res.status}: ${raw.slice(0, 200)}`,
    };
  }

  let promptTokens: number | null = null;
  try {
    const json = JSON.parse(raw) as { usage?: { prompt_tokens?: number } };
    if (typeof json.usage?.prompt_tokens === "number") {
      promptTokens = json.usage.prompt_tokens;
    }
  } catch {
    // Ignore parse error.
  }

  return {
    ok: true,
    status: res.status,
    durationMs,
    model: settings.model,
    biasCount: biasTerms.length,
    promptTokens,
    message: `OK (${durationMs} ms · ${biasTerms.length} terms · ${promptTokens ?? "?"} prompt tokens)`,
  };
}

export async function listMistralTtsVoices(apiKey: string): Promise<MistralVoiceSummary[]> {
  const res = await fetchWithTimeoutRetry(
    MISTRAL_VOICES_URL,
    {
      method: "GET",
      headers: { Authorization: `Bearer ${apiKey}` },
    },
    "TTS-voices",
  );
  if (!res.ok) {
    throw new Error(`Mistral voices HTTP ${res.status}`);
  }
  const data = (await res.json()) as {
    items?: Array<{
      id?: string;
      name?: string;
      languages?: string[] | null;
      gender?: string | null;
      compatible_tts_models?: string[] | null;
    }>;
  };
  return (data.items ?? [])
    .filter(
      (item): item is Required<Pick<typeof item, "id" | "name">> & typeof item =>
        typeof item.id === "string" &&
        typeof item.name === "string" &&
        (!item.compatible_tts_models ||
          item.compatible_tts_models.some((m) => m.includes("voxtral-mini-tts"))),
    )
    .map((item) => ({
      id: item.id,
      name: item.name,
      languages: Array.isArray(item.languages) ? item.languages : [],
      gender: typeof item.gender === "string" ? item.gender : null,
    }));
}

export async function synthesizePreviewWav(
  apiKey: string,
  ttsModel: string,
  voiceId: string,
  locale?: string,
): Promise<{ base64: string; mimeType: string; durationMs: number }> {
  const isFr = locale?.toLowerCase().startsWith("fr") ?? false;
  const sampleText = isFr
    ? "Bonjour, voici un aperçu de la voix Mistral Voxtral dans Paseo."
    : "Hello, this is a preview of Mistral Voxtral voice in Paseo.";

  const t0 = Date.now();
  const res = await fetchWithTimeoutRetry(
    MISTRAL_SPEECH_URL,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: ttsModel,
        input: sampleText,
        voice_id: voiceId,
        response_format: "wav",
      }),
    },
    "TTS-preview",
  );
  const durationMs = Date.now() - t0;
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Mistral TTS preview HTTP ${res.status}: ${errText.slice(0, 200)}`);
  }

  const ctype = res.headers.get("content-type") ?? "";
  let base64: string;
  if (ctype.includes("application/json")) {
    const parsed = (await res.json()) as { audio_data?: string };
    if (!parsed.audio_data) throw new Error("Mistral TTS preview missing audio_data.");
    base64 = parsed.audio_data;
  } else {
    base64 = Buffer.from(await res.arrayBuffer()).toString("base64");
  }

  return { base64, mimeType: "audio/wav", durationMs };
}
