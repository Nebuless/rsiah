#!/usr/bin/env node
import { realpathSync } from "node:fs";
import type { Readable, Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import {
  isModelProfile,
  BACKGROUND_CONTEXT,
  MODEL_THINKING_LEVELS,
  type HostConversationUpdate,
  type ModelThinkingLevel,
  type ModelProfileTier,
} from "@harsi/core";
import { createHarsiAcpBackend } from "./acp/host-adapter.js";
import { AcpServer } from "./acp/server.js";
import { buildT3CodeIntegrationConfig, formatT3CodeIntegrationGuide } from "./acp/t3code-integration.js";
import {
  buildHarsiHcTemplate,
  buildHerdrAppModSnippet,
  detectHerdrEnvironment,
  formatHerdrIntegrationGuide,
  installHarsiHcTemplate,
} from "./herdr/bridge.js";
import { HarsiTuiApp } from "./app.js";
import { formatDoctorReport, runDoctor } from "./doctor.js";
import {
  FileCredentialStore,
  inspectBuiltinProviderCredentials,
  readCustomProvidersAuth,
  readCustomProvidersConfig,
  toCustomProviderId,
} from "@harsi/providers";
import {
  bootLiveHarsiHost,
  resolveDefaultPiHome,
  type LiveHarsiHostOptions,
  type LiveHarsiHostRuntime,
} from "./live-runtime.js";
import { MODEL_USAGE, runModelsCommand } from "./model-commands.js";
import { formatReplayReport, runReplay } from "./replay.js";
import { ProcessTerminal, type Terminal } from "./tui-adapter.js";

export interface CliRunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface InteractiveCliOptions {
  readonly model?: string;
  readonly role?: string;
  readonly modelProfile?: ModelProfileTier;
  readonly thinkingLevel?: ModelThinkingLevel;
  readonly piHome?: string;
  readonly workspaceDir?: string;
  readonly noSandbox: boolean;
  readonly resume: boolean;
  readonly prompt?: string;
  readonly print: boolean;
  readonly json?: boolean;
  readonly streamJson?: boolean;
  readonly maxTurns?: number;
  readonly sessionDbPath?: string;
  readonly engramUrl?: string;
}

export interface CliRunHooks {
  readonly terminal?: Terminal;
  readonly stdinText?: string;
  readonly acpInput?: Readable;
  readonly acpOutput?: Writable;
  readonly bootRuntime?: (
    options: LiveHarsiHostOptions,
  ) => Promise<Pick<
    LiveHarsiHostRuntime,
    "piHome" | "workspaceDir" | "sessionDbPath" | "conversationId" | "hostClient" | "dispose"
  > & {
    readonly harness?: LiveHarsiHostRuntime["harness"];
    readonly configuredModels?: LiveHarsiHostRuntime["configuredModels"];
  }>;
}

export const CLI_USAGE_LINES = [
  "Usage:",
  "  harsi [-r|--resume] [--model <id>] [--role <name>] [--profile <small|frontier>] [--reasoning <level>] [--pi-home <dir>] [--workspace <dir>] [--no-sandbox] [--prompt <text|->] [--print] [--json|--stream-json] [--max-turns <n>] [--session-db <path>] [--engram-url <url>]",
  ...MODEL_USAGE,
  "  harsi acp [--pi-home <dir>] [--workspace <dir>] [--model <id>] [--role <name>] [--no-sandbox]",
  "  harsi integrations t3code [--json]",
  "  harsi integrations herdr [--json] [--install-template] [--templates-dir <dir>]",
  "  harsi auth status [--pi-home <dir>] [--json]",
  "  harsi doctor [--fix] [--json] [--pi-home <path>] [--no-sandbox] [--engram-url <url>]",
  "  harsi replay <convId> --from <entryId> [--model <alias>] [--role <role>] [--dry-run] [--pi-home <dir>] [--workspace <dir>] [--session-db <path>] [--prompt <text>] [--json]",
] as const;

function formatUsage(): string {
  return CLI_USAGE_LINES.join("\n");
}

function readNextFlagValue(
  args: readonly string[],
  index: number,
  flag: string,
): { readonly ok: true; readonly value: string } | { readonly ok: false; readonly stderr: string } {
  const next = args[index + 1];
  if (!next) {
    return {
      ok: false,
      stderr: `Missing value for ${flag}\n`,
    };
  }
  return { ok: true, value: next };
}

export type ParsedInteractiveCliArgs =
  | {
      readonly ok: true;
      readonly help: boolean;
      readonly options: InteractiveCliOptions;
    }
  | {
      readonly ok: false;
      readonly stderr: string;
    };

/**
 * Parse top-level interactive / headless `--prompt --print` flags for `harsi`.
 */
export function parseInteractiveCliArgs(
  args: readonly string[],
): ParsedInteractiveCliArgs {
  let model: string | undefined;
  let role: string | undefined;
  let modelProfile: ModelProfileTier | undefined;
  let thinkingLevel: ModelThinkingLevel | undefined;
  let piHome: string | undefined;
  let workspaceDir: string | undefined;
  let noSandbox = false;
  let resume = false;
  let prompt: string | undefined;
  let print = false;
  let json = false;
  let streamJson = false;
  let maxTurns: number | undefined;
  let sessionDbPath: string | undefined;
  let engramUrl: string | undefined;

  for (let i = 0; i < args.length; i += 1) {
    const rawArg = args[i];
    if (rawArg === undefined) {
      continue;
    }
    const eqIndex = rawArg.startsWith("--") ? rawArg.indexOf("=") : -1;
    const arg = eqIndex > 0 ? rawArg.slice(0, eqIndex) : rawArg;
    const inlineValue = eqIndex > 0 ? rawArg.slice(eqIndex + 1) : undefined;
    const takeValue = (
      flag: string,
    ):
      | { readonly ok: true; readonly value: string; readonly consumedNext: boolean }
      | { readonly ok: false; readonly stderr: string } => {
      if (inlineValue !== undefined) {
        if (inlineValue.length === 0) {
          return { ok: false, stderr: `Missing value for ${flag}\n` };
        }
        return { ok: true, value: inlineValue, consumedNext: false };
      }
      const next = readNextFlagValue(args, i, flag);
      if (!next.ok) {
        return next;
      }
      return { ok: true, value: next.value, consumedNext: true };
    };

    if (arg === "--help" || arg === "-h") {
      return {
        ok: true,
        help: true,
        options: { noSandbox, resume, print },
      };
    }
    if (arg === "--no-sandbox" && inlineValue === undefined) {
      noSandbox = true;
    } else if (
      (arg === "-r" || arg === "--resume" || arg === "--continue") &&
      inlineValue === undefined
    ) {
      resume = true;
    } else if (arg === "--print" && inlineValue === undefined) {
      print = true;
    } else if (arg === "--json" && inlineValue === undefined) {
      json = true;
    } else if (arg === "--stream-json" && inlineValue === undefined) {
      streamJson = true;
    } else if (arg === "--max-turns") {
      const val = takeValue("--max-turns");
      if (!val.ok) {
        return { ok: false, stderr: val.stderr };
      }
      if (!/^[1-9]\d*$/.test(val.value)) {
        return {
          ok: false,
          stderr: `Invalid value for --max-turns: '${val.value}'. Expected a positive integer.\n`,
        };
      }
      maxTurns = Number(val.value);
      if (val.consumedNext) i += 1;
    } else if (arg === "--model") {
      const val = takeValue("--model");
      if (!val.ok) {
        return { ok: false, stderr: val.stderr };
      }
      model = val.value;
      if (val.consumedNext) i += 1;
    } else if (arg === "--role") {
      const val = takeValue("--role");
      if (!val.ok) {
        return { ok: false, stderr: val.stderr };
      }
      role = val.value;
      if (val.consumedNext) i += 1;
    } else if (arg === "--profile") {
      const val = takeValue(arg);
      if (!val.ok) return { ok: false, stderr: val.stderr };
      if (!isModelProfile(val.value)) return { ok: false, stderr: "Expected --profile small or frontier\n" };
      modelProfile = val.value;
      if (val.consumedNext) i += 1;
    } else if (arg === "--reasoning" || arg === "--thinking") {
      const val = takeValue(arg);
      if (!val.ok) {
        return { ok: false, stderr: val.stderr };
      }
      const normalized = val.value.trim().toLowerCase() === "none"
        ? "off"
        : val.value.trim().toLowerCase();
      if (!(MODEL_THINKING_LEVELS as readonly string[]).includes(normalized)) {
        return {
          ok: false,
          stderr: `Invalid value for ${arg}: '${val.value}'. Expected one of: ${MODEL_THINKING_LEVELS.join(", ")}\n`,
        };
      }
      thinkingLevel = normalized as ModelThinkingLevel;
      if (val.consumedNext) i += 1;
    } else if (arg === "--pi-home" || arg === "--harsi-home") {
      const val = takeValue("--pi-home");
      if (!val.ok) {
        return { ok: false, stderr: val.stderr };
      }
      piHome = val.value;
      if (val.consumedNext) i += 1;
    } else if (arg === "--workspace") {
      const val = takeValue("--workspace");
      if (!val.ok) {
        return { ok: false, stderr: val.stderr };
      }
      workspaceDir = val.value;
      if (val.consumedNext) i += 1;
    } else if (arg === "--prompt") {
      const val = takeValue("--prompt");
      if (!val.ok) {
        return { ok: false, stderr: val.stderr };
      }
      prompt = val.value;
      if (val.consumedNext) i += 1;
    } else if (arg === "--session-db") {
      const val = takeValue("--session-db");
      if (!val.ok) {
        return { ok: false, stderr: val.stderr };
      }
      sessionDbPath = val.value;
      if (val.consumedNext) i += 1;
    } else if (arg === "--engram-url") {
      const val = takeValue("--engram-url");
      if (!val.ok) {
        return { ok: false, stderr: val.stderr };
      }
      engramUrl = val.value;
      if (val.consumedNext) i += 1;
    } else {
      return {
        ok: false,
        stderr: `Unknown option: '${rawArg}'\n${formatUsage()}\n`,
      };
    }
  }

  if (print && (!prompt || prompt.trim().length === 0)) {
    return {
      ok: false,
      stderr: "--print requires --prompt <text>\n",
    };
  }

  return {
    ok: true,
    help: false,
    options: {
      ...(modelProfile !== undefined ? { modelProfile } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(role !== undefined ? { role } : {}),
      ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
      ...(piHome !== undefined ? { piHome } : {}),
      ...(workspaceDir !== undefined ? { workspaceDir } : {}),
      noSandbox,
      resume,
      ...(prompt !== undefined ? { prompt } : {}),
      print,
      ...(json ? { json } : {}),
      ...(streamJson ? { streamJson } : {}),
      ...(maxTurns !== undefined ? { maxTurns } : {}),
      ...(sessionDbPath !== undefined ? { sessionDbPath } : {}),
      ...(engramUrl !== undefined ? { engramUrl } : {}),
    },
  };
}

function toBootOptions(options: InteractiveCliOptions): LiveHarsiHostOptions {
  return {
    ...(options.modelProfile ? { modelProfile: options.modelProfile } : {}),
    ...(options.model !== undefined ? { model: options.model } : {}),
    ...(options.role !== undefined ? { role: options.role } : {}),
    ...(options.thinkingLevel !== undefined
      ? { thinkingLevel: options.thinkingLevel }
      : {}),
    ...(options.maxTurns !== undefined ? { maxTurns: options.maxTurns } : {}),
    ...(options.piHome !== undefined ? { piHome: options.piHome } : {}),
    ...(options.workspaceDir !== undefined
      ? { workspaceDir: options.workspaceDir }
      : {}),
    noSandbox: options.noSandbox,
    resume: options.resume,
    ...(options.sessionDbPath !== undefined
      ? { sessionDbPath: options.sessionDbPath }
      : {}),
    ...(options.engramUrl !== undefined ? { engramUrl: options.engramUrl } : {}),
  };
}

function extractLatestAssistantReply(
  update: HostConversationUpdate,
  baselineCount: number,
): { readonly text: string; readonly errorMessage?: string } {
  const recentEntries = update.entries.slice(baselineCount);
  const candidates = recentEntries.length > 0 ? recentEntries : update.entries;

  let text = "";
  let errorMessage: string | undefined = update.turnError;

  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const entry = candidates[i];
    const msg = entry?.message;
    if (!msg || msg.role !== "assistant") {
      continue;
    }
    const textParts: string[] = [];
    for (const part of msg.content) {
      if (part.type === "text" && part.text.length > 0) {
        textParts.push(part.text);
      }
    }
    if (textParts.length > 0) {
      text = textParts.join("\n");
    }
    if (!errorMessage && msg.errorMessage) {
      errorMessage = msg.errorMessage;
    }
    if (text.length > 0 || errorMessage) {
      break;
    }
  }

  return {
    text,
    ...(errorMessage ? { errorMessage } : {}),
  };
}

async function readAllStdin(): Promise<string> {
  if (process.stdin.isTTY) {
    return "";
  }
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8").trim();
}

async function runHeadlessPrompt(
  options: InteractiveCliOptions,
  hooks?: CliRunHooks,
): Promise<CliRunResult> {
  let promptText = options.prompt ?? "";
  if (promptText.trim() === "-") {
    promptText =
      hooks?.stdinText !== undefined
        ? hooks.stdinText.trim()
        : await readAllStdin();
    if (!promptText) {
      return {
        exitCode: 1,
        stdout: "",
        stderr: "--prompt - received empty stdin\n",
      };
    }
  }
  const boot = hooks?.bootRuntime ?? bootLiveHarsiHost;
  const runtime = await boot(toBootOptions(options));
  let latestUpdate: HostConversationUpdate = {
    conversationId: runtime.conversationId,
    entries: [],
    nestedTools: [],
  };
  let initialCountSet = false;
  let baselineCount = 0;
  const streamEvents: string[] = [];
  let emittedEntries = 0;

  const watch = runtime.hostClient.watchConversation(
    runtime.conversationId,
    (update) => {
      latestUpdate = update;
      if (!initialCountSet) {
        baselineCount = update.entries.length;
        emittedEntries = update.entries.length;
        initialCountSet = true;
      }
      if (options.streamJson && update.entries.length > emittedEntries) {
        const newEntries = update.entries.slice(emittedEntries);
        emittedEntries = update.entries.length;
        for (const entry of newEntries) {
          streamEvents.push(
            JSON.stringify({
              type: "entry",
              conversationId: runtime.conversationId,
              role: entry.message?.role ?? "unknown",
              entryId: entry.id,
            }),
          );
        }
      }
    },
  );

  try {
    const conv = runtime.harness
      ? await runtime.harness.conversation(
          runtime.conversationId,
          BACKGROUND_CONTEXT,
        )
      : undefined;
    await runtime.hostClient.submitPrompt(promptText);
    if (conv) {
      await conv.waitForIdle(BACKGROUND_CONTEXT);
    }
    if (runtime.harness) {
      await runtime.harness.waitForIdle(BACKGROUND_CONTEXT);
    }

    // Allow watch microtasks to flush latest durable state
    await new Promise((resolve) => setTimeout(resolve, 25));

    const reply = extractLatestAssistantReply(latestUpdate, baselineCount);
    const ok = !reply.errorMessage;
    if (options.streamJson) {
      streamEvents.push(
        JSON.stringify({
          type: "result",
          ok,
          conversationId: runtime.conversationId,
          text: reply.text,
          ...(reply.errorMessage ? { error: reply.errorMessage } : {}),
          nestedToolsCount: latestUpdate.nestedTools.length,
        }),
      );
      return {
        exitCode: ok ? 0 : 1,
        stdout: `${streamEvents.join("\n")}\n`,
        stderr: "",
      };
    }

    if (options.json) {
      const payload = {
        ok,
        conversationId: runtime.conversationId,
        text: reply.text,
        ...(reply.errorMessage ? { error: reply.errorMessage } : {}),
        nestedToolsCount: latestUpdate.nestedTools.length,
      };
      return {
        exitCode: ok ? 0 : 1,
        stdout: `${JSON.stringify(payload, null, 2)}\n`,
        stderr: "",
      };
    }

    if (reply.errorMessage && reply.text.length === 0) {
      return {
        exitCode: 1,
        stdout: "",
        stderr: `${reply.errorMessage}\n`,
      };
    }

    const output = reply.text.endsWith("\n")
      ? reply.text
      : reply.text.length > 0
        ? `${reply.text}\n`
        : "";
    return {
      exitCode: reply.errorMessage ? 1 : 0,
      stdout: output,
      stderr: reply.errorMessage ? `${reply.errorMessage}\n` : "",
    };
  } finally {
    watch.stop();
    await runtime.dispose();
  }
}

async function runInteractiveTui(
  options: InteractiveCliOptions,
  hooks?: CliRunHooks,
): Promise<CliRunResult> {
  const boot = hooks?.bootRuntime ?? bootLiveHarsiHost;
  const runtime = await boot(toBootOptions(options));
  const terminal = hooks?.terminal ?? new ProcessTerminal();

  let exitCode = 0;
  let resolveDone!: () => void;
  const donePromise = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  let closed = false;
  const finish = (code: number): void => {
    if (closed) {
      return;
    }
    closed = true;
    exitCode = code;
    resolveDone();
  };

  const app = new HarsiTuiApp({
    terminal,
    piHome: runtime.piHome,
    sessionDbPath: runtime.sessionDbPath,
    workspaceRoot: runtime.workspaceDir,
    hostClient: runtime.hostClient,
    conversationId: runtime.conversationId,
    ...(runtime.configuredModels !== undefined
      ? { initialModels: runtime.configuredModels }
      : {}),
    onExit: () => finish(0),
  });

  const onSigInt = () => finish(0);
  const onSigTerm = () => finish(0);
  process.once("SIGINT", onSigInt);
  process.once("SIGTERM", onSigTerm);

  try {
    app.start();
    if (options.prompt && options.prompt.trim().length > 0) {
      void app.submitInput(options.prompt);
    }
    await donePromise;
  } finally {
    process.off("SIGINT", onSigInt);
    process.off("SIGTERM", onSigTerm);
    app.stop();
    if (runtime.harness) {
      const conv = await runtime.harness
        .conversation(runtime.conversationId, BACKGROUND_CONTEXT)
        .catch(() => undefined);
      if (conv) {
        await Promise.race([
          conv.abort(BACKGROUND_CONTEXT).catch(() => undefined),
          new Promise<void>((resolve) => setTimeout(resolve, 2000)),
        ]);
      }
    }
    await runtime.dispose();
  }

  return {
    exitCode,
    stdout: "",
    stderr: "",
  };
}

async function runDoctorCommand(rest: readonly string[]): Promise<CliRunResult> {
  let fix = false;
  let json = false;
  let noSandbox = false;
  let piHome: string | undefined;
  let engramUrl: string | undefined;

  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === "--fix") {
      fix = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--no-sandbox") {
      noSandbox = true;
    } else if (arg === "--pi-home" || arg === "--harsi-home") {
      const val = readNextFlagValue(rest, i, "--pi-home");
      if (!val.ok) {
        return { exitCode: 1, stdout: "", stderr: val.stderr };
      }
      piHome = val.value;
      i += 1;
    } else if (arg === "--engram-url") {
      const val = readNextFlagValue(rest, i, "--engram-url");
      if (!val.ok) {
        return { exitCode: 1, stdout: "", stderr: val.stderr };
      }
      engramUrl = val.value;
      i += 1;
    } else {
      return {
        exitCode: 1,
        stdout: "",
        stderr: `Unknown option for doctor: '${arg}'\n`,
      };
    }
  }

  const report = await runDoctor({
    fix,
    noSandbox,
    ...(piHome ? { piHome } : {}),
    ...(engramUrl ? { engramUrl } : {}),
  });

  const stdout = json
    ? `${JSON.stringify(report, null, 2)}\n`
    : `${formatDoctorReport(report)}\n`;

  return {
    exitCode: report.exitCode,
    stdout,
    stderr: "",
  };
}

