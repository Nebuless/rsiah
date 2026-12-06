import type { JsonValue } from "./adapters/chord.js";
import { defineDoc } from "./adapters/durable.js";

export type RsiSessionHarnessState = {
  [key: string]: JsonValue;
  activeCommitSha: string | null;
  tier1OverlayNotes: string[];
  updatedAt: number;
};

export type RsiFrictionEvent = {
  [key: string]: JsonValue;
  id: string;
  kind: "tool_error" | "user_correction" | "guard_block" | "eval_regression";
  summary: string;
  timestamp: number;
};

export type RsiFrictionState = {
  [key: string]: JsonValue;
  events: RsiFrictionEvent[];
};

export type GoalState = {
  [key: string]: JsonValue;
  activeGoal: string | null;
  status: "idle" | "active" | "completed" | "blocked";
  updatedAt: number;
};

export const RsiSessionHarnessDoc = defineDoc<RsiSessionHarnessState>({
  kind: "harsi.rsiSessionHarness",
  version: 1,
  scope: "conversation",
  history: "rewindable",
  fork: "asOf",
  initial: () => ({
    activeCommitSha: null,
    tier1OverlayNotes: [],
    updatedAt: 0,
  }),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 10,
});

export const RsiFrictionDoc = defineDoc<RsiFrictionState>({
  kind: "harsi.rsiFriction",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({
    events: [],
  }),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 20,
});

export const GoalDoc = defineDoc<GoalState>({
  kind: "harsi.goal",
  version: 1,
  scope: "conversation",
  history: "rewindable",
  fork: "asOf",
  initial: () => ({
    activeGoal: null,
    status: "idle",
    updatedAt: 0,
  }),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 10,
});

export const HARSI_CORE_DOCS = [
  RsiSessionHarnessDoc,
  RsiFrictionDoc,
  GoalDoc,
] as const;
