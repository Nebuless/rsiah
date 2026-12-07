import path from "node:path";
import type {
  AuthOperationOptions,
  Credential,
  CredentialInfo,
  CredentialStore,
  OAuthCredential,
} from "@harsi/core";
import {
  readJsonFileOrDefault,
  withFileLock,
  writeFileAtomic,
} from "./atomic-fs.js";

export type CredentialStoreRecord = Record<string, Credential>;

export interface RefreshWithLockOptions extends AuthOperationOptions {
  /** Milliseconds before expiry to still treat an existing OAuth token as fresh. */
  readonly expiryLeewayMs?: number;
  readonly now?: () => number;
}

export interface RefreshWithLockResult {
  readonly credential: OAuthCredential;
  readonly refreshed: boolean;
}

export const BUILTIN_PROVIDER_ENV_VARS = {
  anthropic: ["ANTHROPIC_API_KEY", "ANTHROPIC_OAUTH_TOKEN"],
  openai: ["OPENAI_API_KEY"],
  "openai-codex": ["OPENAI_CODEX_API_KEY", "OPENAI_API_KEY"],
  "github-copilot": ["COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"],
  openrouter: ["OPENROUTER_API_KEY"],
  google: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
  "amazon-bedrock": [
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_BEARER_TOKEN_BEDROCK",
    "AWS_PROFILE",
  ],
} as const;

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new Error("Credential operation aborted");
  }
}

function isCredentialMap(value: unknown): value is CredentialStoreRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * File-backed `@earendil-works/pi-ai` `CredentialStore` stored at
 * `<piHome>/credentials/auth.json` with `0600` permissions, atomic write+fsync+rename,
 * and cross-process + in-process mutex locking via `proper-lockfile`.
 */
export class FileCredentialStore implements CredentialStore {
  readonly filePath: string;

  constructor(piHome: string) {
    this.filePath = path.join(path.resolve(piHome), "credentials", "auth.json");
  }

  private async readAllUnsafe(): Promise<CredentialStoreRecord> {
    const parsed = await readJsonFileOrDefault<unknown>(this.filePath, {});
    if (!isCredentialMap(parsed)) {
      throw new Error(
        `Corrupted credential store at ${this.filePath}: expected JSON object`,
      );
    }
    return { ...parsed };
  }

  async read(
    providerId: string,
    options?: AuthOperationOptions,
  ): Promise<Credential | undefined> {
    throwIfAborted(options?.signal);
    return withFileLock(
      this.filePath,
      async () => {
        throwIfAborted(options?.signal);
        const all = await this.readAllUnsafe();
        return all[providerId];
      },
      { initialContent: "{}\n", mode: 0o600 },
    );
  }

  async list(
    options?: AuthOperationOptions,
  ): Promise<readonly CredentialInfo[]> {
    throwIfAborted(options?.signal);
    return withFileLock(
      this.filePath,
      async () => {
        throwIfAborted(options?.signal);
        const all = await this.readAllUnsafe();
        return Object.entries(all).map(([providerId, cred]) => ({
          providerId,
          type: cred.type,
        }));
      },
      { initialContent: "{}\n", mode: 0o600 },
    );
  }

  async modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
    options?: AuthOperationOptions,
  ): Promise<Credential | undefined> {
    throwIfAborted(options?.signal);
    return withFileLock(
      this.filePath,
      async () => {
        throwIfAborted(options?.signal);
        const all = await this.readAllUnsafe();
        const current = all[providerId];
        const next = await fn(current);
        throwIfAborted(options?.signal);
        if (next === undefined) {
          return current;
        }
        const updated: CredentialStoreRecord = {
          ...all,
          [providerId]: next,
        };
        await writeFileAtomic(
          this.filePath,
          `${JSON.stringify(updated, null, 2)}\n`,
          0o600,
        );
        return next;
      },
      { initialContent: "{}\n", mode: 0o600 },
    );
  }

  async delete(
    providerId: string,
    options?: AuthOperationOptions,
  ): Promise<void> {
    throwIfAborted(options?.signal);
    await withFileLock(
      this.filePath,
      async () => {
        throwIfAborted(options?.signal);
        const all = await this.readAllUnsafe();
        if (!Object.prototype.hasOwnProperty.call(all, providerId)) {
          return;
        }
        const updated: CredentialStoreRecord = {};
        for (const [key, val] of Object.entries(all)) {
          if (key !== providerId) {
            updated[key] = val;
          }
        }
        await writeFileAtomic(
          this.filePath,
          `${JSON.stringify(updated, null, 2)}\n`,
          0o600,
        );
      },
      { initialContent: "{}\n", mode: 0o600 },
    );
  }

  /**
   * Double-checked locked OAuth token refresh:
   * acquires the file lock, re-reads the current credential, and invokes `refreshFn`
   * ONLY if the stored credential is missing or expired (within `expiryLeewayMs`).
   */
  async refreshWithLock(
    providerId: string,
    refreshFn: (current: OAuthCredential | undefined) => Promise<OAuthCredential>,
    options?: RefreshWithLockOptions,
  ): Promise<RefreshWithLockResult> {
    const leewayMs = options?.expiryLeewayMs ?? 30_000;
    const nowFn = options?.now ?? Date.now;
    let refreshed = false;

    const result = await this.modify(
      providerId,
      async (current) => {
        const oauthCurrent =
          current && current.type === "oauth" ? current : undefined;
        if (oauthCurrent && oauthCurrent.expires > nowFn() + leewayMs) {
          refreshed = false;
          return undefined;
        }
        const nextCred = await refreshFn(oauthCurrent);
        refreshed = true;
        return nextCred;
      },
      options,
    );

    if (!result || result.type !== "oauth") {
      throw new Error(
        `Expected OAuthCredential after refresh for '${providerId}'`,
      );
    }

    return {
      credential: result,
      refreshed,
    };
  }
}