async function runReplayCommand(rest: readonly string[]): Promise<CliRunResult> {
  let convId: string | undefined;
  let fromEntryId: string | undefined;
  let model: string | undefined;
  let role: string | undefined;
  let dryRun = false;
  let json = false;
  let piHome: string | undefined;
  let workspaceDir: string | undefined;
  let sessionDbPath: string | undefined;
  let prompt: string | undefined;

  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === undefined) {
      continue;
    }
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--from") {
      const val = readNextFlagValue(rest, i, "--from");
      if (!val.ok) {
        return { exitCode: 1, stdout: "", stderr: val.stderr };
      }
      fromEntryId = val.value;
      i += 1;
    } else if (arg === "--model") {
      const val = readNextFlagValue(rest, i, "--model");
      if (!val.ok) {
        return { exitCode: 1, stdout: "", stderr: val.stderr };
      }
      model = val.value;
      i += 1;
    } else if (arg === "--role") {
      const val = readNextFlagValue(rest, i, "--role");
      if (!val.ok) {
        return { exitCode: 1, stdout: "", stderr: val.stderr };
      }
      role = val.value;
      i += 1;
    } else if (arg === "--pi-home" || arg === "--harsi-home") {
      const val = readNextFlagValue(rest, i, "--pi-home");
      if (!val.ok) {
        return { exitCode: 1, stdout: "", stderr: val.stderr };
      }
      piHome = val.value;
      i += 1;
    } else if (arg === "--workspace") {
      const val = readNextFlagValue(rest, i, "--workspace");
      if (!val.ok) {
        return { exitCode: 1, stdout: "", stderr: val.stderr };
      }
      workspaceDir = val.value;
      i += 1;
    } else if (arg === "--session-db") {
      const val = readNextFlagValue(rest, i, "--session-db");
      if (!val.ok) {
        return { exitCode: 1, stdout: "", stderr: val.stderr };
      }
      sessionDbPath = val.value;
      i += 1;
    } else if (arg === "--prompt") {
      const val = readNextFlagValue(rest, i, "--prompt");
      if (!val.ok) {
        return { exitCode: 1, stdout: "", stderr: val.stderr };
      }
      prompt = val.value;
      i += 1;
    } else if (!arg.startsWith("-") && convId === undefined) {
      convId = arg;
    } else {
      return {
        exitCode: 1,
        stdout: "",
        stderr: `Unknown option for replay: '${arg}'\n`,
      };
    }
  }

  if (!convId || !fromEntryId) {
    return {
      exitCode: 1,
      stdout: "",
      stderr:
        "Missing required arguments for replay: harsi replay <convId> --from <entryId>\n",
    };
  }

  try {
    const result = await runReplay({
      convId,
      fromEntryId,
      dryRun,
      ...(model ? { model } : {}),
      ...(role ? { role } : {}),
      ...(piHome ? { piHome } : {}),
      ...(workspaceDir ? { workspaceDir } : {}),
      ...(sessionDbPath ? { sessionDbPath } : {}),
      ...(prompt ? { prompt } : {}),
    });

    const stdout = json
      ? `${JSON.stringify(result, null, 2)}\n`
      : `${formatReplayReport(result)}\n`;

    return {
      exitCode: result.ok ? 0 : 1,
      stdout,
      stderr: "",
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return {
      exitCode: 1,
      stdout: "",
      stderr: `Replay failed: ${msg}\n`,
    };
  }
}


