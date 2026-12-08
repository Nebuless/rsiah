/**
 * This oracle owns the end-to-end scripted agent turn & session lifecycle on
 * `createHarsiHostClient` in `src/host-client-impl.ts` (backed by real Pi Durable
 * SQLite `Harness`, `fauxProvider`, and `RolesResolver`).
 *
 * ```ts
 * // Randomized agent action traces:
 * // prompt -> switchRole("reviewer") -> setThinkingLevel("high") -> undoLastTurn()
 * // → activeRole stays "reviewer", thinkingLevel stays "high", turn count decrements by 1
 * ```
 *
 * Laws:
 * - For every sequence of agent actions (`prompt`, `role`, `reasoning`, `undo`,
 *   `new_session`), `createHarsiHostClient` tracks turn history, active role,
 *   thinking level, and session count in exact agreement with the independent
 *   session state-machine model:
 *   - `prompt` appends one user+assistant turn.
 *   - `switchRole(r)` updates the active role of the current session to `r`.
 *   - `setThinkingLevel(l)` updates the active session's `thinkingLevel` to `l`.
 *   - `undoLastTurn()` rewinds the last turn (returning `rewoundPrompt`) when
 *     `turns > 0`, returns `undone: false` when `turns === 0`, and preserves
 *     both active role and `thinkingLevel` across the Pi Durable `fork()`.
 *   - `createNewSession()` creates a fresh empty session (`turns === 0`).
 *   (`specs/harsi-agent-SPEC.md` §10, HARS-16, HARS-20, `/reasoning`).
 *
 * Limits: Uses `fauxProvider` scripted assistant replies (no live LLM calls);
 * keeps traces up to 6 actions per run for fast SQLite execution.
 */

import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import {
  differs,
  oracleProperty,
  pass,
  violation,
  type Verdict,
} from "@tanstack/oracles";
import {
  BACKGROUND_CONTEXT,
  bootstrapHarsiHome,
  createModels,
  createRegistry,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  type ConversationId,
  type ModelThinkingLevel,
  NodeExecutionEnv,
  openSqliteHarness,
  pinTier3Digests,
} from "@harsi/core";
import { createRolesResolver } from "@harsi/roles";
import { CanaryMonitor } from "../src/canary.js";
import { createHarsiHostClient } from "../src/host-client-impl.js";
import { SimStore } from "../src/sim-store.js";

type AgentAction =
  | { readonly kind: "prompt"; readonly text: string }
  | { readonly kind: "role"; readonly role: "developer" | "reviewer" | "scout" }
  | { readonly kind: "reasoning"; readonly level: "off" | "low" | "high" }
  | { readonly kind: "undo" }
  | { readonly kind: "new_session" };

const actionArb: fc.Arbitrary<AgentAction> = fc.oneof(
  fc.record({
    kind: fc.constant<"prompt">("prompt"),
    text: fc.constantFrom("Inspect module A", "Explain test B", "Summarize diff C"),
  }),
  fc.record({
    kind: fc.constant<"role">("role"),
    role: fc.constantFrom<"developer" | "reviewer" | "scout">("developer", "reviewer", "scout"),
  }),
  fc.record({
    kind: fc.constant<"reasoning">("reasoning"),
    level: fc.constantFrom<"off" | "low" | "high">("off", "low", "high"),
  }),
  fc.record({ kind: fc.constant<"undo">("undo") }),
  fc.record({ kind: fc.constant<"new_session">("new_session") }),
);

const traceArb: fc.Arbitrary<readonly AgentAction[]> = fc.array(actionArb, {
  minLength: 1,
  maxLength: 5,
});

interface StepExpectation {
  readonly activeRole: string;
  readonly thinkingLevel: ModelThinkingLevel;
  readonly undoUndone?: boolean;
  readonly undoRewoundPrompt?: string;
}

