import {
  type Context,
  type ConversationId,
  defineExtension,
  defineTool,
  type Extension,
  hook,
  type JsonValue,
  obj,
  str,
  ToolTask,
} from "@harsi/core";
import { discoverRoles, resolveRole } from "./discovery.js";
import { evaluateCapabilitySelectors } from "./selectors.js";
import { expandSkillPrompt } from "./skill-parser.js";
import type {
  ParsedSkillInput,
  ResolvedRoleProfile,
  RoleDiagnostic,
  RoleParentCeiling,
} from "./types.js";

export interface ReplSupervisorLike {
  configure(patch: {
    readonly allowedNamespaces?: readonly string[] | null;
    readonly allowedTools?: readonly string[] | null;
    readonly readOnly?: boolean;
  }): Promise<void>;
}

export interface ReplControllerLike {
  getSupervisor(conversationId: ConversationId | string): ReplSupervisorLike;
  hasSupervisor?: (conversationId: ConversationId | string) => boolean;
}

export interface RolesResolverOptions {
  readonly piHome: string;
  readonly repoDir?: string;
  readonly agentsHome?: string;
  readonly defaultRole?: string;
  readonly parentCeiling?: RoleParentCeiling;
  readonly lockCeilingToInitialRole?: boolean;
  readonly repl?: ReplControllerLike;
  readonly onRoleChanged?: (
    conversationId: string,
    role: ResolvedRoleProfile,
  ) => void | Promise<void>;
}

export interface RolesResolverController {
  readonly extension: Extension;
  readonly getActiveRole: (conversationId: ConversationId | string) => Promise<ResolvedRoleProfile>;
  readonly setActiveRole: (
    conversationId: ConversationId | string,
    roleName: string,
  ) => Promise<ResolvedRoleProfile>;
  readonly setConversationRole: (
    conversationId: ConversationId | string,
    role: ResolvedRoleProfile,
  ) => void;
  readonly listRoles: () => Promise<readonly ResolvedRoleProfile[]>;
  readonly inspectRole: (name: string) => Promise<ResolvedRoleProfile>;
  readonly expandPrompt: (
    conversationId: ConversationId | string,
    rawInput: string,
  ) => Promise<ParsedSkillInput>;
  readonly getDiagnostics: () => Promise<readonly RoleDiagnostic[]>;
  readonly getReplConfigForRole: (role: ResolvedRoleProfile) => {
    readonly role: string;
    readonly roleBody: string;
    readonly allowedNamespaces: readonly string[];
    readonly allowedTools: readonly string[];
    readonly readOnly: boolean;
  };
}

const HOST_CODING_TOOLS = new Set([
  "read",
  "write",
  "edit",
  "bash",
  "glob",
  "find",
  "grep",
  "ls",
]);

const ALWAYS_ALLOWED_TOOLS = new Set([
  "roles.list",
  "roles.inspect",
  "roles.use",
  "tool_search",
  "workflow_result",
]);

function roleToSummary(role: ResolvedRoleProfile): Record<string, JsonValue> {
  return {
    name: role.name,
    description: role.description,
    source: role.source,
    ...(role.filePath !== undefined ? { filePath: role.filePath } : {}),
    ...(role.model !== undefined ? { model: role.model } : {}),
    workspaceReadOnly: role.workspaceReadOnly,
    allowedTools: [...role.allowedTools],
    allowedSkills: [...role.allowedSkills],
    allowedExtensions: [...role.allowedExtensions],
    allowedNamespaces: [...role.allowedNamespaces],
  };
}

