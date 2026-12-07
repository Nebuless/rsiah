import type {
  HostStatusSnapshot,
  HostTaskGraphSnapshot,
} from "@harsi/core";
import type { ResolvedTheme } from "../theme/loader.js";
import type { AutocompleteItem, Component } from "../tui-adapter.js";

export type SlotDisposer = (() => void) & {
  readonly dispose: () => void;
};

export interface SlotRenderContext {
  readonly status: HostStatusSnapshot;
  readonly taskGraph: HostTaskGraphSnapshot;
  readonly theme: ResolvedTheme;
  readonly width: number;
}

export interface FooterSegmentSpec {
  readonly id: string;
  readonly priority?: number;
  readonly align?: "left" | "right";
  render(ctx: SlotRenderContext): string | null | undefined;
}

export interface HeaderPillSpec {
  readonly id: string;
  readonly priority?: number;
  render(ctx: SlotRenderContext): string | null | undefined;
}

export interface ToolRendererContext {
  readonly toolName: string;
  readonly args: unknown;
  readonly result?: unknown;
  readonly isError?: boolean;
  readonly theme: ResolvedTheme;
  readonly width: number;
}

export interface ToolRendererSpec {
  readonly id: string;
  readonly toolName: string;
  readonly priority?: number;
  render(ctx: ToolRendererContext): string[] | Component;
}

export interface SlashCommandContext {
  readonly commandName: string;
  readonly args: string;
  readonly status: HostStatusSnapshot;
}

export interface SlashCommandSpec {
  readonly id?: string;
  readonly name: string;
  readonly description: string;
  readonly priority?: number;
  execute(args: string, ctx: SlashCommandContext): void | Promise<void>;
  getArgumentCompletions?(prefix: string): AutocompleteItem[];
}

interface StoredSlotEntry<T> {
  readonly token: symbol;
  readonly id: string;
  readonly priority: number;
  readonly spec: T;
}

function compareEntries<T>(a: StoredSlotEntry<T>, b: StoredSlotEntry<T>): number {
  if (a.priority !== b.priority) {
    return a.priority - b.priority;
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Deterministic extension-slot registry for header pills, footer segments,
 * custom tool renderers, and slash commands. Entries are ordered by `(priority, id)`
 * and every registration returns a clean disposer handle.
 */
export class TuiSlotRegistry {
  private readonly footerSegments = new Map<string, StoredSlotEntry<FooterSegmentSpec>>();
  private readonly headerPills = new Map<string, StoredSlotEntry<HeaderPillSpec>>();
  private readonly toolRenderers = new Map<string, StoredSlotEntry<ToolRendererSpec>>();
  private readonly slashCommands = new Map<string, StoredSlotEntry<SlashCommandSpec>>();
  private readonly listeners = new Set<() => void>();

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }

  private registerInto<T>(
    bucket: Map<string, StoredSlotEntry<T>>,
    id: string,
    priority: number | undefined,
    spec: T,
  ): SlotDisposer {
    const token = Symbol(id);
    bucket.set(id, {
      token,
      id,
      priority: priority ?? 0,
      spec,
    });
    this.notify();

    let disposed = false;
    const dispose = (): void => {
      if (disposed) {
        return;
      }
      disposed = true;
      const existing = bucket.get(id);
      if (existing && existing.token === token) {
        bucket.delete(id);
        this.notify();
      }
    };

    return Object.assign(() => dispose(), { dispose });
  }

  registerFooterSegment(segment: FooterSegmentSpec): SlotDisposer {
    return this.registerInto(
      this.footerSegments,
      segment.id,
      segment.priority,
      segment,
    );
  }

  registerHeaderPill(pill: HeaderPillSpec): SlotDisposer {
    return this.registerInto(this.headerPills, pill.id, pill.priority, pill);
  }

  registerToolRenderer(renderer: ToolRendererSpec): SlotDisposer {
    return this.registerInto(
      this.toolRenderers,
      renderer.id,
      renderer.priority,
      renderer,
    );
  }

  registerSlashCommand(command: SlashCommandSpec): SlotDisposer {
    const id = command.id ?? command.name;
    return this.registerInto(this.slashCommands, id, command.priority, command);
  }

  getFooterSegments(): readonly FooterSegmentSpec[] {
    return [...this.footerSegments.values()]
      .sort(compareEntries)
      .map((entry) => entry.spec);
  }

  getHeaderPills(): readonly HeaderPillSpec[] {
    return [...this.headerPills.values()]
      .sort(compareEntries)
      .map((entry) => entry.spec);
  }

  getToolRenderers(toolName?: string): readonly ToolRendererSpec[] {
    const sorted = [...this.toolRenderers.values()]
      .sort(compareEntries)
      .map((entry) => entry.spec);
    if (toolName === undefined) {
      return sorted;
    }
    return sorted.filter((spec) => spec.toolName === toolName);
  }

  getToolRenderer(toolName: string): ToolRendererSpec | undefined {
    return this.getToolRenderers(toolName)[0];
  }

  findToolRenderer(toolName: string): ToolRendererSpec | undefined {
    return this.getToolRenderer(toolName);
  }

  getSlashCommands(): readonly SlashCommandSpec[] {
    return [...this.slashCommands.values()]
      .sort(compareEntries)
      .map((entry) => entry.spec);
  }

  getSlashCommand(name: string): SlashCommandSpec | undefined {
    const normalized = name.startsWith("/") ? name.slice(1) : name;
    return this.getSlashCommands().find((cmd) => {
      const cmdNormalized = cmd.name.startsWith("/") ? cmd.name.slice(1) : cmd.name;
      return cmdNormalized === normalized;
    });
  }

  clear(): void {
    this.footerSegments.clear();
    this.headerPills.clear();
    this.toolRenderers.clear();
    this.slashCommands.clear();
    this.notify();
  }
}