async function runAuthCommand(rest: readonly string[]): Promise<CliRunResult> {
  const [action, ...flags] = rest;
  if (action !== "status") {
    return {
      exitCode: 1,
      stdout: "",
      stderr: "Usage: harsi auth status [--pi-home <dir>] [--json]\n",
    };
  }
  let piHome: string | undefined;
  let json = false;
  for (let i = 0; i < flags.length; i += 1) {
    const arg = flags[i];
    if (arg === "--json") {
      json = true;
    } else if (arg === "--pi-home" || arg === "--harsi-home") {
      const val = readNextFlagValue(flags, i, "--pi-home");
      if (!val.ok) {
        return { exitCode: 1, stdout: "", stderr: val.stderr };
      }
      piHome = val.value;
      i += 1;
    } else {
      return {
        exitCode: 1,
        stdout: "",
        stderr: `Unknown option for auth status: '${arg}'\n`,
      };
    }
  }

  const resolvedPiHome = resolveDefaultPiHome(piHome);
  const credentials = new FileCredentialStore(resolvedPiHome);
  const builtin = await inspectBuiltinProviderCredentials(credentials);
  const custom: {
    readonly providerId: string;
    readonly configured: boolean;
    readonly source: string;
    readonly detail: string;
  }[] = [];
  try {
    const cfg = await readCustomProvidersConfig(resolvedPiHome);
    const authMap = await readCustomProvidersAuth(resolvedPiHome);
    for (const entry of cfg.providers) {
      const providerId = toCustomProviderId(entry.slug);
      const hasSecret = Boolean(authMap[providerId]?.apiKey);
      const hasEnv = Boolean(entry.envVar && process.env[entry.envVar]?.trim());
      const configured = entry.authMode === "none" || hasSecret || hasEnv;
      custom.push({
        providerId,
        configured,
        source:
          entry.authMode === "none"
            ? "keyless"
            : hasSecret
              ? "stored"
              : hasEnv
                ? "env"
                : "none",
        detail:
          entry.authMode === "none"
            ? "keyless"
            : hasSecret
              ? "custom-providers-auth.json"
              : hasEnv
                ? entry.envVar!
                : `missing (${entry.envVar ?? "apiKey"})`,
      });
    }
  } catch {
    // Best-effort custom provider listing
  }

  const report = { piHome: resolvedPiHome, builtin, custom };
  if (json) {
    return {
      exitCode: 0,
      stdout: `${JSON.stringify(report, null, 2)}\n`,
      stderr: "",
    };
  }
  const lines = [
    `Provider Auth Status (${resolvedPiHome})`,
    ...builtin.map(
      (b) => `  [${b.configured ? "READY" : "MISSING"}] ${b.providerId}: ${b.detail}`,
    ),
    ...custom.map(
      (c) => `  [${c.configured ? "READY" : "MISSING"}] ${c.providerId}: ${c.detail}`,
    ),
  ];
  return {
    exitCode: 0,
    stdout: `${lines.join("\n")}\n`,
    stderr: "",
  };
}

