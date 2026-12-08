export const DEFAULT_PARENT_TOOL_CEILING: readonly string[] = [
  "read",
  "write",
  "edit",
  "bash",
  "glob",
  "find",
  "grep",
  "ls",
];

export const DEFAULT_ORCHESTRATION_NAMESPACES: readonly string[] = [
  "tools",
  "mcp",
  "goal",
  "mem",
  "roles",
  "wf",
  "subagents",
  "harness",
  "refine",
  "compact",
];

const FS_TOOL_TO_REPL: Readonly<Record<string, string>> = {
  read: "fs.read",
  write: "fs.write",
  edit: "fs.edit",
  glob: "fs.glob",
  grep: "fs.grep",
  ls: "fs.ls",
};

const FS_TOOLS = new Set(["read", "write", "edit", "glob", "find", "grep", "ls"]);

/**
 * Evaluate left-to-right capability selectors against a parent ceiling:
 * - `'!*'` clears current set to empty
 * - `'*'` resets current set to `parentCeiling`
 * - `'!x'` removes `x` from current set
 * - `'x'` adds `x` intersected with `parentCeiling` (strictly monotonic non-escalation)
 */
export function evaluateCapabilitySelectors(
  selectors: readonly string[] | undefined,
  parentCeiling: readonly string[],
): string[] {
  const ceiling = new Set(parentCeiling);
  const effective = selectors === undefined ? ["*"] : selectors;
  const current = new Set<string>();

  for (const raw of effective) {
    const token = raw.trim();
    if (!token) {
      continue;
    }
    if (token === "!*") {
      current.clear();
      continue;
    }
    if (token === "*") {
      current.clear();
      for (const item of ceiling) {
        current.add(item);
      }
      continue;
    }
    if (token.startsWith("!")) {
      current.delete(token.slice(1));
      continue;
    }
    if (ceiling.has(token)) {
      current.add(token);
    }
  }

  return [...current];
}

/**
 * Extract explicitly denied items (`!x` excluding `!*`) when evaluating against
 * an open/wildcard root ceiling (such as skills before full enumeration).
 */
export function collectExplicitDenials(selectors: readonly string[] | undefined): string[] {
  if (!selectors) {
    return [];
  }
  const denied = new Set<string>();
  for (const raw of selectors) {
    const token = raw.trim();
    if (token === "!*" || token === "*") {
      denied.clear();
      continue;
    }
    if (token.startsWith("!")) {
      denied.add(token.slice(1));
    } else {
      denied.delete(token);
    }
  }
  return [...denied];
}

/**
 * Compute Python REPL `allowedNamespaces` and `allowedTools` from a role's
 * resolved `allowedTools` and optional namespace selectors / parent ceiling.
 */
export function deriveReplPermissions(
  allowedTools: readonly string[],
  namespaceSelectors?: readonly string[],
  parentNamespaceCeiling?: readonly string[],
): {
  readonly allowedNamespaces: string[];
  readonly allowedReplTools: string[];
} {
  const hasFsTool = allowedTools.some((t) => FS_TOOLS.has(t));
  const hasBash = allowedTools.includes("bash");

  const maxNamespaces: string[] = [...DEFAULT_ORCHESTRATION_NAMESPACES];
  if (hasFsTool) {
    maxNamespaces.unshift("fs");
    if (allowedTools.includes("read")) maxNamespaces.push("media");
  }
  if (hasBash) {
    maxNamespaces.push("sh");
  }

  const effectiveCeiling = parentNamespaceCeiling
    ? maxNamespaces.filter((ns) => parentNamespaceCeiling.includes(ns))
    : maxNamespaces;

  const allowedNamespaces = evaluateCapabilitySelectors(namespaceSelectors, effectiveCeiling);
  const allowedReplToolSet = new Set<string>();

  if (allowedNamespaces.includes("fs")) {
    for (const toolName of allowedTools) {
      const replName = FS_TOOL_TO_REPL[toolName];
      if (replName) {
        allowedReplToolSet.add(replName);
      }
    }
  }
  if (allowedNamespaces.includes("sh") && hasBash) {
    allowedReplToolSet.add("sh.run");
    allowedReplToolSet.add("sh.spawn_bg");
  }
  for (const ns of allowedNamespaces) {
    if (ns !== "fs" && ns !== "sh") {
      allowedReplToolSet.add(`${ns}.*`);
    }
  }

  return {
    allowedNamespaces,
    allowedReplTools: [...allowedReplToolSet],
  };
}
