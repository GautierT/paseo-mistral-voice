import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getUsdPerMinute, type MistralModelId, type UsageStats } from "../shared/contracts";

const MISTRAL_KEY_FILE = "mistral.key";
const KEY_BOOTSTRAP_DONE_FILE = "key-bootstrap.done";
const SHIM_TOKEN_FILE = "shim.token";
const LEGACY_PREVIOUS_FILE = "previous-dictation-stt.json";
const PREVIOUS_SPEECH_FILE = "previous-speech-config.json";
const USAGE_FILE = "usage.json";

export interface PreviousSpeechSnapshots {
  dictationStt?: Record<string, unknown> | null;
  voiceModeStt?: Record<string, unknown> | null;
  voiceModeTts?: Record<string, unknown> | null;
}

export interface RawDaemonSpeechSites {
  dictationStt: Record<string, unknown> | null;
  voiceModeStt: Record<string, unknown> | null;
  voiceModeTts: Record<string, unknown> | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function currentMonthKey(): string {
  const now = new Date();
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, "0");
  return `${y}-${m}`;
}

export function emptyUsageStats(month = currentMonthKey()): UsageStats {
  return {
    month,
    monthAudioSeconds: 0,
    monthRequests: 0,
    monthEstimatedUsd: 0,
    monthTtsChars: 0,
    monthTtsRequests: 0,
    totalAudioSeconds: 0,
    totalRequests: 0,
    totalEstimatedUsd: 0,
  };
}

function rollMonthIfNeeded(stats: UsageStats): UsageStats {
  const month = currentMonthKey();
  if (stats.month === month) return stats;
  return {
    ...stats,
    month,
    monthAudioSeconds: 0,
    monthRequests: 0,
    monthEstimatedUsd: 0,
    monthTtsChars: 0,
    monthTtsRequests: 0,
  };
}

export function resolvePaseoHome(override?: string): string {
  return override?.trim() || process.env.PASEO_HOME?.trim() || path.join(os.homedir(), ".paseo");
}

export async function readRawDaemonSpeechSites(
  paseoHomeOverride?: string,
): Promise<RawDaemonSpeechSites | null> {
  const cfgPath = path.join(resolvePaseoHome(paseoHomeOverride), "config.json");
  try {
    const raw = await fs.readFile(cfgPath, "utf8");
    const root = asRecord(JSON.parse(raw));
    const features = asRecord(root?.features);
    const dictation = asRecord(features?.dictation);
    const voiceMode = asRecord(features?.voiceMode);
    return {
      dictationStt: asRecord(dictation?.stt),
      voiceModeStt: asRecord(voiceMode?.stt),
      voiceModeTts: asRecord(voiceMode?.tts),
    };
  } catch {
    return null;
  }
}

export class SecretStore {
  private usageWriteChain: Promise<unknown> = Promise.resolve();
  private readonly dataDir: string;
  private readonly paseoHomeOverride?: string;

  constructor(dataDir: string, paseoHomeOverride?: string) {
    this.dataDir = dataDir;
    this.paseoHomeOverride = paseoHomeOverride;
  }

  private async ensureDir(): Promise<void> {
    await fs.mkdir(this.dataDir, { recursive: true, mode: 0o700 });
  }

