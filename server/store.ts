import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const MISTRAL_KEY_FILE = "mistral.key";
const SHIM_TOKEN_FILE = "shim.token";
const PREVIOUS_FILE = "previous-dictation-stt.json";

export class SecretStore {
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

  async readPreviousDictation(): Promise<Record<string, unknown> | null> {
    try {
      const raw = await fs.readFile(path.join(this.dataDir, PREVIOUS_FILE), "utf8");
      const parsed: unknown = JSON.parse(raw);
      return typeof parsed === "object" && parsed !== null
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }

  async writePreviousDictation(value: Record<string, unknown> | null): Promise<void> {
    await this.ensureDir();
    await fs.writeFile(path.join(this.dataDir, PREVIOUS_FILE), JSON.stringify(value), {
      mode: 0o600,
    });
  }

  clearPreviousDictation(): Promise<void> {
    return this.removeFile(PREVIOUS_FILE);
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
