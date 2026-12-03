import * as vscode from "vscode";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { MemoryExportPackage } from "../models/exportPackage";
import { TransferEntry } from "../models/transferEntry";
import { validateMemoryExportPackage } from "./exportService";
import { generateTransferCode, isValidTransferCode, normalizeTransferCode } from "../utils/transferCode";

// Older versions kept codes in the editor's own storage. VS Code, Cursor and other editors each
// have a separate copy of it, so a code made in one editor could not be found in another.
export const TRANSFER_REGISTRY_KEY = "contextbridge.transfer.registry.v1";
export const DEFAULT_TRANSFER_TTL_MINUTES = 30;
export const DEFAULT_TRANSFER_TTL_MS = DEFAULT_TRANSFER_TTL_MINUTES * 60 * 1000;

export type TransferLookupResult =
  | { status: "valid"; entry: TransferEntry }
  | { status: "expired" }
  | { status: "not_found" };

// Codes are stored as files in the user's home folder, which every editor on this computer can read.
export function defaultTransferDirectory(): string {
  return path.join(os.homedir(), ".contextbridge", "transfers");
}

export function createTransferService(context: vscode.ExtensionContext): TransferService {
  return new TransferService(defaultTransferDirectory(), context.globalState);
}

export class TransferService {
  constructor(
    private readonly directory: string,
    private readonly legacyStorage?: vscode.Memento,
  ) {}

  async generateTransferEntry(portablePackage: MemoryExportPackage): Promise<TransferEntry> {
    validateMemoryExportPackage(portablePackage);
    await this.removeExpiredEntries();

    const projectName = portablePackage.project.name.trim() || "contextbridge-project";
    let candidate = generateTransferCode();
    while (await this.entryFileExists(candidate)) {
      candidate = generateTransferCode();
    }

    const createdAt = new Date().toISOString();
    const entry: TransferEntry = {
      transferCode: candidate,
      portablePackage,
      createdAt,
      expiresAt: new Date(Date.parse(createdAt) + DEFAULT_TRANSFER_TTL_MS).toISOString(),
      projectName,
    };

    await this.writeEntry(entry);
    return entry;
  }

  async resolveCode(code: string): Promise<TransferLookupResult> {
    const normalized = normalizeTransferCode(code);
    if (!isValidTransferCode(normalized)) {
      return { status: "not_found" };
    }

    const entry = await this.readEntry(normalized) ?? this.readLegacyEntry(normalized);
    if (!entry) {
      return { status: "not_found" };
    }

    if (isExpired(entry)) {
      await this.removeEntry(normalized);
      return { status: "expired" };
    }

    return { status: "valid", entry };
  }

  async removeEntry(code: string): Promise<void> {
    const normalized = normalizeTransferCode(code);
    if (isValidTransferCode(normalized)) {
      await fs.rm(this.entryPath(normalized), { force: true });
    }

    if (this.legacyStorage) {
      const legacy = this.legacyStorage.get<TransferEntry[]>(TRANSFER_REGISTRY_KEY, []);
      const remaining = legacy.filter((entry) => entry.transferCode !== normalized && !isExpired(entry));
      if (remaining.length !== legacy.length) {
        await this.legacyStorage.update(TRANSFER_REGISTRY_KEY, remaining);
      }
    }
  }

  private entryPath(code: string): string {
    return path.join(this.directory, `${code}.json`);
  }

  private async entryFileExists(code: string): Promise<boolean> {
    try {
      await fs.access(this.entryPath(code));
      return true;
    } catch {
      return false;
    }
  }

  private async readEntry(code: string): Promise<TransferEntry | undefined> {
    let contents: string;
    try {
      contents = await fs.readFile(this.entryPath(code), "utf8");
    } catch {
      return undefined;
    }

    try {
      const parsed = JSON.parse(contents) as unknown;
      return isTransferEntry(parsed) && parsed.transferCode === code ? parsed : undefined;
    } catch {
      return undefined;
    }
  }

  private readLegacyEntry(code: string): TransferEntry | undefined {
    return this.legacyStorage
      ?.get<TransferEntry[]>(TRANSFER_REGISTRY_KEY, [])
      .find((entry) => entry.transferCode === code);
  }

  private async writeEntry(entry: TransferEntry): Promise<void> {
    await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
    const target = this.entryPath(entry.transferCode);
    const temporary = `${target}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(temporary, `${JSON.stringify(entry, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
      await fs.rename(temporary, target);
    } catch (error) {
      await fs.rm(temporary, { force: true });
      throw error;
    }
  }

  private async removeExpiredEntries(): Promise<void> {
    let names: string[];
    try {
      names = await fs.readdir(this.directory);
    } catch {
      return;
    }

    for (const name of names) {
      const code = name.endsWith(".json") ? name.slice(0, -".json".length) : "";
      if (!isValidTransferCode(code)) {
        continue;
      }

      const entry = await this.readEntry(code);
      if (!entry || isExpired(entry)) {
        await fs.rm(this.entryPath(code), { force: true });
      }
    }
  }
}

function isExpired(entry: TransferEntry): boolean {
  const expiresAt = Date.parse(entry.expiresAt);
  return Number.isNaN(expiresAt) || expiresAt <= Date.now();
}

function isTransferEntry(value: unknown): value is TransferEntry {
  if (typeof value !== "object" || value === null) {
    return false;
  }

  const record = value as Record<string, unknown>;
  return typeof record.transferCode === "string"
    && typeof record.createdAt === "string"
    && typeof record.expiresAt === "string"
    && typeof record.projectName === "string"
    && typeof record.portablePackage === "object"
    && record.portablePackage !== null;
}
