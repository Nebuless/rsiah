import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { createDebouncedFileWatcher } from "../utils/debounced-file-watcher.js";
import {
  piMatchesKey,
  type KeyId,
} from "../tui-adapter.js";
import {
  DEFAULT_KEYMAP_DEFINITIONS,
  HARSI_KEY_ACTIONS,
  type HarsiKeyAction,
  type KeyScope,
} from "./defaults.js";

export const DEFAULT_KEYMAP_DEBOUNCE_MS = 200;

export interface ResolvedKeybinding {
  readonly action: HarsiKeyAction;
  readonly keys: readonly KeyId[];
  readonly scope: KeyScope;
  readonly scopes: readonly KeyScope[];
  readonly description: string;
}

export interface KeymapConflict {
  readonly scope: KeyScope;
  readonly key: string;
  readonly actions: readonly HarsiKeyAction[];
  readonly message: string;
}

export type KeymapBindings = Readonly<Record<HarsiKeyAction, ResolvedKeybinding>>;

export interface KeymapLoadResult {
  readonly bindings: KeymapBindings;
  readonly source: "default" | "file" | "fallback";
  readonly filePath: string;
  readonly conflicts: readonly KeymapConflict[];
  readonly diagnostics: readonly string[];
}

export interface KeymapWatcher {
  readonly filePath: string;
  reloadNow(): KeymapLoadResult;
  stop(): void;
}

export interface KeymapWatcherOptions {
  readonly debounceMs?: number;
  readonly onError?: (error: Error) => void;
}

