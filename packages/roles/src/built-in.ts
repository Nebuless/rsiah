export interface BuiltinRoleDefinition {
  readonly name: string;
  readonly description: string;
  readonly readOnly: boolean;
  readonly tools: readonly string[];
  readonly skills: readonly string[];
  readonly extensions: readonly string[];
  readonly body: string;
}

/**
 * Five built-in model-free fallback roles defined by Phase 3 spec:
 * `scout`, `researcher`, `oracle`, `developer`, and `reviewer`.
 */
export const BUILTIN_ROLE_DEFINITIONS: readonly BuiltinRoleDefinition[] = [
  {
    name: "scout",
    description: "Fast read-only repository scout for discovery and file inspection.",
    readOnly: true,
    tools: ["!*", "read", "glob", "find", "grep", "ls"],
    skills: ["*"],
    extensions: ["*"],
    body: [
      "# Role: Scout (Read-Only)",
      "",
      "Inspect the repository efficiently using read-only search and file tools.",
      "Do not attempt to modify workspace files or run shell commands.",
    ].join("\n"),
  },
  {
    name: "researcher",
    description: "Deep read-only technical researcher analyzing architecture and contracts.",
    readOnly: true,
    tools: ["!*", "read", "glob", "find", "grep", "ls"],
    skills: ["*"],
    extensions: ["*"],
    body: [
      "# Role: Researcher (Read-Only)",
      "",
      "Synthesize codebase architecture, contracts, and dependencies without modifying files.",
    ].join("\n"),
  },
  {
    name: "oracle",
    description: "Read-only architectural advisor providing grounded design and debugging guidance.",
    readOnly: true,
    tools: ["!*", "read", "glob", "find", "grep", "ls"],
    skills: ["*"],
    extensions: ["*"],
    body: [
      "# Role: Oracle (Read-Only)",
      "",
      "Provide rigorous architectural analysis, edge-case identification, and verification plans without mutating the workspace.",
    ].join("\n"),
  },
  {
    name: "developer",
    description: "Full-capability implementation engineer with read/write/edit/shell access.",
    readOnly: false,
    tools: ["*"],
    skills: ["*"],
    extensions: ["*"],
    body: [
      "# Role: Developer",
      "",
      "Implement requested changes cleanly, avoid duplicating logic, and verify with builds, typechecks, and tests.",
    ].join("\n"),
  },
  {
    name: "reviewer",
    description: "Read-only workspace reviewer permitted to run read/search tools and verification shell gates.",
    readOnly: true,
    tools: ["!*", "read", "glob", "find", "grep", "ls", "bash"],
    skills: ["*"],
    extensions: ["*"],
    body: [
      "# Role: Reviewer (Workspace Read-Only)",
      "",
      "Audit diffs, run verification commands, and report concrete findings without modifying workspace source files.",
    ].join("\n"),
  },
];

export const BUILTIN_ROLE_NAMES: readonly string[] = BUILTIN_ROLE_DEFINITIONS.map(
  (r) => r.name,
);