async function runAcpCommand(
  args: readonly string[],
  hooks?: CliRunHooks,
): Promise<CliRunResult> {
  const parsed = parseInteractiveCliArgs(args);
  if (!parsed.ok) {
    return { exitCode: 1, stdout: "", stderr: parsed.stderr };
  }
  const backend = createHarsiAcpBackend({
    piHome: parsed.options.piHome,
    workspaceDir: parsed.options.workspaceDir,
    model: parsed.options.model,
    role: parsed.options.role,
    noSandbox: parsed.options.noSandbox,
    bootRuntime: hooks?.bootRuntime,
  });
  const server = new AcpServer({
    backend,
    input: hooks?.acpInput ?? process.stdin,
    output: hooks?.acpOutput ?? process.stdout,
  });
  await server.run();
  return { exitCode: 0, stdout: "", stderr: "" };
}

async function runIntegrationsCommand(args: readonly string[]): Promise<CliRunResult> {
  const [target, ...rest] = args;
  const asJson = rest.includes("--json");
  if (target === "t3code") {
    const config = buildT3CodeIntegrationConfig();
    return {
      exitCode: 0,
      stdout: asJson ? `${JSON.stringify(config, null, 2)}\n` : `${formatT3CodeIntegrationGuide(config)}\n`,
      stderr: "",
    };
  }
  if (target === "herdr") {
    const envInfo = detectHerdrEnvironment();
    const install = rest.includes("--install-template");
    const dirIdx = rest.indexOf("--templates-dir");
    const templatesDir = dirIdx >= 0 ? rest[dirIdx + 1] : undefined;
    let installedTemplatePath: string | undefined;
    if (install) {
      installedTemplatePath = await installHarsiHcTemplate(templatesDir);
    }
    if (asJson) {
      return {
        exitCode: 0,
        stdout: `${JSON.stringify({
          ...envInfo,
          ...(installedTemplatePath ? { installedTemplatePath } : {}),
          template: buildHarsiHcTemplate(),
          herdrAppModSnippet: buildHerdrAppModSnippet(),
        }, null, 2)}\n`,
        stderr: "",
      };
    }
    const extra = installedTemplatePath ? `\nInstalled herdr-core template: ${installedTemplatePath}` : "";
    return {
      exitCode: 0,
      stdout: `${formatHerdrIntegrationGuide(envInfo)}${extra}\n`,
      stderr: "",
    };
  }
  return {
    exitCode: 1,
    stdout: "",
    stderr: "Usage: harsi integrations <t3code|herdr> [--json]\n",
  };
}