  private async writeFileAtomic(fileName: string, content: string): Promise<void> {
    await this.ensureDir();
    const target = path.join(this.dataDir, fileName);
    const tmp = `${target}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    await fs.writeFile(tmp, content, { mode: 0o600 });
    await fs.rename(tmp, target);
  }

  private async readText(fileName: string): Promise<string | null> {
    try {
      const value = (await fs.readFile(path.join(this.dataDir, fileName), "utf8")).trim();
      return value.length > 0 ? value : null;
    } catch {
      return null;
    }
  }

  private async fileExists(fileName: string): Promise<boolean> {
    try {
      await fs.access(path.join(this.dataDir, fileName));
      return true;
    } catch {
      return false;
    }
  }

  private async writeSecret(fileName: string, value: string): Promise<void> {
    const trimmed = value.trim();
    if (!trimmed) throw new Error(`${fileName} cannot be empty.`);
    await this.writeFileAtomic(fileName, `${trimmed}\n`);
  }

  private async removeFile(fileName: string): Promise<void> {
    try {
      await fs.unlink(path.join(this.dataDir, fileName));
    } catch {
      // Already absent.
    }
  }

  readMistralKey(): Promise<string | null> {
    return this.readText(MISTRAL_KEY_FILE);
  }

  async writeMistralKey(key: string): Promise<void> {
    await this.writeSecret(MISTRAL_KEY_FILE, key);
    await this.writeFileAtomic(KEY_BOOTSTRAP_DONE_FILE, "1\n");
  }

  async clearMistralKey(): Promise<void> {
    await this.writeFileAtomic(KEY_BOOTSTRAP_DONE_FILE, "cleared\n");
    await this.removeFile(MISTRAL_KEY_FILE);
  }

  async getOrCreateShimToken(): Promise<string> {
    const existing = await this.readText(SHIM_TOKEN_FILE);
    if (existing) return existing;
    const token = `mv_${randomBytes(24).toString("hex")}`;
    await this.writeSecret(SHIM_TOKEN_FILE, token);
    return token;
  }

  clearShimToken(): Promise<void> {
    return this.removeFile(SHIM_TOKEN_FILE);
  }

  async readPreviousSpeech(): Promise<PreviousSpeechSnapshots> {
    try {
      const raw = await fs.readFile(path.join(this.dataDir, PREVIOUS_SPEECH_FILE), "utf8");
      const parsed = asRecord(JSON.parse(raw));
      if (parsed) return parsed as PreviousSpeechSnapshots;
    } catch {
      // Fall back to legacy single-site snapshot if present.
    }
    try {
      const raw = await fs.readFile(path.join(this.dataDir, LEGACY_PREVIOUS_FILE), "utf8");
      const parsed = asRecord(JSON.parse(raw));
      if (parsed) return { dictationStt: parsed };
    } catch {
      // No snapshot saved yet.
    }
    return {};
  }

  async writePreviousSpeech(snapshots: PreviousSpeechSnapshots): Promise<void> {
    await this.writeFileAtomic(PREVIOUS_SPEECH_FILE, JSON.stringify(snapshots));
    await this.removeFile(LEGACY_PREVIOUS_FILE);
  }

  async readUsage(): Promise<UsageStats> {
    try {
      const raw = await fs.readFile(path.join(this.dataDir, USAGE_FILE), "utf8");
      const parsed = JSON.parse(raw) as Partial<UsageStats>;
      const base = emptyUsageStats(typeof parsed.month === "string" ? parsed.month : undefined);
      return rollMonthIfNeeded({
        ...base,
        monthAudioSeconds: Number(parsed.monthAudioSeconds) || 0,
        monthRequests: Number(parsed.monthRequests) || 0,
        monthEstimatedUsd: Number(parsed.monthEstimatedUsd) || 0,
        monthTtsChars: Number(parsed.monthTtsChars) || 0,
        monthTtsRequests: Number(parsed.monthTtsRequests) || 0,
        totalAudioSeconds: Number(parsed.totalAudioSeconds) || 0,
        totalRequests: Number(parsed.totalRequests) || 0,
        totalEstimatedUsd: Number(parsed.totalEstimatedUsd) || 0,
      });
    } catch {
      return emptyUsageStats();
    }
  }

  private enqueueUsage<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.usageWriteChain.then(fn, fn);
    this.usageWriteChain = next.catch(() => {});
    return next;
  }

  recordSttUsage(audioSeconds: number, model: MistralModelId): Promise<UsageStats> {
    const safeSeconds = Math.max(0, Number.isFinite(audioSeconds) ? audioSeconds : 0);
    const usd = (safeSeconds / 60) * getUsdPerMinute(model);
    return this.enqueueUsage(async () => {
      const current = await this.readUsage();
      const next: UsageStats = {
        ...current,
        monthAudioSeconds: current.monthAudioSeconds + safeSeconds,
        monthRequests: current.monthRequests + 1,
        monthEstimatedUsd: current.monthEstimatedUsd + usd,
        totalAudioSeconds: current.totalAudioSeconds + safeSeconds,
        totalRequests: current.totalRequests + 1,
        totalEstimatedUsd: current.totalEstimatedUsd + usd,
      };
      await this.writeFileAtomic(USAGE_FILE, JSON.stringify(next));
      return next;
    });
  }

  recordTtsUsage(chars: number): Promise<UsageStats> {
    const safeChars = Math.max(0, Math.floor(chars));
    return this.enqueueUsage(async () => {
      const current = await this.readUsage();
      const next: UsageStats = {
        ...current,
        monthTtsChars: current.monthTtsChars + safeChars,
        monthTtsRequests: current.monthTtsRequests + 1,
      };
      await this.writeFileAtomic(USAGE_FILE, JSON.stringify(next));
      return next;
    });
  }

  resetUsage(): Promise<UsageStats> {
    return this.enqueueUsage(async () => {
      const fresh = emptyUsageStats();
      await this.writeFileAtomic(USAGE_FILE, JSON.stringify(fresh));
      return fresh;
    });
  }

  /**
   * Imports an existing api.mistral.ai dictation key from Paseo's config.json
   * at most once. Never re-imports after a user has saved or explicitly cleared a key.
   */
  async bootstrapKeyFromDaemonConfig(): Promise<boolean> {
    if ((await this.readMistralKey()) !== null) return false;
    if (await this.fileExists(KEY_BOOTSTRAP_DONE_FILE)) return false;

    const sites = await readRawDaemonSpeechSites(this.paseoHomeOverride);
    const stt = sites?.dictationStt;
    if (
      stt?.provider === "openai" &&
      typeof stt.baseUrl === "string" &&
      stt.baseUrl.includes("api.mistral.ai") &&
      typeof stt.apiKey === "string" &&
      stt.apiKey.trim().length > 0
    ) {
      await this.writeMistralKey(stt.apiKey);
      return true;
    }

    await this.writeFileAtomic(KEY_BOOTSTRAP_DONE_FILE, "none\n");
    return false;
  }
}