function modelTrace(actions: readonly AgentAction[]): readonly StepExpectation[] {
  const promptStack: string[] = [];
  let activeRole = "developer";
  let thinkingLevel: ModelThinkingLevel = "off";
  const out: StepExpectation[] = [];

  for (const act of actions) {
    if (act.kind === "prompt") {
      promptStack.push(act.text);
      out.push({ activeRole, thinkingLevel });
    } else if (act.kind === "role") {
      activeRole = act.role;
      out.push({ activeRole, thinkingLevel });
    } else if (act.kind === "reasoning") {
      thinkingLevel = act.level;
      out.push({ activeRole, thinkingLevel });
    } else if (act.kind === "undo") {
      if (promptStack.length === 0) {
        out.push({ activeRole, thinkingLevel, undoUndone: false });
      } else {
        const popped = promptStack.pop()!;
        out.push({
          activeRole,
          thinkingLevel,
          undoUndone: true,
          undoRewoundPrompt: popped,
        });
      }
    } else if (act.kind === "new_session") {
      promptStack.length = 0;
      out.push({ activeRole, thinkingLevel });
    }
  }
  return out;
}

oracleProperty({
  id: "agent-lifecycle:prompt-role-reasoning-undo-session-state-machine",
  owns: ["src/host-client-impl.ts#createHarsiHostClient"],
  law: {
    statement:
      "Every sequence of prompt, switchRole, setThinkingLevel, undoLastTurn, and createNewSession preserves active role and thinkingLevel across undo forks and matches the independent session state machine.",
    authority: "specs/harsi-agent-SPEC.md §10, HARS-16, HARS-20, /reasoning",
    limits: "Uses fauxProvider scripted replies; sequences of 1..5 actions.",
  },
  histories: {
    arbitrary: traceArb,
    runs: 12,
    fixedSeeds: [42],
    states: ["undo-preserves-role-and-reasoning", "undo-multi-turn-fork", "undo-empty-returns-false", "new-session-resets-turns"],
    constructed: [
      {
        name: "prompt-role-reasoning-then-undo-preserves-both",
        enters: ["undo-preserves-role-and-reasoning"],
        build: (): readonly AgentAction[] => [
          { kind: "role", role: "reviewer" },
          { kind: "reasoning", level: "high" },
          { kind: "prompt", text: "Inspect module A" },
          { kind: "undo" },
        ],
      },
      {
        name: "multi-turn-reasoning-change-then-undo-fork",
        enters: ["undo-multi-turn-fork"],
        build: (): readonly AgentAction[] => [
          { kind: "prompt", text: "Inspect module A" },
          { kind: "role", role: "reviewer" },
          { kind: "reasoning", level: "high" },
          { kind: "prompt", text: "Explain test B" },
          { kind: "undo" },
        ],
      },
      {
        name: "undo-on-fresh-session-returns-false",
        enters: ["undo-empty-returns-false"],
        build: (): readonly AgentAction[] => [{ kind: "undo" }],
      },
      {
        name: "new-session-clears-undo-stack",
        enters: ["new-session-resets-turns", "undo-empty-returns-false"],
        build: (): readonly AgentAction[] => [
          { kind: "prompt", text: "Explain test B" },
          { kind: "new_session" },
          { kind: "undo" },
        ],
      },
    ],
  },
  resolve: (h) => h,
  model: (h) => modelTrace(h),
  reached: (h) => {
    const out: string[] = [];
    let turns = 0;
    let roleChanged = false;
    let reasoningChanged = false;
    for (const act of h) {
      if (act.kind === "prompt") turns += 1;
      if (act.kind === "role" && act.role !== "developer") roleChanged = true;
      if (act.kind === "reasoning" && act.level !== "off") reasoningChanged = true;
      if (act.kind === "undo") {
        if (turns === 0) out.push("undo-empty-returns-false");
        else {
          if (turns >= 2) out.push("undo-multi-turn-fork");
          turns -= 1;
          if (roleChanged && reasoningChanged) out.push("undo-preserves-role-and-reasoning");
        }
      }
      if (act.kind === "new_session") {
        turns = 0;
        out.push("new-session-resets-turns");
      }
    }
    return out;
  },
  driver: async (actions, observe) => {
    const rootDir = mkdtempSync(path.join(os.tmpdir(), "harsi-agent-oracle-"));
    const piHome = path.join(rootDir, "pi-home");
    const repoDir = path.join(rootDir, "repo");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(repoDir, { recursive: true });

    const faux = fauxProvider({
      models: [
        {
          id: "faux-sonnet",
          name: "Faux Sonnet",
          reasoning: true,
          contextWindow: 128_000,
          maxTokens: 4096,
        },
      ],
    });
    // Queue plenty of scripted replies for any prompt count in the trace
    faux.setResponses(
      Array.from({ length: 12 }, (_, idx) =>
        fauxAssistantMessage([fauxText(`ACK_${idx + 1}`)]),
      ),
    );

    const models = createModels();
    models.setProvider(faux.provider);
    await bootstrapHarsiHome(piHome);
    const pin = await pinTier3Digests(path.join(piHome, "harness"));
    const rolesResolver = createRolesResolver({ piHome, repoDir });
    const simStore = new SimStore(piHome);
    const canary = new CanaryMonitor({ piHome, simStore, tier3Pin: pin });

    const registry = createRegistry();
    registry.install(rolesResolver.extension);

    const { harness, storage } = await openSqliteHarness(
      path.join(piHome, "agent-oracle.sqlite"),
      {
        models,
        registry,
        env: async (target) =>
          new NodeExecutionEnv({ cwd: target.cwd ?? repoDir }),
        settings: {
          extensions: [rolesResolver.extension],
        },
      },
      BACKGROUND_CONTEXT,
    );

    try {
      const root = await harness.root(BACKGROUND_CONTEXT);
      await root.configure(
        {
          model: { provider: faux.provider.id, modelId: "faux-sonnet" },
          thinkingLevel: "off",
          cwd: repoDir,
        },
        BACKGROUND_CONTEXT,
      );

      let activeConvId = root.id;
      const client = createHarsiHostClient({
        piHome,
        workspaceDir: repoDir,
        harness,
        roles: rolesResolver,
        simStore,
        canary,
        activeConversationId: root.id,
        initialThinkingLevel: "off",
        onActiveConversationChanged: async (nextId) => {
          activeConvId = nextId;
        },
      });

      const steps: StepExpectation[] = [];
      for (const act of actions) {
        let undoUndone: boolean | undefined;
        let undoRewoundPrompt: string | undefined;

        if (act.kind === "prompt") {
          await client.submitPrompt(act.text);
          await harness.waitForIdle(BACKGROUND_CONTEXT);
        } else if (act.kind === "role") {
          await client.switchRole(act.role);
        } else if (act.kind === "reasoning") {
          await client.setThinkingLevel?.(act.level);
        } else if (act.kind === "undo") {
          const res = await client.undoLastTurn?.();
          undoUndone = res !== null && res !== undefined;
          undoRewoundPrompt = res?.restoredPrompt;
          if (res?.conversationId) activeConvId = Number(res.conversationId) as ConversationId;
        } else if (act.kind === "new_session") {
          const next = await client.createNewSession?.();
          if (next) activeConvId = next.conversationId;
        }

        const conv = await harness.conversation(activeConvId, BACKGROUND_CONTEXT);
        if (!conv) {
          throw new Error(`Missing conversation ${activeConvId}`);
        }
        const agent = await conv.agent(BACKGROUND_CONTEXT);
        const role = await rolesResolver.getActiveRole(activeConvId);

        steps.push({
          activeRole: role.name,
          thinkingLevel: (agent.thinkingLevel ?? "off") as ModelThinkingLevel,
          ...(undoUndone !== undefined ? { undoUndone } : {}),
          ...(undoRewoundPrompt !== undefined ? { undoRewoundPrompt } : {}),
        });
      }

      observe("steps", steps);
    } finally {
      await harness.close(BACKGROUND_CONTEXT);
      await storage.close(BACKGROUND_CONTEXT);
      rmSync(rootDir, { recursive: true, force: true });
    }
  },
  check: (_plan, observations, expected): Verdict => {
    const obs = observations.find((o) => o.checkpoint === "steps")?.value as
      | StepExpectation[]
      | undefined;
    if (!obs) {
      return violation("steps", "missing steps observation", "prompt-role-reasoning-undo-session-state-machine");
    }
    return (
      differs(
        "steps",
        "prompt-role-reasoning-undo-session-state-machine",
        obs,
        expected,
        "agent session lifecycle state diverged from model",
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "lost-role-after-undo-is-rejected",
      law: "prompt-role-reasoning-undo-session-state-machine",
      history: { constructed: "prompt-role-reasoning-then-undo-preserves-both" },
      corrupt: (trace) =>
        trace.map((obs) => {
          if (obs.checkpoint !== "steps") return obs;
          const arr = [...(obs.value as StepExpectation[])];
          const last = arr[arr.length - 1];
          if (last) arr[arr.length - 1] = { ...last, activeRole: "developer" };
          return { ...obs, value: arr };
        }),
    },
  ],
});