export async function runCli(
  argv: readonly string[],
  hooks?: CliRunHooks,
): Promise<CliRunResult> {
  const [subcommand, ...rest] = argv;
  if (
    subcommand === "--help" ||
    subcommand === "-h" ||
    subcommand === "help"
  ) {
    return {
      exitCode: 0,
      stdout: `${formatUsage()}\n`,
      stderr: "",
    };
  }

  if (subcommand === "acp") return await runAcpCommand(rest, hooks);
  if (subcommand === "integrations") return await runIntegrationsCommand(rest);
  if (subcommand === "models") return runModelsCommand(rest);
  if (subcommand === "auth") return await runAuthCommand(rest);
  if (subcommand === "doctor") {
    return await runDoctorCommand(rest);
  }
  if (subcommand === "replay") {
    return await runReplayCommand(rest);
  }
  if (subcommand !== undefined && !subcommand.startsWith("-")) {
    return {
      exitCode: 1,
      stdout: "",
      stderr: `Unknown command '${subcommand}'.\n${formatUsage()}\n`,
    };
  }

  const parsed = parseInteractiveCliArgs(argv);
  if (!parsed.ok) {
    return {
      exitCode: 1,
      stdout: "",
      stderr: parsed.stderr,
    };
  }
  if (parsed.help) {
    return {
      exitCode: 0,
      stdout: `${formatUsage()}\n`,
      stderr: "",
    };
  }

  if (parsed.options.print) {
    return await runHeadlessPrompt(parsed.options, hooks);
  }

  return await runInteractiveTui(parsed.options, hooks);
}

function isExecutedAsEntrypoint(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return import.meta.url === pathToFileURL(entry).href;
  }
}

if (isExecutedAsEntrypoint()) {
  runCli(process.argv.slice(2))
    .then((result) => {
      if (result.stdout.length > 0) {
        process.stdout.write(result.stdout);
      }
      if (result.stderr.length > 0) {
        process.stderr.write(result.stderr);
      }
      process.exitCode = result.exitCode;
    })
    .catch((error) => {
      const msg = error instanceof Error ? error.message : String(error);
      process.stderr.write(`harsi error: ${msg}\n`);
      process.exitCode = 1;
    });
}
