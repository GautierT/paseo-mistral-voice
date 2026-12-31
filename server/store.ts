import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getUsdPerMinute, type MistralModelId, type UsageStats } from "../shared/contracts";

const MISTRAL_KEY_FILE = "mistral.key";
const SHIM_TOKEN_FILE = "shim.token";
const LEGACY_PREVIOUS_FILE = "previous-dictation-stt.json";
const PREVIOUS_SPEECH_FILE = "previous-speech-config.json";
const USAGE_FILE = "usage.json";

export interface PreviousSpeechSnapshots {
  dictationStt?: Record<string, unknown> | null;
  voiceModeStt?: Record<string, unknown> | null;
  voiceModeTts?: Record<string, unknown> | null;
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

export class SecretStore {
  private usageWriteChain: Promise<void> = Promise.resolve();

  constructor(private readonly dataDir: string) {}

  private async ensureDir(): Promise<void> {
    await fs.mkdir(this.dataDir, { recursive: true, mode: 0o700 });
  }

  private async readText(fileName: string): Promise<string | null> {
    try {
      const value = (await fs.readFile(path.join(this.dataDir, fileName), "utf8")).trim();
      return value.length > 0 ? value : null;
    } catch {
      return null;
    }
  }

  private async writeSecret(fileName: string, value: string): Promise<void> {
    await this.ensureDir();
    const trimmed = value.trim();
    if (!trimmed) throw new Error(`${fileName} cannot be empty.`);
    await fs.writeFile(path.join(this.dataDir, fileName), `${trimmed}\n`, { mode: 0o600 });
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

  writeMistralKey(key: string): Promise<void> {
    return this.writeSecret(MISTRAL_KEY_FILE, key);
  }

  clearMistralKey(): Promise<void> {
    return this.removeFile(MISTRAL_KEY_FILE);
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
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed === "object" && parsed !== null) {
        return parsed as PreviousSpeechSnapshots;
      }
    } catch {
      // Fall back to legacy single-site snapshot if present.
    }
    try {
      const raw = await fs.readFile(path.join(this.dataDir, LEGACY_PREVIOUS_FILE), "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed === "object" && parsed !== null) {
        return { dictationStt: parsed as Record<string, unknown> };
      }
    } catch {
      // No snapshot saved yet.
    }
    return {};
  }

  async writePreviousSpeech(snapshots: PreviousSpeechSnapshots): Promise<void> {
    await this.ensureDir();
    await fs.writeFile(path.join(this.dataDir, PREVIOUS_SPEECH_FILE), JSON.stringify(snapshots), {
      mode: 0o600,
    });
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

  private async saveUsage(stats: UsageStats): Promise<void> {
    await this.ensureDir();
    await fs.writeFile(path.join(this.dataDir, USAGE_FILE), JSON.stringify(stats), {
      mode: 0o600,
    });
  }

  recordSttUsage(audioSeconds: number, model: MistralModelId): Promise<void> {
    const safeSeconds = Math.max(0, Number.isFinite(audioSeconds) ? audioSeconds : 0);
    const usd = (safeSeconds / 60) * getUsdPerMinute(model);
    const task = this.usageWriteChain.then(async () => {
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
      await this.saveUsage(next);
    });
    this.usageWriteChain = task.catch(() => {});
    return task;
  }

  recordTtsUsage(chars: number): Promise<void> {
    const safeChars = Math.max(0, Math.floor(chars));
    const task = this.usageWriteChain.then(async () => {
      const current = await this.readUsage();
      const next: UsageStats = {
        ...current,
        monthTtsChars: current.monthTtsChars + safeChars,
        monthTtsRequests: current.monthTtsRequests + 1,
      };
      await this.saveUsage(next);
    });
    this.usageWriteChain = task.catch(() => {});
    return task;
  }

  async resetUsage(): Promise<UsageStats> {
    const fresh = emptyUsageStats();
    await this.saveUsage(fresh);
    return fresh;
  }

  /**
   * If no Mistral key is stored yet and Paseo's config.json already holds an
   * api.mistral.ai key for dictation, import it into our 0600 store once.
   */
  async bootstrapKeyFromDaemonConfig(): Promise<boolean> {
    const existing = await this.readMistralKey();
    if (existing) return false;
    const home = process.env.PASEO_HOME?.trim() || path.join(os.homedir(), ".paseo");
    const cfgPath = path.join(home, "config.json");
    try {
      const raw = await fs.readFile(cfgPath, "utf8");
      const cfg = JSON.parse(raw) as {
        features?: {
          dictation?: {
            stt?: { provider?: string; baseUrl?: string; apiKey?: string };
          };
        };
      };
      const stt = cfg.features?.dictation?.stt;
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
    } catch {
      // Ignore missing or unreadable config.
    }
    return false;
  }
}
