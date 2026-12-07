export type RoleSource = "project" | "global" | "builtin";

export type SkillSource = "project" | "global";

export type SkillRootKind =
  | "project_pi"
  | "project_agents"
  | "global_pi"
  | "global_agents";

export interface DiscoveredSkillSummary {
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly filePath: string;
  readonly source: SkillSource;
  readonly rootKind: SkillRootKind;
  readonly trusted: boolean;
}

export interface SkillDiscoveryResult {
  readonly skills: readonly DiscoveredSkillSummary[];
  readonly diagnostics: readonly RoleDiagnostic[];
}

export interface RoleParentCeiling {
  readonly tools?: readonly string[];
  readonly skills?: readonly string[];
  readonly extensions?: readonly string[];
  readonly namespaces?: readonly string[];
}

export interface RoleFrontmatter {
  readonly name: string;
  readonly description?: string;
  readonly model?: string;
  readonly readOnly?: boolean;
  readonly tools?: readonly string[];
  readonly skills?: readonly string[];
  readonly extensions?: readonly string[];
  readonly namespaces?: readonly string[];
}

export interface ResolvedRoleProfile {
  readonly name: string;
  readonly description: string;
  readonly source: RoleSource;
  readonly filePath?: string;
  readonly model?: string;
  readonly body: string;
  readonly allowedTools: readonly string[];
  readonly allowedSkills: readonly string[];
  readonly allowedExtensions: readonly string[];
  readonly allowedNamespaces: readonly string[];
  readonly allowedReplTools: readonly string[];
  readonly deniedSkills: readonly string[];
  readonly workspaceReadOnly: boolean;
}

export type RoleDiagnosticCode =
  | "untrusted_project_override"
  | "untrusted_project_skill"
  | "invalid_role_frontmatter";

export interface RoleDiagnostic {
  readonly code: RoleDiagnosticCode;
  readonly message: string;
  readonly filePath: string;
  readonly roleName?: string;
  readonly slug?: string;
}

export interface RoleDiscoveryResult {
  readonly roles: ReadonlyMap<string, ResolvedRoleProfile>;
  readonly diagnostics: readonly RoleDiagnostic[];
}

export interface ResolvedSkill {
  readonly slug: string;
  readonly name?: string;
  readonly description?: string;
  readonly content: string;
  readonly body: string;
  readonly source: SkillSource;
  readonly filePath: string;
}

export interface SkillPipelineStage {
  readonly id: string;
  readonly slug: string;
  readonly skillContent: string;
  readonly prompt?: string;
  readonly source: SkillSource;
  readonly filePath: string;
}

export interface SkillPipelinePlan {
  readonly kind: "pipeline";
  readonly stages: readonly SkillPipelineStage[];
  readonly initialInput: string;
  readonly expandedPrompt: string;
  readonly warnings: readonly RoleDiagnostic[];
}

export interface SkillPromptExpansion {
  readonly kind: "prompt";
  readonly expandedPrompt: string;
  readonly skills: readonly ResolvedSkill[];
  readonly warnings: readonly RoleDiagnostic[];
}

export type ParsedSkillInput = SkillPromptExpansion | SkillPipelinePlan;
