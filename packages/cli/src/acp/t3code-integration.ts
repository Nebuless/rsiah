import { execFileSync } from "node:child_process";

export interface T3CodeIntegrationConfig {
  readonly displayName: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly protocol: "acp-v1";
  readonly t3Installed: boolean;
  readonly envVars: readonly string[];
  readonly skillName: string;
  readonly setupSteps: readonly string[];
}

function detectT3Binary(): boolean {
  try {
    execFileSync(process.platform === "win32" ? "where" : "which", ["t3"], {
      stdio: "ignore",
      timeout: 1500,
    });
    return true;
  } catch {
    return false;
  }
}

export function buildT3CodeIntegrationConfig(options?: {
  readonly command?: string;
  readonly t3Installed?: boolean;
}): T3CodeIntegrationConfig {
  return {
    displayName: "HARSI",
    command: options?.command ?? "harsi",
    args: ["acp"],
    protocol: "acp-v1",
    t3Installed: options?.t3Installed ?? detectT3Binary(),
    envVars: [
      "OPENAI_API_KEY",
      "GEMINI_API_KEY",
      "OPENROUTER_API_KEY",
      "SYNTHETIC_API_KEY",
      "ANTHROPIC_API_KEY",
    ],
    skillName: "t3code-orchestration",
    setupSteps: [
      "Open T3 Code -> Settings -> Providers -> Add provider -> Show more -> Local ACP command.",
      "Set Display name to 'HARSI', Command to 'harsi', and add one literal Argument row: 'acp'.",
      "Add provider API keys in Environment settings (or authenticate locally via `harsi auth status`).",
      "Optional: Use `/skill:t3code-orchestration` (or `$t3code-orchestration`) for built-in T3 Code guidance.",
    ],
  };
}

export function formatT3CodeIntegrationGuide(config: T3CodeIntegrationConfig): string {
  return [
    "T3 Code ACP Integration (pingdotgg/t3code)",
    `  t3 CLI detected: ${config.t3Installed ? "yes" : "no"}`,
    `  Display name:    ${config.displayName}`,
    `  Command:         ${config.command}`,
    `  Arguments:       ${config.args.join(" ")}`,
    `  Protocol:        ${config.protocol}`,
    `  Built-in skill:  ${config.skillName}`,
    "",
    "Setup steps:",
    ...config.setupSteps.map((step, i) => `  ${i + 1}. ${step}`),
    "",
    "Recommended environment variables:",
    `  ${config.envVars.join(", ")}`,
  ].join("\n");
}
