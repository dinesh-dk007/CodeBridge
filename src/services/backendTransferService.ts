import * as vscode from "vscode";
import { MemoryExportPackage } from "../models/exportPackage";
import { validateMemoryExportPackage } from "./exportService";
import { isValidTransferCode, normalizeTransferCode } from "../utils/transferCode";

export interface BackendTransferResponse {
  success: boolean;
  transferCode?: string;
  expiresAt?: string;
  error?: string;
}

export interface BackendTransferPackageResponse {
  success: boolean;
  package?: MemoryExportPackage;
  error?: string;
}

const REQUEST_TIMEOUT_MS = 30_000;
// The hosted backend sleeps when idle and needs up to about a minute to start again.
const QUICK_HEALTH_TIMEOUT_MS = 5_000;
const WAKE_ATTEMPT_TIMEOUT_MS = 60_000;
const WAKE_TOTAL_TIMEOUT_MS = 150_000;
const WAKE_RETRY_DELAY_MS = 3_000;
const AWAKE_GRACE_MS = 5 * 60_000;
// These errors mean nothing is listening at that address, so waiting longer will not help.
const UNREACHABLE_CODES = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"]);

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class BackendTransferService {
  private lastAwakeAt = 0;

  async createTransfer(portablePackage: MemoryExportPackage): Promise<{ transferCode: string; expiresAt: string }> {
    validateMemoryExportPackage(portablePackage);

    const response = await this.request<BackendTransferResponse>("POST", "/api/transfers", portablePackage);
    const transferCode = typeof response.transferCode === "string"
      ? normalizeTransferCode(response.transferCode)
      : "";
    if (response.success !== true
      || !isValidTransferCode(transferCode)
      || typeof response.expiresAt !== "string"
      || Number.isNaN(Date.parse(response.expiresAt))) {
      throw new Error(response.error ?? "The backend did not return a valid transfer code.");
    }

    return {
      transferCode,
      expiresAt: response.expiresAt,
    };
  }

  async getTransfer(code: string): Promise<MemoryExportPackage> {
    const response = await this.request<BackendTransferPackageResponse>("GET", `/api/transfers/${encodeURIComponent(code)}`);
    if (!response.success || !response.package) {
      throw new Error(response.error ?? "The backend did not return a valid package.");
    }

    return response.package;
  }

  async consumeTransfer(code: string): Promise<void> {
    const response = await this.request<{ success: boolean; error?: string }>("DELETE", `/api/transfers/${encodeURIComponent(code)}`);
    if (!response.success) {
      throw new Error(response.error ?? "The transfer could not be consumed.");
    }
  }

  // Makes sure the backend is up before a real request. A sleeping server is given time to start,
  // with a notification, instead of the request failing on a short timeout.
  private async ensureAwake(baseUrl: string): Promise<void> {
    if (Date.now() - this.lastAwakeAt < AWAKE_GRACE_MS) {
      return;
    }

    const first = await this.checkHealth(baseUrl, QUICK_HEALTH_TIMEOUT_MS);
    if (first.ok) {
      this.lastAwakeAt = Date.now();
      return;
    }
    if (first.unreachable) {
      throw new Error(`Could not connect to the ContextBridge backend at ${baseUrl}. Ensure the server is running. (${first.problem})`);
    }

    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: "ContextBridge AI: Waking up the cloud server. This can take up to a minute...",
        cancellable: false,
      },
      async () => {
        const deadline = Date.now() + WAKE_TOTAL_TIMEOUT_MS;
        let problem = first.problem;
        while (Date.now() < deadline) {
          const remaining = deadline - Date.now();
          const result = await this.checkHealth(baseUrl, Math.min(WAKE_ATTEMPT_TIMEOUT_MS, remaining));
          if (result.ok) {
            this.lastAwakeAt = Date.now();
            return;
          }
          if (result.unreachable) {
            throw new Error(`Could not connect to the ContextBridge backend at ${baseUrl}. Ensure the server is running. (${result.problem})`);
          }
          problem = result.problem;
          await delay(Math.min(WAKE_RETRY_DELAY_MS, Math.max(0, deadline - Date.now())));
        }
        throw new Error(`The ContextBridge backend at ${baseUrl} did not start within ${Math.round(WAKE_TOTAL_TIMEOUT_MS / 1000)} seconds. Please try again shortly. (${problem})`);
      },
    );
  }

  private async checkHealth(
    baseUrl: string,
    timeoutMs: number,
  ): Promise<{ ok: boolean; unreachable: boolean; problem: string }> {
    try {
      const response = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(timeoutMs) });
      // 503 means the server is up but its database is still connecting.
      return { ok: response.ok, unreachable: false, problem: `health check returned status ${response.status}` };
    } catch (error) {
      const code = (error as { cause?: { code?: unknown } })?.cause?.code;
      return {
        ok: false,
        unreachable: typeof code === "string" && UNREACHABLE_CODES.has(code),
        problem: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private async request<T>(method: "GET" | "POST" | "DELETE", path: string, body?: unknown): Promise<T> {
    const baseUrl = this.resolveBaseUrl();
    const url = `${baseUrl}${path}`;
    await this.ensureAwake(baseUrl);

    const headers = new Headers({
      "Content-Type": "application/json",
    });

    const requestInit: RequestInit = {
      method,
      headers,
    };

    if (body !== undefined && method !== "GET") {
      requestInit.body = JSON.stringify(body);
    }

    let result: Response;
    try {
      result = await fetch(url, {
        ...requestInit,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      this.lastAwakeAt = Date.now();
    } catch (error) {
      this.lastAwakeAt = 0;
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`Could not connect to the ContextBridge backend at ${baseUrl}. Ensure the server is running. (${detail})`);
    }

    if (!result.ok) {
      const payload = await this.readJsonSafely(result);
      const error = typeof payload?.error === "string"
        ? payload.error
        : `Request failed with status ${result.status}`;
      throw new Error(error);
    }

    try {
      return await result.json() as T;
    } catch {
      throw new Error("The ContextBridge backend returned an invalid response.");
    }
  }

  private readJsonSafely(result: Response): Promise<Record<string, unknown> | null> {
    return result.text().then((text) => {
      if (!text) {
        return null;
      }

      try {
        return JSON.parse(text) as Record<string, unknown>;
      } catch {
        return null;
      }
    });
  }

  private resolveBaseUrl(): string {
    const configuredValue = vscode.workspace.getConfiguration("contextBridge").get<string>("backendUrl", "https://codebridge-0cf6.onrender.com");
    const trimmed = configuredValue.trim();
    if (!trimmed) {
      throw new Error("The ContextBridge backend URL is not configured.");
    }

    try {
      const parsed = new URL(trimmed);
      if ((parsed.protocol !== "http:" && parsed.protocol !== "https:")
        || parsed.username
        || parsed.password
        || parsed.search
        || parsed.hash) {
        throw new Error("The ContextBridge backend URL must be a valid HTTP or HTTPS base URL.");
      }
      return parsed.toString().replace(/\/$/, "");
    } catch {
      throw new Error(`The ContextBridge backend URL is invalid: ${trimmed}`);
    }
  }
}