function intersectCeiling(
  a: RoleParentCeiling | undefined,
  b: ResolvedRoleProfile,
): RoleParentCeiling {
  const tools = a?.tools
    ? b.allowedTools.filter((t) => a.tools!.includes(t))
    : [...b.allowedTools];
  const namespaces = a?.namespaces
    ? b.allowedNamespaces.filter((ns) => a.namespaces!.includes(ns))
    : [...b.allowedNamespaces];
  const skills =
    a?.skills !== undefined
      ? evaluateCapabilitySelectors(b.allowedSkills, a.skills)
      : b.allowedSkills.includes("*")
        ? undefined
        : [...b.allowedSkills];
  const extensions =
    a?.extensions !== undefined
      ? evaluateCapabilitySelectors(b.allowedExtensions, a.extensions)
      : b.allowedExtensions.includes("*")
        ? undefined
        : [...b.allowedExtensions];

  return {
    tools,
    namespaces,
    ...(skills !== undefined ? { skills } : {}),
    ...(extensions !== undefined ? { extensions } : {}),
  };
}

/**
 * Create the `RolesResolver` extension enforcing role capability ceilings across:
 * 1. Pi Durable `ToolTask` (`beforeTool` hook),
 * 2. Python REPL `allowedNamespaces` / `allowedTools`, and
 * 3. OS sandbox `readOnly` mounts.
 */
