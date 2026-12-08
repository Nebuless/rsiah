import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import path from "node:path";
import type { HostConversationUpdate } from "@harsi/core";
import { summarizeThinking } from "../components/transcript.js";

type Entries = HostConversationUpdate["entries"];
type Runner = (command: string, args: readonly string[], text: string) => boolean;

export function extractLatestAssistantText(entries: Entries): string | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    const message = entries[i]?.message;
    if (message?.role !== "assistant") continue;
    const text = message.content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
    if (text.trim()) return text;
  }
  return undefined;
}

export function copyToClipboard(text: string, terminal: { write(data: string): void }, options: { runner?: Runner; platform?: NodeJS.Platform } = {}): void {
  terminal.write(`\x1b]52;c;${Buffer.from(text).toString("base64")}\x07`);
  const runner = options.runner ?? ((command, args, input) => {
    const result = spawnSync(command, [...args], { input, stdio: ["pipe", "ignore", "ignore"], timeout: 2000 });
    return !result.error && result.status === 0;
  });
  const commands: [string, string[]][] = options.platform === "darwin" || (!options.platform && process.platform === "darwin")
    ? [["pbcopy", []]]
    : [["wl-copy", []], ["xclip", ["-selection", "clipboard"]], ["xsel", ["--clipboard", "--input"]]];
  for (const [command, args] of commands) {
    try { if (runner(command, args, text)) break; } catch { /* Native clipboard is optional. */ }
  }
}

export function formatTranscriptMarkdown(entries: Entries, meta: { workspace: string; model: string; role: string; timestamp?: Date }): string {
  const lines = ["# Harsi Session", "", `- Workspace: ${meta.workspace}`, `- Model: ${meta.model}`, `- Role: ${meta.role}`, `- Timestamp: ${(meta.timestamp ?? new Date()).toISOString()}`, ""];
  for (const { message } of entries) {
    if (!message) continue;
    if (message.role === "user") {
      const text = typeof message.content === "string" ? message.content : message.content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
      if (text) lines.push("## User", "", text, "");
    } else if (message.role === "assistant") {
      for (const part of message.content) {
        if (part.type === "text" && part.text) lines.push("## Assistant", "", part.text, "");
        else if (part.type === "thinking" && !part.redacted && part.thinking) lines.push(`> Thinking: ${summarizeThinking(part.thinking)}`, "");
        else if (part.type === "toolCall" && part.name === "repl_exec") {
          const args = part.arguments as Record<string, unknown>;
          const summary = typeof args.description === "string" ? args.description : typeof args.code === "string" ? args.code : "executed";
          lines.push(`> REPL step: ${summary.replace(/\s+/g, " ").trim().slice(0, 200)}`, "");
        } else if (part.type === "toolCall" && part.name === "bash") {
          const args = part.arguments as Record<string, unknown>;
          const cmd = typeof args.command === "string" ? args.command : "executed";
          lines.push(`> Bash: ${cmd.replace(/\s+/g, " ").trim().slice(0, 200)}`, "");
        }
      }
    } else if (message.role === "toolResult" && message.toolName === "repl_exec") {
      lines.push(`> REPL result: ${message.isError ? "error" : "completed"}`, "");
    } else if (message.role === "toolResult" && message.toolName === "bash") {
      lines.push(`> Bash result: ${message.isError ? "error" : "completed"}`, "");
    }
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

export function resolveExportPath(rawArg: string | undefined, workspaceDir: string): string {
  if (rawArg?.includes("\0")) throw new Error("Invalid export path");
  const now = new Date();
  const pad = (n: number): string => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const target = path.resolve(workspaceDir, rawArg || `harsi-session-${stamp}.md`);
  mkdirSync(path.dirname(target), { recursive: true });
  return target;
}