const VALID_MODIFIERS = new Set(["ctrl", "shift", "alt", "super"]);
const KNOWN_ACTION_SET = new Set<string>(HARSI_KEY_ACTIONS);
const SPECIAL_KEY_NAMES = new Map<string, string>([
  ["esc", "escape"],
  ["escape", "escape"],
  ["return", "enter"],
  ["enter", "enter"],
  ["tab", "tab"],
  ["space", "space"],
  ["backspace", "backspace"],
  ["delete", "delete"],
  ["insert", "insert"],
  ["clear", "clear"],
  ["home", "home"],
  ["end", "end"],
  ["pageup", "pageUp"],
  ["pagedown", "pageDown"],
  ["up", "up"],
  ["down", "down"],
  ["left", "left"],
  ["right", "right"],
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Normalize a key string (e.g. `"Ctrl+K"`, `"esc"`, `"shift + tab"`) to
 * canonical `pi-tui` `KeyId` form and validate its structure.
 */
export function normalizeKeyId(rawKey: string): KeyId | null {
  const cleaned = rawKey.trim();
  if (cleaned.length === 0) {
    return null;
  }
  const parts = cleaned.split("+").map((part) => part.trim());
  if (parts.some((p) => p.length === 0)) {
    // Allow literal "+" key or "ctrl++" if trailing empty from split
    if (cleaned === "+" || cleaned.toLowerCase().endsWith("++")) {
      const prefixParts = cleaned
        .slice(0, -1)
        .split("+")
        .map((p) => p.trim())
        .filter((p) => p.length > 0);
      const mods = new Set<string>();
      for (const mod of prefixParts) {
        const lowerMod = mod.toLowerCase();
        if (!VALID_MODIFIERS.has(lowerMod) || mods.has(lowerMod)) {
          return null;
        }
        mods.add(lowerMod);
      }
      const ordered = (["ctrl", "shift", "alt", "super"] as const).filter((m) =>
        mods.has(m),
      );
      return (ordered.length > 0
        ? `${ordered.join("+")}++`
        : "+") as KeyId;
    }
    return null;
  }

  const baseRaw = parts[parts.length - 1];
  if (baseRaw === undefined) {
    return null;
  }
  const modParts = parts.slice(0, -1);
  const mods = new Set<string>();
  for (const mod of modParts) {
    const lowerMod = mod.toLowerCase();
    if (!VALID_MODIFIERS.has(lowerMod) || mods.has(lowerMod)) {
      return null;
    }
    mods.add(lowerMod);
  }

  const lowerBase = baseRaw.toLowerCase();
  let normalizedBase: string;
  const special = SPECIAL_KEY_NAMES.get(lowerBase);
  if (special !== undefined) {
    normalizedBase = special;
  } else if (/^f([1-9]|1[0-2])$/.test(lowerBase)) {
    normalizedBase = lowerBase;
  } else if (baseRaw.length === 1) {
    normalizedBase = lowerBase;
  } else {
    return null;
  }

  const orderedMods = (["ctrl", "shift", "alt", "super"] as const).filter((m) =>
    mods.has(m),
  );
  return (orderedMods.length > 0
    ? `${orderedMods.join("+")}+${normalizedBase}`
    : normalizedBase) as KeyId;
}

/**
 * Canonical comparison key for conflict detection (e.g. `"esc"` === `"escape"`).
 */
function canonicalConflictKey(keyId: KeyId): string {
  return normalizeKeyId(keyId) ?? keyId.toLowerCase();
}

export function resolveKeymapFilePath(piHome: string): string {
  return path.join(piHome, "harness", "tui", "keybindings.json");
}

export function createDefaultKeymapBindings(): KeymapBindings {
  const result = {} as Record<HarsiKeyAction, ResolvedKeybinding>;
  for (const action of HARSI_KEY_ACTIONS) {
    const def = DEFAULT_KEYMAP_DEFINITIONS[action];
    result[action] = {
      action,
      keys: [...def.defaultKeys],
      scope: def.scope,
      scopes: [...def.scopes],
      description: def.description,
    };
  }
  return result;
}

/**
 * Detect conflicts where two or more distinct actions share the same normalized
 * key within the same scope.
 */
export function detectKeymapConflicts(
  bindings: KeymapBindings | readonly ResolvedKeybinding[],
): readonly KeymapConflict[] {
  const list: readonly ResolvedKeybinding[] = Array.isArray(bindings)
    ? bindings
    : Object.values(bindings);

  const byScopeAndKey = new Map<string, { scope: KeyScope; key: string; actions: HarsiKeyAction[] }>();

  for (const binding of list) {
    for (const scope of binding.scopes) {
      for (const keyId of binding.keys) {
        const canonicalKey = canonicalConflictKey(keyId);
        const bucketId = `${scope}::${canonicalKey}`;
        let entry = byScopeAndKey.get(bucketId);
        if (!entry) {
          entry = { scope, key: canonicalKey, actions: [] };
          byScopeAndKey.set(bucketId, entry);
        }
        if (!entry.actions.includes(binding.action)) {
          entry.actions.push(binding.action);
        }
      }
    }
  }

  const conflicts: KeymapConflict[] = [];
  for (const entry of byScopeAndKey.values()) {
    if (entry.actions.length > 1) {
      const sortedActions = [...entry.actions].sort();
      conflicts.push({
        scope: entry.scope,
        key: entry.key,
        actions: sortedActions,
        message: `Keybinding conflict in scope "${entry.scope}": "${entry.key}" bound to ${sortedActions.join(", ")}`,
      });
    }
  }

  conflicts.sort((a, b) => {
    if (a.scope !== b.scope) {
      return a.scope < b.scope ? -1 : 1;
    }
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  });

  return conflicts;
}

/**
 * Match raw terminal input data against a single `KeyId`, array of `KeyId`s,
 * or raw binding string using `@earendil-works/pi-tui`'s `matchesKey`.
 */
export function matchesKey(
  input: string,
  binding: KeyId | readonly KeyId[] | string,
): boolean {
  const candidates = Array.isArray(binding) ? binding : [binding];
  for (const candidate of candidates) {
    if (typeof candidate !== "string") {
      continue;
    }
    const normalized = normalizeKeyId(candidate);
    if (!normalized) {
      continue;
    }
    if (piMatchesKey(input, normalized)) {
      return true;
    }
  }
  return false;
}

/**
 * Resolve raw terminal input to the first matching `HarsiKeyAction` in `scope`.
 * Checks scope-specific bindings first, then falls back to `"global"` bindings.
 */
export function resolveAction(
  input: string,
  scope: KeyScope,
  keymap: KeymapLoadResult | KeymapBindings,
): HarsiKeyAction | null {
  const bindings: KeymapBindings =
    "bindings" in keymap && "source" in keymap
      ? keymap.bindings
      : (keymap as KeymapBindings);

  const orderedScopes: readonly KeyScope[] =
    scope === "global" ? ["global"] : [scope, "global"];

  for (const candidateScope of orderedScopes) {
    for (const action of HARSI_KEY_ACTIONS) {
      const entry = bindings[action];
      if (!entry.scopes.includes(candidateScope)) {
        continue;
      }
      if (matchesKey(input, entry.keys)) {
        return action;
      }
    }
  }

  return null;
}

function extractRawBindingMap(
  parsed: unknown,
  fileLabel: string,
  diagnostics: string[],
): Record<string, unknown> | null {
  if (!isPlainObject(parsed)) {
    diagnostics.push(`${fileLabel}: root value must be a JSON object`);
    return null;
  }
  if (parsed.bindings !== undefined) {
    if (!isPlainObject(parsed.bindings)) {
      diagnostics.push(`${fileLabel}: "bindings" must be an object`);
      return null;
    }
    return parsed.bindings;
  }
  return parsed;
}

/**
 * Load `<piHome>/harness/tui/keybindings.json`, apply user overrides on top
 * of Section 4.2 defaults, and report invalid entries or same-scope conflicts
 * as non-blocking diagnostics.
 */
export function loadKeymap(piHome: string): KeymapLoadResult {
  const filePath = resolveKeymapFilePath(piHome);
  const defaults = createDefaultKeymapBindings();

  if (!existsSync(filePath)) {
    return {
      bindings: defaults,
      source: "default",
      filePath,
      conflicts: [],
      diagnostics: [],
    };
  }

  let rawText: string;
  try {
    rawText = readFileSync(filePath, "utf8");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      bindings: defaults,
      source: "fallback",
      filePath,
      conflicts: [],
      diagnostics: [`${filePath}: unable to read keybindings (${message})`],
    };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      bindings: defaults,
      source: "fallback",
      filePath,
      conflicts: [],
      diagnostics: [`${filePath}: invalid JSON (${message})`],
    };
  }

  const diagnostics: string[] = [];
  const rawMap = extractRawBindingMap(parsedJson, filePath, diagnostics);
  if (!rawMap) {
    return {
      bindings: defaults,
      source: "fallback",
      filePath,
      conflicts: [],
      diagnostics,
    };
  }

  const mutableBindings: Record<HarsiKeyAction, ResolvedKeybinding> = {
    ...defaults,
  };

  for (const [actionKey, rawKeys] of Object.entries(rawMap)) {
    if (actionKey === "$schema") {
      continue;
    }
    if (!KNOWN_ACTION_SET.has(actionKey)) {
      diagnostics.push(`${filePath}: unknown keybinding action "${actionKey}"`);
      continue;
    }
    const action = actionKey as HarsiKeyAction;
    const keyList = Array.isArray(rawKeys)
      ? rawKeys
      : typeof rawKeys === "string"
        ? [rawKeys]
        : null;

    if (keyList === null) {
      diagnostics.push(
        `${filePath}: binding for "${action}" must be a key string or string[]`,
      );
      continue;
    }

    const normalizedKeys: KeyId[] = [];
    let validEntry = true;
    for (const item of keyList) {
      if (typeof item !== "string") {
        diagnostics.push(
          `${filePath}: binding entry for "${action}" must be a string`,
        );
        validEntry = false;
        break;
      }
      const norm = normalizeKeyId(item);
      if (!norm) {
        diagnostics.push(
          `${filePath}: invalid key "${item}" for action "${action}"`,
        );
        validEntry = false;
        break;
      }
      normalizedKeys.push(norm);
    }

    if (validEntry) {
      const base = defaults[action];
      mutableBindings[action] = {
        ...base,
        keys: normalizedKeys,
      };
    }
  }

  const conflicts = detectKeymapConflicts(mutableBindings);
  for (const conflict of conflicts) {
    diagnostics.push(conflict.message);
  }

  return {
    bindings: mutableBindings,
    source: diagnostics.length > 0 ? "fallback" : "file",
    filePath,
    conflicts,
    diagnostics,
  };
}