export function createRolesResolver(
  options: RolesResolverOptions,
): RolesResolverController {
  const defaultRoleName = options.defaultRole ?? "developer";
  const activeRoles = new Map<string, ResolvedRoleProfile>();
  const conversationCeilings = new Map<string, RoleParentCeiling>();

  const discoverOptions = (ceiling?: RoleParentCeiling) => ({
    piHome: options.piHome,
    ...(options.repoDir !== undefined ? { repoDir: options.repoDir } : {}),
    ...(ceiling !== undefined
      ? { parentCeiling: ceiling }
      : options.parentCeiling !== undefined
        ? { parentCeiling: options.parentCeiling }
        : {}),
  });

  const syncReplSupervisor = async (
    convKey: string,
    role: ResolvedRoleProfile,
  ): Promise<void> => {
    if (!options.repl) {
      return;
    }
    const sup = options.repl.getSupervisor(convKey);
    await sup.configure({
      allowedNamespaces: role.allowedNamespaces,
      allowedTools: role.allowedReplTools,
      readOnly: role.workspaceReadOnly,
    });
  };

  const getActiveRole = async (
    conversationId: ConversationId | string,
  ): Promise<ResolvedRoleProfile> => {
    const key = String(conversationId);
    const existing = activeRoles.get(key);
    if (existing) {
      return existing;
    }
    const resolved = await resolveRole(defaultRoleName, discoverOptions());
    activeRoles.set(key, resolved.role);
    if (options.lockCeilingToInitialRole) {
      conversationCeilings.set(
        key,
        intersectCeiling(options.parentCeiling, resolved.role),
      );
    } else if (options.parentCeiling) {
      conversationCeilings.set(key, options.parentCeiling);
    }
    return resolved.role;
  };

  const setActiveRole = async (
    conversationId: ConversationId | string,
    roleName: string,
  ): Promise<ResolvedRoleProfile> => {
    const key = String(conversationId);
    await getActiveRole(key);
    const ceiling = conversationCeilings.get(key) ?? options.parentCeiling;
    const resolved = await resolveRole(roleName, discoverOptions(ceiling));
    activeRoles.set(key, resolved.role);
    await syncReplSupervisor(key, resolved.role);
    if (options.onRoleChanged) {
      await options.onRoleChanged(key, resolved.role);
    }
    return resolved.role;
  };

  const listRolesTool = defineTool({
    name: "roles.list",
    description: "List available Markdown and built-in role profiles.",
    parameters: obj({}),
    callers: ["tools"],
    execute: async () => {
      const discovery = await discoverRoles(discoverOptions());
      const items = [...discovery.roles.values()].map(roleToSummary);
      return {
        output: [{ type: "text", text: JSON.stringify(items) }],
        details: { roles: items },
      };
    },
  });

  const inspectRoleTool = defineTool({
    name: "roles.inspect",
    description: "Inspect a resolved role profile and its capability ceilings.",
    parameters: obj({ name: str({ minLength: 1 }) }),
    callers: ["tools"],
    execute: async (args) => {
      const resolved = await resolveRole(args.name, discoverOptions());
      const summary = roleToSummary(resolved.role);
      return {
        output: [{ type: "text", text: JSON.stringify(summary) }],
        details: { ...summary, body: resolved.role.body },
      };
    },
  });

  const useRoleTool = defineTool({
    name: "roles.use",
    description: "Switch the active role for the current conversation within its ceiling.",
    parameters: obj({ name: str({ minLength: 1 }) }),
    callers: ["tools"],
    execute: async (args, api) => {
      const updated = await setActiveRole(api.conversationId, args.name);
      const summary = roleToSummary(updated);
      return {
        output: [{ type: "text", text: JSON.stringify(summary) }],
        details: summary,
      };
    },
  });

  const roleGuardHook = hook(ToolTask, {
    beforeTool: async (call, api, _context: Context) => {
      const role = await getActiveRole(api.conversationId);

      if (call.name === "repl_exec") {
        await syncReplSupervisor(String(api.conversationId), role);
        return undefined;
      }

      if (ALWAYS_ALLOWED_TOOLS.has(call.name)) {
        return undefined;
      }

      const effectiveToolName = call.name === "sh_exec" ? "bash" : call.name;
      if (HOST_CODING_TOOLS.has(effectiveToolName)) {
        if (!role.allowedTools.includes(effectiveToolName)) {
          return {
            block: `Tool '${effectiveToolName}' is not permitted for role '${role.name}'.`,
          };
        }
        return undefined;
      }

      // Dotted RPC-style tools (`ns.fn`) check namespace + repl tool rules
      if (call.name.includes(".")) {
        const ns = call.name.split(".", 1)[0] ?? "";
        if (!role.allowedNamespaces.includes(ns)) {
          return {
            block: `Namespace '${ns}' is not permitted for role '${role.name}'.`,
          };
        }
        if (
          !role.allowedReplTools.includes(call.name) &&
          !role.allowedReplTools.includes(`${ns}.*`)
        ) {
          return {
            block: `Tool '${call.name}' is not permitted for role '${role.name}'.`,
          };
        }
        return undefined;
      }

      // Any other registered host/extension tool checks against allowedTools
      if (!role.allowedTools.includes(call.name)) {
        return {
          block: `Tool '${call.name}' is not permitted for role '${role.name}'.`,
        };
      }
      return undefined;
    },
  });

  const extension = defineExtension({
    name: "harsi-roles-resolver",
    tools: [listRolesTool, inspectRoleTool, useRoleTool],
    hooks: [roleGuardHook],
  });

  return {
    extension,
    getActiveRole,
    setActiveRole,
    setConversationRole: (conversationId, role) => {
      activeRoles.set(String(conversationId), role);
    },
    listRoles: async () => {
      const discovery = await discoverRoles(discoverOptions());
      return [...discovery.roles.values()];
    },
    inspectRole: async (name: string) => {
      const resolved = await resolveRole(name, discoverOptions());
      return resolved.role;
    },
    expandPrompt: async (conversationId, rawInput) => {
      const role = await getActiveRole(conversationId);
      return expandSkillPrompt(rawInput, {
        piHome: options.piHome,
        ...(options.repoDir !== undefined ? { repoDir: options.repoDir } : {}),
        ...(options.agentsHome !== undefined ? { agentsHome: options.agentsHome } : {}),
        role,
      });
    },
    getDiagnostics: async () => {
      const discovery = await discoverRoles(discoverOptions());
      return discovery.diagnostics;
    },
    getReplConfigForRole: (role) => ({
      role: role.name,
      roleBody: role.body,
      allowedNamespaces: role.allowedNamespaces,
      allowedTools: role.allowedReplTools,
      readOnly: role.workspaceReadOnly,
    }),
  };
}
