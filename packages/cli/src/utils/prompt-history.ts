import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

export function promptHistoryPath(piHome: string, workspace: string, sessionDbPath?: string): string {
  if (sessionDbPath) return `${sessionDbPath}.history.json`;
  const hash = createHash("sha256").update(path.resolve(workspace)).digest("hex").slice(0, 16);
  return path.join(piHome, "sessions", `${hash}.history.json`);
}

export function loadPromptHistory(file: string): string[] {
  try {
    const data: unknown = JSON.parse(readFileSync(file, "utf8"));
    return Array.isArray(data) && data.every((item) => typeof item === "string") ? data.slice(-200) : [];
  } catch {
    return [];
  }
}

export function savePromptHistory(file: string, entries: readonly string[]): void {
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(temp, JSON.stringify(entries.slice(-200)), { mode: 0o600 });
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}
