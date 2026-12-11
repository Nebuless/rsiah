import net from "node:net";

export type Osc7501State = "idle" | "working" | "blocked" | "done" | "error" | "clear";
export type Osc7501BlockedKind = "permission" | "question" | "auth";

export interface Osc7501Status {
  readonly state: Osc7501State;
  readonly app?: string;
  readonly id?: string;
  readonly kind?: Osc7501BlockedKind;
  readonly progress?: number;
  readonly message?: string;
}

const DISABLE_VALUES = new Set(["1", "true", "yes", "on"]);

/**
 * Returns true when OSC 7501 Program Status reporting should be suppressed
 * (`HARSI_DISABLE_PROGRAM_STATUS=1|true|yes|on` or `TERM=dumb`).
 */
export function isProgramStatusDisabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const raw = env.HARSI_DISABLE_PROGRAM_STATUS?.trim().toLowerCase();
  if (raw && DISABLE_VALUES.has(raw)) return true;
  return env.TERM?.trim().toLowerCase() === "dumb";
}

function sanitizeToken(value: string): string {
  return value.replace(/[^a-zA-Z0-9._/-]/g, "").slice(0, 64);
}

/**
 * Encode an OSC 7501 Program Status Protocol escape sequence:
 * `ESC ] 7501 ; state=<state>[:app=<app>][:id=<id>][:kind=<kind>][:progress=<n>][:msg=<base64>] ESC \`
 */
export function formatOsc7501(status: Osc7501Status): string {
  const parts: string[] = [`state=${status.state}`];
  if (status.kind && status.state === "blocked") {
    parts.push(`kind=${status.kind}`);
  }
  if (status.app) {
    const cleanApp = sanitizeToken(status.app);
    if (cleanApp) parts.push(`app=${cleanApp}`);
  }
  if (status.id) {
    const cleanId = sanitizeToken(status.id);
    if (cleanId) parts.push(`id=${cleanId}`);
  }
  if (typeof status.progress === "number" && Number.isFinite(status.progress)) {
    const pct = Math.max(0, Math.min(100, Math.round(status.progress)));
    parts.push(`progress=${pct}`);
  }
  if (status.message) {
    const singleLine = status.message.replace(/[\r\n]+/g, " ").trim().slice(0, 240);
    if (singleLine) {
      parts.push(`msg=${Buffer.from(singleLine, "utf8").toString("base64")}`);
    }
  }
  return `\x1b]7501;${parts.join(":")}\x1b\\`;
}

/**
 * Parse an OSC 7501 Program Status Protocol escape sequence back into structured fields.
 */
export function parseOsc7501(sequence: string): Osc7501Status | null {
  const match = /^\x1b\]7501;([^\x07\x1b]+)(?:\x1b\\|\x07)$/.exec(sequence);
  if (!match?.[1]) return null;
  const fields: Record<string, string> = {};
  for (const pair of match[1].split(":")) {
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    fields[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  const state = fields.state as Osc7501State | undefined;
  if (!state || !["idle", "working", "blocked", "done", "error", "clear"].includes(state)) {
    return null;
  }
  return {
    state,
    ...(fields.app ? { app: fields.app } : {}),
    ...(fields.id ? { id: fields.id } : {}),
    ...(fields.kind ? { kind: fields.kind as Osc7501BlockedKind } : {}),
    ...(fields.progress !== undefined && Number.isFinite(Number(fields.progress))
      ? { progress: Number(fields.progress) }
      : {}),
    ...(fields.msg ? { message: Buffer.from(fields.msg, "base64").toString("utf8") } : {}),
  };
}

/**
 * Build a compact metadata-only status line for Herdr App's agent panel (`report.msg`).
 * Contains role, model, context tokens, and USD cost only—never prompts or secrets.
 */
export function formatCompactStatusMessage(input: {
  readonly role: string;
  readonly model: string;
  readonly contextTokens?: number;
  readonly usageUsd?: number;
  readonly detail?: string;
}): string {
  const parts = [`${input.role} · ${input.model}`];
  if (typeof input.contextTokens === "number" && input.contextTokens > 0) {
    const k = input.contextTokens >= 1000
      ? `${(input.contextTokens / 1000).toFixed(1)}k tok`
      : `${input.contextTokens} tok`;
    parts.push(k);
  }
  if (typeof input.usageUsd === "number" && input.usageUsd > 0) {
    parts.push(`$${input.usageUsd.toFixed(3)}`);
  }
  if (input.detail) {
    parts.push(input.detail.replace(/[\r\n]+/g, " ").trim().slice(0, 80));
  }
  return parts.join(" · ");
}

/**
 * Build a legacy Herdr TUI (Herdr 1) `pane.report_agent` JSON-RPC message for `HERDR_SOCKET`.
 * Legacy Herdr TUI has no distinct `error` state, so `error` maps to `idle` with the error label.
 */
export function buildLegacyHerdrSocketPayload(
  paneId: string,
  status: Osc7501Status,
): Record<string, unknown> {
  const mappedState =
    status.state === "error" || status.state === "clear" ? "idle" : status.state;
  return {
    jsonrpc: "2.0",
    method: "pane.report_agent",
    params: {
      pane_id: paneId,
      agent: status.app ?? "harsi",
      state: mappedState,
      ...(status.kind ? { kind: status.kind } : {}),
      ...(status.message ? { label: status.message } : {}),
    },
  };
}

/**
 * Best-effort, non-blocking reporter to legacy Herdr TUI's `HERDR_SOCKET`.
 */
export function reportLegacyHerdrSocket(
  status: Osc7501Status,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<boolean> {
  const socketPath = env.HERDR_SOCKET?.trim();
  const paneId = env.HERDR_PANE_ID?.trim();
  if (!socketPath || !paneId) return Promise.resolve(false);

  const payload = `${JSON.stringify(buildLegacyHerdrSocketPayload(paneId, status))}\n`;
  return new Promise<boolean>((resolve) => {
    const sock = net.createConnection({ path: socketPath });
    const done = (ok: boolean) => {
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(500, () => done(false));
    sock.once("error", () => done(false));
    sock.once("connect", () => {
      sock.write(payload, () => done(true));
    });
  });
}

export function formatHerdrWindowTitle(status: Osc7501Status): string {
  switch (status.state) {
    case "working":
      return status.message ? `⠋ harsi · ${status.message}` : "⠋ harsi · working";
    case "blocked":
      return status.message ? `⚠ harsi · ${status.message}` : "⚠ harsi · needs input";
    case "error":
      return "✗ harsi · error";
    case "done":
      return "✓ harsi · done";
    default:
      return "harsi";
  }
}
