import { execFile, execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type HerdrRuntimeKind = "herdr-core" | "herdr-tui" | "none";

export interface HerdrEnvironmentInfo {
  readonly runtime: HerdrRuntimeKind;
  readonly hcInstalled: boolean;
  readonly hcSession?: string;
  readonly hcTerminalId?: string;
  readonly hcTerminalSocket?: string;
  readonly hcScope?: string;
  readonly herdrSocket?: string;
  readonly herdrPaneId?: string;
  readonly hcTemplatesDir: string;
  readonly herdrAppConfigDir: string;
  readonly skillName: "herdr-orchestration";
}

export interface HcMessageEnvelope {
  readonly isHcMessage: boolean;
  readonly header?: string;
  readonly body: string;
}

export interface HcExecResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type HcExecFn = (
  binary: string,
  args: readonly string[],
) => Promise<HcExecResult>;

function detectHcBinary(binary = "hc"): boolean {
  try {
    execFileSync(process.platform === "win32" ? "where" : "which", [binary], {
      stdio: "ignore",
      timeout: 1500,
    });
    return true;
  } catch {
    return false;
  }
}

export function detectHerdrEnvironment(
  env: Readonly<Record<string, string | undefined>> = process.env,
  options?: { readonly hcInstalled?: boolean; readonly homeDir?: string },
): HerdrEnvironmentInfo {
  const home = options?.homeDir ?? os.homedir();
  const xdgConfig = env.XDG_CONFIG_HOME?.trim() || path.join(home, ".config");
  const hasCore = Boolean(env.HC_TERMINAL_ID || env.HC_SESSION || env.HC_TERMINAL_SOCKET);
  const hasTui = Boolean(env.HERDR_SOCKET || env.HERDR_PANE_ID);
  const runtime: HerdrRuntimeKind = hasCore ? "herdr-core" : hasTui ? "herdr-tui" : "none";

  return {
    runtime,
    hcInstalled: options?.hcInstalled ?? detectHcBinary(env.FM_HC_BIN?.trim() || "hc"),
    ...(env.HC_SESSION ? { hcSession: env.HC_SESSION } : {}),
    ...(env.HC_TERMINAL_ID ? { hcTerminalId: env.HC_TERMINAL_ID } : {}),
    ...(env.HC_TERMINAL_SOCKET ? { hcTerminalSocket: env.HC_TERMINAL_SOCKET } : {}),
    ...(env.HC_SCOPE ? { hcScope: env.HC_SCOPE } : {}),
    ...(env.HERDR_SOCKET ? { herdrSocket: env.HERDR_SOCKET } : {}),
    ...(env.HERDR_PANE_ID ? { herdrPaneId: env.HERDR_PANE_ID } : {}),
    hcTemplatesDir: path.join(xdgConfig, "herdr-core", "templates"),
    herdrAppConfigDir: path.join(xdgConfig, "herdr-app"),
    skillName: "herdr-orchestration",
  };
}

/**
 * Parse messages pasted by `herdr-core` (`hc send` or child exit notices), which
 * begin with `<hc ...>` so interactive/headless loops can handle them cleanly.
 */
export function parseHcMessageEnvelope(rawInput: string): HcMessageEnvelope {
  const trimmed = rawInput.trim();
  if (!trimmed.startsWith("<hc")) {
    return { isHcMessage: false, body: rawInput };
  }
  const closeTag = trimmed.indexOf(">");
  if (closeTag === -1) {
    return { isHcMessage: true, body: trimmed };
  }
  const header = trimmed.slice(1, closeTag).trim();
  let body = trimmed.slice(closeTag + 1).trim();
  if (body.endsWith("</hc>")) {
    body = body.slice(0, -"</hc>".length).trim();
  }
  return { isHcMessage: true, header, body };
}

const defaultHcExec: HcExecFn = async (binary, args) => {
  try {
    const { stdout, stderr } = await execFileAsync(binary, [...args], {
      maxBuffer: 4 * 1024 * 1024,
    });
    return { exitCode: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string; message?: string };
    return {
      exitCode: typeof e.code === "number" ? e.code : 1,
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? e.message ?? "",
    };
  }
};

export interface HcRunOptions {
  readonly command: string;
  readonly args?: readonly string[];
  readonly name?: string;
  readonly bg?: boolean;
  readonly cwd?: string;
  readonly on?: string;
  readonly space?: string;
  readonly tab?: string;
  readonly labels?: Readonly<Record<string, string>>;
}

/**
 * Typed wrapper around the `hc` CLI for orchestrating sibling terminals inside
 * Herdr Core and projecting labeled terminals into Herdr App (`herdr.space`/`herdr.tab`).
 */
export class HcClient {
  private readonly binary: string;
  private readonly exec: HcExecFn;

  constructor(options?: { readonly binary?: string; readonly exec?: HcExecFn }) {
    this.binary = options?.binary ?? process.env.FM_HC_BIN?.trim() ?? "hc";
    this.exec = options?.exec ?? defaultHcExec;
  }

  async raw(args: readonly string[]): Promise<HcExecResult> {
    return this.exec(this.binary, args);
  }

  async ls(options?: { readonly all?: boolean }): Promise<unknown> {
    const args = ["ls", "--json", ...(options?.all ? ["--all"] : [])];
    const res = await this.raw(args);
    if (res.exitCode !== 0) throw new Error(res.stderr.trim() || `hc ls failed (${res.exitCode})`);
    return res.stdout.trim() ? JSON.parse(res.stdout) : [];
  }

  async get(target: string): Promise<unknown> {
    const res = await this.raw(["get", "--json", target]);
    if (res.exitCode !== 0) throw new Error(res.stderr.trim() || `hc get failed (${res.exitCode})`);
    return JSON.parse(res.stdout);
  }

  async run(options: HcRunOptions): Promise<HcExecResult> {
    const args: string[] = ["run", "--json"];
    if (options.bg) args.push("--bg");
    if (options.name) args.push("--name", options.name);
    if (options.cwd) args.push("--cwd", options.cwd);
    if (options.on) args.push("--on", options.on);
    const allLabels: Record<string, string> = { ...(options.labels ?? {}) };
    if (options.space) allLabels["herdr.space"] = options.space;
    if (options.tab) allLabels["herdr.tab"] = options.tab;
    for (const [k, v] of Object.entries(allLabels)) {
      args.push("--label", `${k}=${v}`);
    }
    args.push(options.command, ...(options.args ?? []));
    return this.raw(args);
  }

  async send(target: string, text: string): Promise<HcExecResult> {
    return this.raw(["send", target, text]);
  }

  async wait(target: string): Promise<HcExecResult & { readonly blocked: boolean }> {
    const res = await this.raw(["wait", "--json", target]);
    return { ...res, blocked: res.exitCode === 9 };
  }

  async read(target: string, lines = 80): Promise<string> {
    const res = await this.raw(["read", "--lines", String(lines), target]);
    if (res.exitCode !== 0) throw new Error(res.stderr.trim() || `hc read failed (${res.exitCode})`);
    return res.stdout;
  }

  async interrupt(target: string): Promise<HcExecResult> {
    return this.raw(["interrupt", target]);
  }

  async kill(target: string): Promise<HcExecResult> {
    return this.raw(["kill", target]);
  }

  async skill(): Promise<string> {
    const res = await this.raw(["--skill"]);
    if (res.exitCode !== 0) throw new Error(res.stderr.trim() || `hc --skill failed (${res.exitCode})`);
    return res.stdout;
  }
}

export function buildHarsiHcTemplate(options?: { readonly command?: string }): string {
  const cmd = options?.command ?? "harsi";
  return [
    "---",
    "name: harsi",
    "description: HARSI coding and research agent with OSC 7501 status reporting",
    `command: ${cmd}`,
    "---",
    "",
    "Run HARSI inside a persistent herdr-core terminal.",
    "Use `/skill:herdr-orchestration` for multi-agent `hc` delegation patterns.",
    "",
  ].join("\n");
}

export function buildHerdrAppModSnippet(): string {
  return [
    "// Save in ~/.config/herdr-app/mods/harsi-status.js",
    "export function formatAgentRow(terminal) {",
    "  if (terminal.report?.app !== 'harsi') return null;",
    "  return { badge: terminal.report.state, detail: terminal.report.msg || '' };",
    "}",
  ].join("\n");
}

export async function installHarsiHcTemplate(templatesDir?: string): Promise<string> {
  const dir = templatesDir ?? detectHerdrEnvironment().hcTemplatesDir;
  await mkdir(dir, { recursive: true });
  const target = path.join(dir, "harsi.md");
  await writeFile(target, buildHarsiHcTemplate(), "utf8");
  return target;
}

export function formatHerdrIntegrationGuide(env: HerdrEnvironmentInfo): string {
  return [
    "Herdr Core / Herdr App / Herdr TUI Integration",
    `  Detected runtime:   ${env.runtime}`,
    `  hc CLI detected:    ${env.hcInstalled ? "yes" : "no"}`,
    `  HC_SESSION:         ${env.hcSession ?? "(unset)"}`,
    `  HC_TERMINAL_ID:     ${env.hcTerminalId ?? "(unset)"}`,
    `  HERDR_SOCKET:       ${env.herdrSocket ?? "(unset)"}`,
    `  Templates dir:      ${env.hcTemplatesDir}`,
    `  Herdr App config:   ${env.herdrAppConfigDir}`,
    `  Built-in skill:     ${env.skillName}`,
    "",
    "Quick start:",
    "  1. Install template: harsi integrations herdr --install-template",
    "  2. Launch in core:   hc run --bg --name harsi harsi",
    "  3. Project in App:   hc run --bg --label herdr.space=main --label herdr.tab=harsi harsi",
    "  4. Status protocol:  OSC 7501 enabled automatically (set HARSI_DISABLE_PROGRAM_STATUS=1 to disable).",
  ].join("\n");
}