/**
 * Watch `<piHome>/harness/tui/keybindings.json` with 200 ms debounce and reload
 * on change.
 */
export function createKeymapWatcher(
  piHome: string,
  onReload: (result: KeymapLoadResult) => void,
  options: KeymapWatcherOptions = {},
): KeymapWatcher {
  const filePath = resolveKeymapFilePath(piHome);
  const debounceMs = options.debounceMs ?? DEFAULT_KEYMAP_DEBOUNCE_MS;
  const watcher = createDebouncedFileWatcher(
    filePath,
    () => {
      onReload(loadKeymap(piHome));
    },
    {
      debounceMs,
      ...(options.onError ? { onError: options.onError } : {}),
    },
  );

  return {
    filePath,
    reloadNow(): KeymapLoadResult {
      const result = loadKeymap(piHome);
      onReload(result);
      return result;
    },
    stop(): void {
      watcher.stop();
    },
  };
}

/**
 * Stateful keymap holder managing loaded keybindings, conflict diagnostics,
 * and optional hot-reload file watching.
 */
export class KeymapManager {
  private current: KeymapLoadResult;
  private watcher: KeymapWatcher | undefined;
  private readonly listeners = new Set<(result: KeymapLoadResult) => void>();

  constructor(private readonly piHome: string) {
    this.current = loadKeymap(piHome);
  }

  get result(): KeymapLoadResult {
    return this.current;
  }

  get bindings(): KeymapBindings {
    return this.current.bindings;
  }

  get conflicts(): readonly KeymapConflict[] {
    return this.current.conflicts;
  }

  get diagnostics(): readonly string[] {
    return this.current.diagnostics;
  }

  resolveAction(input: string, scope: KeyScope): HarsiKeyAction | null {
    return resolveAction(input, scope, this.current);
  }

  onReload(listener: (result: KeymapLoadResult) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  reload(): KeymapLoadResult {
    const next = loadKeymap(this.piHome);
    this.applyResult(next);
    return next;
  }

  startWatching(debounceMs = DEFAULT_KEYMAP_DEBOUNCE_MS): void {
    if (this.watcher) {
      return;
    }
    this.watcher = createKeymapWatcher(
      this.piHome,
      (result) => this.applyResult(result),
      { debounceMs },
    );
  }

  stopWatching(): void {
    this.watcher?.stop();
    this.watcher = undefined;
  }

  private applyResult(result: KeymapLoadResult): void {
    this.current = result;
    for (const listener of this.listeners) {
      listener(result);
    }
  }
}
