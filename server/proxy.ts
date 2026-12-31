import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
  MAX_CONTEXT_BIAS_ITEMS,
  parseContextBias,
  type MistralVoiceSettingsValues,
} from "../shared/contracts";
import { extractBoundary, parseMultipart } from "./multipart";

const MISTRAL_TRANSCRIPTIONS_URL = "https://api.mistral.ai/v1/audio/transcriptions";
const MAX_BODY_BYTES = 25 * 1024 * 1024;
const PREFERRED_PORT = 18765;

export interface ProxyCallbacks {
  getToken: () => string;
  getApiKey: () => Promise<string | null>;
  getSettings: () => MistralVoiceSettingsValues;
  onSuccess: (durationMs: number) => void;
  onError: (message: string) => void;
}

export interface StartedProxy {
  server: Server;
  port: number;
  baseUrl: string;
  stop: () => Promise<void>;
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
      biasCount: biasTerms.length,
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/v1/audio/transcriptions") {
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
    const upstream = await fetch(MISTRAL_TRANSCRIPTIONS_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": payload.contentType,
      },
      body: payload.body,
    });
    const durationMs = Date.now() - t0;
    const textBody = await upstream.text();

    if (!upstream.ok) {
      const msg = `Mistral API HTTP ${upstream.status}: ${textBody.slice(0, 300)}`;
      callbacks.onError(msg);
      console.error(`[mistral-voice] ${msg}`);
      res.writeHead(upstream.status, { "content-type": "application/json" });
      res.end(textBody || JSON.stringify(openAiError(msg)));
      return;
    }

    callbacks.onSuccess(durationMs);
    let transcriptLen = 0;
    try {
      const parsedJson = JSON.parse(textBody) as { text?: string };
      transcriptLen = typeof parsedJson.text === "string" ? parsedJson.text.length : 0;
    } catch {
      // Pass through raw response.
    }
    console.log(
      `[mistral-voice] transcribed model=${settings.model} bias=${biasTerms.length} lang=${language ?? "auto"} chars=${transcriptLen} ms=${durationMs}`,
    );

    res.writeHead(200, {
      "content-type": "application/json",
      "content-length": Buffer.byteLength(textBody),
    });
    res.end(textBody);
    return;
  }

  sendJson(res, 404, openAiError(`Unsupported endpoint: ${req.method} ${url.pathname}`));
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
  const res = await fetch(MISTRAL_TRANSCRIPTIONS_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": payload.contentType,
    },
    body: payload.body,
  });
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
    message: `OK (${durationMs} ms, ${biasTerms.length} termes, ${promptTokens ?? "?"} prompt tokens)`,
  };
}
