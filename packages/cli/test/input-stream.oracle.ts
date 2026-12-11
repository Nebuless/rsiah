/** Independent logical stream intent and buffer disposal. Authority: approved C1–C5 in specs/hars-28/request.md. */

import { oracleProperty, useOracleClock, type Observation } from "@tanstack/oracles";
import fc from "fast-check";
import { vi } from "vitest";

import { BracketedPasteBuffer } from "../src/overlays/bracketed-paste.js";

import {
  PASTE_START,
  PASTE_END,
  bracketedPayloadArb
} from "./menu-input-paste.support.js";

type StreamIntent =
  | { readonly kind: "key"; readonly value: string }
  | { readonly kind: "timed-key"; readonly value: string; readonly delays: readonly [number, number, number, number] }
  | { readonly kind: "paste"; readonly value: string; readonly cuts: readonly number[]; readonly delay: number }
  | { readonly kind: "flush" }
  | { readonly kind: "destroy" };

interface StreamProtocolHistory {
  readonly intents: readonly StreamIntent[];
  readonly sanitizePaste: boolean;
  readonly pendingControl: string;
  readonly recoveryKey: string;
  readonly joinedPayload: string;
  readonly joinedKey: string;
  readonly unframedText: string;
}

type StreamEvent = { readonly key: string } | { readonly paste: string };
interface StreamIntentObservation {
  readonly events: readonly StreamEvent[];
  readonly returned: readonly StreamEvent[];
}

function logicalText(events: readonly StreamEvent[] | undefined): string | undefined {
  return Array.isArray(events) ? events.map(event => "key" in event ? event.key : event.paste).join("") : undefined;
}

function rawKeys(events: readonly StreamEvent[] | undefined): string | undefined {
  if (!Array.isArray(events)) return undefined;
  let text = "";
  for (const event of events) {
    if (!event || typeof event !== "object" || !("key" in event) || typeof event.key !== "string") return undefined;
    text += event.key;
  }
  return text;
}

interface ControlReleaseObservation extends StreamIntentObservation {
  readonly input: string;
  readonly pendingReturned: readonly StreamEvent[];
}

interface ControlAbortObservation {
  readonly key: string;
  readonly pendingReturned: readonly StreamEvent[];
  readonly abort: StreamIntentObservation;
  readonly recovery: StreamIntentObservation;
}

interface FrameRecoveryObservation extends StreamIntentObservation {
  readonly pending: StreamIntentObservation;
  readonly displaced: StreamIntentObservation;
}

const controlAbortKeys = [["enter", "\r"], ["tab", "\t"], ["save", "\x13"]] as const;

// Intents are logical user operations, never classifications of transport chunks.
// The transport independently partitions one identical complete frame.
const longStreamPayloadArb = fc.integer({ min: 65_530, max: 70_000 }).map(
  length => "v".repeat(length),
  (value: unknown) => {
    if (typeof value !== "string" || !/^v+$/.test(value)) throw new Error("expected large dummy payload");
    return value.length;
  },
);
const c1KeyArb = fc.tuple(
  fc.array(fc.integer({ min: 0x20, max: 0x3f }), { maxLength: 8 }),
  fc.integer({ min: 0x40, max: 0x7e }),
).map(
  ([parameters, final]) => "\x9b" + String.fromCharCode(...parameters, final),
  (value: unknown): [number[], number] => {
    if (typeof value !== "string" || !value.startsWith("\x9b") || value.length < 2) throw new Error("expected complete C1 key");
    return [Array.from(value.slice(1, -1), ch => ch.charCodeAt(0)), value.charCodeAt(value.length - 1)];
  },
);
const streamIntentArb: fc.Arbitrary<StreamIntent> = fc.oneof(
  fc.record({ kind: fc.constant("key" as const), value: fc.oneof(fc.constantFrom("a", "é", "🚀", "?", "u", "\r", "\t", "\x13", "\x1b[A", "\x9bA", "\x1b", "\x80", "\x9f"), c1KeyArb) }),
  fc.record({
    kind: fc.constant("timed-key" as const), value: fc.constantFrom("\x1b[1;5A", "\x1b[1;5B", "\x9b1;5A", "\x9b1;5B"),
    delays: fc.tuple(fc.integer({ min: 1, max: 9 }), fc.integer({ min: 20, max: 40 }), fc.integer({ min: 20, max: 40 }), fc.integer({ min: 20, max: 40 })),
  }),
  fc.record({
    kind: fc.constant("paste" as const),
    value: fc.oneof({ arbitrary: bracketedPayloadArb, weight: 9 }, { arbitrary: longStreamPayloadArb, weight: 1 }),
    cuts: fc.array(fc.nat(), { maxLength: 40 }),
    delay: fc.integer({ min: 0, max: 1000 }),
  }),
  fc.record({ kind: fc.constant("flush" as const) }),
  fc.record({ kind: fc.constant("destroy" as const) }),
);
const streamProtocolHistoryArb: fc.Arbitrary<StreamProtocolHistory> = fc.record({
  intents: fc.array(streamIntentArb, { minLength: 1 }),
  sanitizePaste: fc.boolean(),
  recoveryKey: fc.constantFrom("a", "z", "A", "~"),
  joinedPayload: bracketedPayloadArb,
  joinedKey: c1KeyArb,
  unframedText: fc.array(fc.constantFrom<string>("a", "z", " ", "é", "🙂", "~"), { minLength: 2 }).map(
    chars => chars.join(""),
    (value: unknown) => {
      if (typeof value !== "string") throw new Error("expected ordinary text batch");
      return Array.from(value);
    },
  ),
  pendingControl: fc.array(fc.constantFrom("0", "1", "2", ";"), { maxLength: 8 }).map(
    chars => "\x9b" + chars.join(""),
    (value: unknown) => {
      if (typeof value !== "string" || !/^\x9b[012;]{0,8}$/.test(value)) throw new Error("expected pending C1 control");
      return Array.from(value.slice(1)) as Array<"0" | "1" | "2" | ";">;
    },
  ),
});

function modelStreamProtocol(history: StreamProtocolHistory): readonly (readonly StreamEvent[])[] {
  let active = true;
  return history.intents.map(intent => {
    if (intent.kind === "destroy") active = false;
    if (!active || intent.kind === "flush" || intent.kind === "destroy") return [];
    if (intent.kind === "key" || intent.kind === "timed-key") return [{ key: intent.value }];
    const text = history.sanitizePaste
      ? Array.from(intent.value).filter(ch => {
          const cp = ch.codePointAt(0)!;
          return cp >= 32 && !(cp >= 127 && cp <= 159);
        }).join("")
      : intent.value;
    return [{ paste: text }];
  });
}

export const pasteStreamProtocolProperty = oracleProperty({
  id: "menu-input-paste:stream-protocol-and-timers",
  law: {
    statement: "For every logical framed paste and ordinary key history, complete frames insert sanitized logical payload without key actions, independently of transport partition; ordinary keys preserve their meaning, incomplete C1 prefixes released by explicit flush or host settlement while open retain their raw key meaning separately from fresh input, and destruction prevents later emissions.",
    authority: "Approved revised C1–C3 and superseding incomplete-control output decision, specs/hars-28/request.md; explicit flush resolves standalone Escape.",
    limits: "Controlled terminal host. Start-marker chunks delivered without clock advancement; approved 100ms deadline ordering is covered by marker-window.oracle.ts. Arbitrary generated delays begin after the complete start marker. No cap, exact C1 settlement time, callback-count or timer-count law; disposal may discard pending input.",
  },
  owns: ["src/overlays/bracketed-paste.ts"],
  histories: {
    arbitrary: streamProtocolHistoryArb,
    runs: 60,
    fixedSeeds: [20261209, 20261210],
    bases: 1,
    states: ["ordinary-keys", "framed-insertion", "post-destroy-inert", "base-starts-active", "pending-control-disposed", "pending-decoder-disposed", "timed-key-assembled", "timed-c1-key-assembled", "settled-control-recovery", "flushed-control-recovery", "aborted-control-recovery", "joined-frame-and-complete-key", "unframed-text-batch", "pending-decoder-frame-recovery", "settled-control-output", "flushed-control-output"],
    constructed: [
      {
        name: "large-logical-insertion-and-neighbors",
        enters: ["framed-insertion", "ordinary-keys"],
        build: generated => ({ ...generated, intents: [
          { kind: "paste" as const, value: "v".repeat(65_537), cuts: [1, 2, 6, 65_536, 65_540], delay: 0 },
          { kind: "key" as const, value: "a" },
          { kind: "paste" as const, value: "v", cuts: [1, 2], delay: 0 },
          ...generated.intents,
        ] }),
      },
      {
        name: "frame-control-singletons-and-active-base",
        enters: ["ordinary-keys", "framed-insertion", "base-starts-active", "pending-control-disposed", "pending-decoder-disposed", "settled-control-recovery", "flushed-control-recovery", "aborted-control-recovery", "joined-frame-and-complete-key", "unframed-text-batch", "pending-decoder-frame-recovery", "settled-control-output", "flushed-control-output"],
        build: generated => ({ ...generated, intents: [
          { kind: "key" as const, value: "?" },
          { kind: "paste" as const, value: "du\tmmy?\r\x13\x1b[A\x9bA", cuts: Array.from({ length: 40 }, (_, i) => i), delay: 75 },
          { kind: "key" as const, value: "\r" },
          ...generated.intents,
        ] }),
      },
      {
        name: "c1-keys-and-active-base",
        enters: ["ordinary-keys", "base-starts-active"],
        build: generated => ({ ...generated, intents: [
          { kind: "key" as const, value: "\x9b @" },
          { kind: "key" as const, value: "\x9b?~" },
          { kind: "key" as const, value: "\x9b1;2A" },
          ...generated.intents,
        ] }),
      },
      {
        name: "timed-navigation-and-active-base",
        enters: ["timed-key-assembled", "timed-c1-key-assembled"],
        build: generated => ({ ...generated, intents: [
          { kind: "timed-key" as const, value: "\x1b[1;5A", delays: [9, 40, 40, 31] as const },
          { kind: "timed-key" as const, value: "\x9b1;5A", delays: [9, 40, 40, 31] as const },
          ...generated.intents,
        ] }),
      },
      {
        name: "generated-base-before-destruction",
        enters: ["post-destroy-inert"],
        build: generated => ({ ...generated, intents: [
          ...generated.intents,
          { kind: "destroy" as const },
          { kind: "paste" as const, value: "dummy-after-destroy", cuts: [1], delay: 75 },
          { kind: "key" as const, value: "\r" },
          { kind: "flush" as const },
        ] }),
      },
    ],
  },
  model: modelStreamProtocol,
  reached: (history, trace) => {
    const reached = new Set<string>();
    let destroyed = false;
    for (const [i, intent] of history.intents.entries()) {
      const raw = trace.find(o => o.checkpoint === `whole-${i}`)?.value as StreamIntentObservation | undefined;
      if (!raw) continue;
      if (i === 3) {
        const prior = trace.find(o => o.checkpoint === "whole-2")?.value as StreamIntentObservation | undefined;
        if (prior && prior.events.length > 0) reached.add("base-starts-active");
      }
      if (destroyed && raw.events.length === 0 && raw.returned.length === 0) reached.add("post-destroy-inert");
      if (raw.events.some(e => "key" in e) && raw.returned.some(e => "key" in e)) reached.add("ordinary-keys");
      if (intent.kind === "timed-key" && raw.events.some(e => "key" in e && e.key === intent.value) && raw.returned.some(e => "key" in e && e.key === intent.value)) reached.add("timed-key-assembled");
      if (intent.kind === "timed-key" && intent.value.startsWith("\x9b") && raw.events.some(e => "key" in e && e.key === intent.value) && raw.returned.some(e => "key" in e && e.key === intent.value)) reached.add("timed-c1-key-assembled");
      if (raw.events.some(e => "paste" in e) && raw.returned.some(e => "paste" in e)) reached.add("framed-insertion");
      if (intent.kind === "destroy") destroyed = true;
    }
    const disposed = trace.find(o => o.checkpoint === "whole-pending-control-disposed")?.value as { input: string; pendingReturned: readonly StreamEvent[]; laterEvents: readonly StreamEvent[] } | undefined;
    if (disposed?.input.startsWith("\x9b") && disposed.pendingReturned.length === 0 && disposed.laterEvents.length === 0) reached.add("pending-control-disposed");
    const decoderDisposed = trace.find(o => o.checkpoint === "whole-pending-decoder-disposed")?.value as { input: string; pendingReturned: readonly StreamEvent[]; laterEvents: readonly StreamEvent[] } | undefined;
    if (decoderDisposed?.input.startsWith("\x1b[") && decoderDisposed.pendingReturned.length === 0 && decoderDisposed.laterEvents.length === 0) reached.add("pending-decoder-disposed");
    for (const release of ["settled", "flushed"]) {
      const released = trace.find(o => o.checkpoint === `whole-${release}-control-release`)?.value as ControlReleaseObservation | undefined;
      if (released?.input === history.pendingControl && rawKeys(released.events) === history.pendingControl &&
        (release === "settled" || rawKeys(released.returned) === history.pendingControl)) reached.add(`${release}-control-output`);
      const recovered = trace.find(o => o.checkpoint === `whole-${release}-control-recovery`)?.value as StreamIntentObservation | undefined;
      if (recovered?.events.some(e => "key" in e && e.key === history.recoveryKey) && recovered.returned.some(e => "key" in e && e.key === history.recoveryKey)) reached.add(`${release}-control-recovery`);
    }
    if (controlAbortKeys.every(([name, key]) => {
      const raw = trace.find(o => o.checkpoint === `whole-control-abort-${name}`)?.value as ControlAbortObservation | undefined;
      return raw?.key === key && raw.pendingReturned.length === 0 && (["events", "returned"] as const).every(field =>
        raw.abort[field].some(e => "key" in e && e.key === key) && raw.recovery[field].some(e => "key" in e && e.key === history.recoveryKey));
    })) reached.add("aborted-control-recovery");
    const joined = trace.find(o => o.checkpoint === "whole-joined-frame-key")?.value as StreamIntentObservation | undefined;
    if (joined && (["events", "returned"] as const).every(field => joined[field].some(e => "paste" in e) && joined[field].some(e => "key" in e && e.key === history.joinedKey))) reached.add("joined-frame-and-complete-key");
    const unframed = trace.find(o => o.checkpoint === "whole-unframed-batch")?.value as StreamIntentObservation | undefined;
    if (unframed && (["events", "returned"] as const).every(field => logicalText(unframed[field]) === history.unframedText)) reached.add("unframed-text-batch");
    if (["escape", "decoder"].every(kind => {
      const raw = trace.find(o => o.checkpoint === `whole-frame-after-${kind}`)?.value as FrameRecoveryObservation | undefined;
      return raw && raw.pending.events.length === 0 && raw.pending.returned.length === 0 &&
        (["events", "returned"] as const).every(field => raw[field].some(event => "paste" in event) && raw[field].some(event => "key" in event && event.key === history.joinedKey));
    })) reached.add("pending-decoder-frame-recovery");
    return [...reached];
  },
  driver: async (history, observe) => {
    const clock = useOracleClock({ maxTimers: 1000 });
    try {
      for (const variant of ["whole", "partitioned", "singletons"] as const) {
        const events: StreamEvent[] = [];
        const buffer = new BracketedPasteBuffer({ sanitizePaste: history.sanitizePaste, onEvent: e => events.push(e) });
        try {
          for (let i = 0; i < history.intents.length; i++) {
            const intent = history.intents[i]!;
            const start = events.length;
            const returned: StreamEvent[] = [];
            if (intent.kind === "destroy") buffer.destroy();
            else if (intent.kind === "flush") returned.push(...buffer.flush());
            else if (intent.kind === "key" || intent.kind === "timed-key") {
              if (intent.kind === "timed-key") {
                const characters = Array.from(intent.value);
                const chunks = [characters[0]!, characters.slice(1, -3).join(""), ...characters.slice(-3)];
                for (let part = 0; part < chunks.length; part++) {
                  if (part > 0) await vi.advanceTimersByTimeAsync(intent.delays[part - 1]!);
                  returned.push(...buffer.push(chunks[part]!));
                }
              } else {
                const characters = Array.from(intent.value);
                const chunks = variant === "whole" || characters.length === 1 ? [intent.value]
                  : variant === "partitioned" ? [characters[0]!, characters.slice(1).join("")] : characters;
                for (const chunk of chunks) returned.push(...buffer.push(chunk));
              }
              observe(`${variant}-${i}-assembled-key`, { events: events.slice(start), returned: [...returned] } satisfies StreamIntentObservation);
              returned.push(...buffer.flush());
            } else {
              const frame = PASTE_START + intent.value + PASTE_END;
              const offsets = variant === "whole" ? [] : variant === "singletons"
                ? Array.from({ length: frame.length - 1 }, (_, index) => index + 1)
                : [...new Set(intent.cuts.map(cut => 1 + cut % (frame.length - 1)))].sort((a, b) => a - b);
              let previous = 0;
              for (const end of [...offsets, frame.length]) {
                returned.push(...buffer.push(frame.slice(previous, end)));
                // No timing rule is inferred for an incomplete start marker.
                if (end >= PASTE_START.length) vi.advanceTimersByTime(intent.delay);
                previous = end;
              }
            }
            observe(`${variant}-${i}`, { events: events.slice(start), returned } satisfies StreamIntentObservation);
          }
          const beforeDestroy = events.length;
          buffer.push("\x1b");
          buffer.destroy();
          await vi.advanceTimersByTimeAsync(2000);
          buffer.push("\r");
          buffer.flush();
          observe(`${variant}-disposed`, { laterEvents: events.slice(beforeDestroy) });
          const unframedEvents: StreamEvent[] = [];
          const unframed = new BracketedPasteBuffer({ onEvent: event => unframedEvents.push(event) });
          try {
            const returned = unframed.push(history.unframedText);
            observe(`${variant}-unframed-batch`, { events: [...unframedEvents], returned } satisfies StreamIntentObservation);
          } finally { unframed.destroy(); }
          for (const [kind, input] of [["escape", "\x1b"], ["decoder", "\x1b[" + history.pendingControl.slice(1)]] as const) {
            const events: StreamEvent[] = [];
            const buffer = new BracketedPasteBuffer({ sanitizePaste: history.sanitizePaste, onEvent: event => events.push(event) });
            try {
              const pendingReturned = buffer.push(input);
              const pendingEvents = [...events];
              const displacedReturned = buffer.push(PASTE_START[0]!);
              const beforeFrame = events.length;
              const returned = buffer.push(PASTE_START.slice(1) + history.joinedPayload + PASTE_END + history.joinedKey);
              observe(`${variant}-frame-after-${kind}`, {
                pending: { events: pendingEvents, returned: pendingReturned },
                displaced: { events: events.slice(pendingEvents.length, beforeFrame), returned: displacedReturned },
                events: events.slice(beforeFrame), returned,
              } satisfies FrameRecoveryObservation);
            } finally { buffer.destroy(); }
          }
          const joinedEvents: StreamEvent[] = [];
          const joined = new BracketedPasteBuffer({ sanitizePaste: history.sanitizePaste, onEvent: event => joinedEvents.push(event) });
          try {
            const prefix = history.recoveryKey + PASTE_START + history.joinedPayload;
            const bytes = prefix + PASTE_END + history.joinedKey;
            const chunks = variant === "whole" ? [bytes] : variant === "singletons" ? bytes.split("")
              : [prefix + PASTE_END.slice(0, 2), PASTE_END.slice(2, 4), PASTE_END.slice(4) + history.joinedKey];
            const returned = chunks.flatMap(chunk => joined.push(chunk));
            observe(`${variant}-joined-frame-key`, { events: [...joinedEvents], returned } satisfies StreamIntentObservation);
          } finally { joined.destroy(); }
          for (const release of ["settled", "flushed"]) {
            const recoveryEvents: StreamEvent[] = [];
            const recovery = new BracketedPasteBuffer({ onEvent: event => recoveryEvents.push(event) });
            try {
              const pendingReturned = recovery.push(history.pendingControl);
              const beforeRelease = recoveryEvents.length;
              const releaseReturned = release === "flushed" ? recovery.flush() : [];
              if (release === "settled") await vi.runAllTimersAsync();
              observe(`${variant}-${release}-control-release`, { input: history.pendingControl, pendingReturned, events: recoveryEvents.slice(beforeRelease), returned: releaseReturned } satisfies ControlReleaseObservation);
              const beforeRecovery = recoveryEvents.length;
              const returned = recovery.push(history.recoveryKey);
              observe(`${variant}-${release}-control-recovery`, { events: recoveryEvents.slice(beforeRecovery), returned } satisfies StreamIntentObservation);
            } finally { recovery.destroy(); }
          }
          for (const [name, key] of controlAbortKeys) {
            const abortEvents: StreamEvent[] = [];
            const abort = new BracketedPasteBuffer({ onEvent: event => abortEvents.push(event) });
            try {
              const pendingReturned = abort.push(history.pendingControl);
              const beforeAbort = abortEvents.length;
              const abortReturned = abort.push(key);
              const beforeRecovery = abortEvents.length;
              const returned = abort.push(history.recoveryKey);
              observe(`${variant}-control-abort-${name}`, {
                key, pendingReturned,
                abort: { events: abortEvents.slice(beforeAbort, beforeRecovery), returned: abortReturned },
                recovery: { events: abortEvents.slice(beforeRecovery), returned },
              } satisfies ControlAbortObservation);
            } finally { abort.destroy(); }
          }
          for (const [kind, input] of [["control", history.pendingControl], ["decoder", "\x1b[" + history.pendingControl.slice(1)]] as const) {
            const pendingEvents: StreamEvent[] = [];
            const pending = new BracketedPasteBuffer({ onEvent: event => pendingEvents.push(event) });
            try {
              const pendingReturned = pending.push(input);
              const beforePendingDestroy = pendingEvents.length;
              pending.destroy();
              await vi.runAllTimersAsync();
              pending.push("\r"); pending.flush();
              observe(`${variant}-pending-${kind}-disposed`, {
                input, pendingReturned,
                laterEvents: pendingEvents.slice(beforePendingDestroy),
              });
            } finally { pending.destroy(); }
          }
        } catch (error) {
          observe(`${variant}-error`, error instanceof Error ? { name: error.name, message: error.message } : { thrown: String(error) });
        } finally { buffer.destroy(); }
      }
    } finally { clock.release(); }
  },
  check: (history, observations, expected) => {
    for (const variant of ["whole", "partitioned", "singletons"]) {
      if (observations.some(o => o.checkpoint === `${variant}-error`)) return {
        kind: "violation", checkpoint: `${variant}-error`, law: "menu-input-paste:stream-protocol-and-timers", difference: "logical input threw",
      };
      const unframed = observations.find(o => o.checkpoint === `${variant}-unframed-batch`)?.value as StreamIntentObservation | undefined;
      for (const field of ["events", "returned"] as const) {
        if (logicalText(unframed?.[field]) !== history.unframedText) return {
          kind: "violation", checkpoint: `${variant}-unframed-batch`, law: "menu-input-paste:stream-protocol-and-timers", difference: "unframed batch lost logical text",
        };
      }
      for (let i = 0; i < expected.length; i++) {
        const checkpoint = `${variant}-${i}`;
        const raw = observations.find(o => o.checkpoint === checkpoint)?.value as StreamIntentObservation | undefined;
        const intent = history.intents[i]!;
        if ((intent.kind === "key" || intent.kind === "timed-key") && intent.value !== "\x1b") {
          const assembled = observations.find(o => o.checkpoint === `${checkpoint}-assembled-key`)?.value as StreamIntentObservation | undefined;
          for (const field of ["events", "returned"] as const) {
            if (JSON.stringify(assembled?.[field]) !== JSON.stringify(expected[i])) return {
              kind: "violation", checkpoint: `${checkpoint}-assembled-key`, law: "menu-input-paste:stream-protocol-and-timers", difference: "assembled ordinary key did not emit",
            };
          }
        }
        for (const field of ["events", "returned"] as const) {
          if (JSON.stringify(raw?.[field]) !== JSON.stringify(expected[i])) return {
            kind: "violation", checkpoint, law: "menu-input-paste:stream-protocol-and-timers",
            difference: `${field} differ for logical ${history.intents[i]!.kind}`,
          };
        }
      }
      const joinedExpected = modelStreamProtocol({ ...history, intents: [
        { kind: "key", value: history.recoveryKey },
        { kind: "paste", value: history.joinedPayload, cuts: [], delay: 0 },
        { kind: "key", value: history.joinedKey },
      ] }).flat();
      const joined = observations.find(o => o.checkpoint === `${variant}-joined-frame-key`)?.value as StreamIntentObservation | undefined;
      for (const field of ["events", "returned"] as const) {
        if (JSON.stringify(joined?.[field]) !== JSON.stringify(joinedExpected)) return {
          kind: "violation", checkpoint: `${variant}-joined-frame-key`, law: "menu-input-paste:stream-protocol-and-timers", difference: "joined frame and complete key lost logical meaning",
        };
      }
      const recoveredFrameExpected = modelStreamProtocol({ ...history, intents: [
        { kind: "paste", value: history.joinedPayload, cuts: [], delay: 0 },
        { kind: "key", value: history.joinedKey },
      ] }).flat();
      for (const kind of ["escape", "decoder"]) {
        const checkpoint = `${variant}-frame-after-${kind}`;
        const raw = observations.find(o => o.checkpoint === checkpoint)?.value as FrameRecoveryObservation | undefined;
        for (const field of ["events", "returned"] as const) {
          if (JSON.stringify(raw?.[field]) !== JSON.stringify(recoveredFrameExpected)) return {
            kind: "violation", checkpoint, law: "menu-input-paste:stream-protocol-and-timers", difference: "pending decoder swallowed complete frame",
          };
        }
      }
      for (const release of ["settled", "flushed"]) {
        const releaseCheckpoint = `${variant}-${release}-control-release`;
        const released = observations.find(o => o.checkpoint === releaseCheckpoint)?.value as ControlReleaseObservation | undefined;
        const expectedKeys = rawKeys(modelStreamProtocol({ ...history, intents: [{ kind: "key", value: history.pendingControl }] })[0]);
        for (const field of release === "settled" ? ["events"] as const : ["events", "returned"] as const) {
          if (rawKeys(released?.[field]) !== expectedKeys) return {
            kind: "violation", checkpoint: releaseCheckpoint, law: "menu-input-paste:stream-protocol-and-timers", difference: "incomplete control lost raw key output",
          };
        }
        const checkpoint = `${variant}-${release}-control-recovery`;
        const recovered = observations.find(o => o.checkpoint === checkpoint)?.value as StreamIntentObservation | undefined;
        for (const field of ["events", "returned"] as const) {
          if (JSON.stringify(recovered?.[field]) !== JSON.stringify([{ key: history.recoveryKey }])) return {
            kind: "violation", checkpoint, law: "menu-input-paste:stream-protocol-and-timers", difference: `${release} control swallowed fresh ordinary key`,
          };
        }
      }
      for (const [name, key] of controlAbortKeys) {
        const checkpoint = `${variant}-control-abort-${name}`;
        const raw = observations.find(o => o.checkpoint === checkpoint)?.value as ControlAbortObservation | undefined;
        for (const field of ["events", "returned"] as const) {
          // Interruption keeps its complete key and fresh input; explicit release is checked separately.
          const completeKeys = raw?.abort[field].filter(event => "key" in event && event.key === key);
          if (JSON.stringify(completeKeys) !== JSON.stringify([{ key }])) return {
            kind: "violation", checkpoint, law: "menu-input-paste:stream-protocol-and-timers", difference: "complete key swallowed by pending control",
          };
          if (JSON.stringify(raw?.recovery[field]) !== JSON.stringify([{ key: history.recoveryKey }])) return {
            kind: "violation", checkpoint, law: "menu-input-paste:stream-protocol-and-timers", difference: "aborted control swallowed fresh ordinary key",
          };
        }
      }
      for (const suffix of ["disposed", "pending-control-disposed", "pending-decoder-disposed"]) {
        const checkpoint = `${variant}-${suffix}`;
        const raw = observations.find(o => o.checkpoint === checkpoint)?.value as { laterEvents: readonly StreamEvent[] } | undefined;
        if (!raw || raw.laterEvents.length) return { kind: "violation", checkpoint, law: "menu-input-paste:stream-protocol-and-timers", difference: "post-destroy emissions" };
      }
    }
    return { kind: "pass" };
  },
  calibrations: [
    ...(["settled", "flushed"] as const).flatMap(release =>
      (release === "settled" ? ["events"] as const : ["events", "returned"] as const).flatMap(field => ["missing", "altered"].map(corruption => ({
        name: `${release}-control-output-${corruption}-${field}`, law: "menu-input-paste:stream-protocol-and-timers", difference: "incomplete control lost raw key output",
        history: { constructed: "frame-control-singletons-and-active-base" },
        corrupt: (trace: readonly Observation[]) => trace.map(obs => {
          if (obs.checkpoint !== `whole-${release}-control-release`) return obs;
          const raw = obs.value as ControlReleaseObservation;
          return { ...obs, value: { ...raw, [field]: corruption === "missing" ? [] : [{ key: raw.input + "!" }] } };
        }),
      })))),
    ...["escape", "decoder"].flatMap(kind => (["events", "returned"] as const).map(field => ({
      name: `frame-after-${kind}-lost-${field}`, law: "menu-input-paste:stream-protocol-and-timers", difference: "pending decoder swallowed complete frame",
      history: { constructed: "frame-control-singletons-and-active-base" },
      corrupt: (trace: readonly Observation[]) => trace.map(obs => obs.checkpoint === `whole-frame-after-${kind}` ? {
        ...obs, value: { ...(obs.value as FrameRecoveryObservation), [field]: [{ key: "\x13" }] },
      } : obs),
    }))),
    ...(["events", "returned"] as const).map(field => ({
      name: `unframed-text-lost-${field}`, law: "menu-input-paste:stream-protocol-and-timers", difference: "unframed batch lost logical text",
      history: { constructed: "frame-control-singletons-and-active-base" },
      corrupt: (trace: readonly Observation[]) => trace.map(obs => obs.checkpoint === "whole-unframed-batch" ? {
        ...obs, value: { ...(obs.value as StreamIntentObservation), [field]: field === "returned" ? undefined : [{ paste: "lost" }] },
      } : obs),
    })),
    ...(["events", "returned"] as const).flatMap(field => [
      {
        name: `joined-complete-key-lost-${field}`, law: "menu-input-paste:stream-protocol-and-timers", difference: "joined frame and complete key lost logical meaning",
        history: { constructed: "frame-control-singletons-and-active-base" },
        corrupt: (trace: readonly Observation[]) => trace.map(obs => {
          if (obs.checkpoint !== "partitioned-joined-frame-key") return obs;
          const raw = obs.value as StreamIntentObservation;
          return { ...obs, value: { ...raw, [field]: raw[field].filter(event => "paste" in event) } };
        }),
      },
      {
        name: `joined-paste-corrupted-${field}`, law: "menu-input-paste:stream-protocol-and-timers", difference: "joined frame and complete key lost logical meaning",
        history: { constructed: "frame-control-singletons-and-active-base" },
        corrupt: (trace: readonly Observation[]) => trace.map(obs => {
          if (obs.checkpoint !== "partitioned-joined-frame-key") return obs;
          const raw = obs.value as StreamIntentObservation;
          return { ...obs, value: { ...raw, [field]: raw[field].map(event => "paste" in event ? { paste: event.paste + "wrong" } : event) } };
        }),
      },
    ]),
    ...(["events", "returned"] as const).flatMap(field => [
      {
        name: `pending-control-swallows-complete-key-${field}`, law: "menu-input-paste:stream-protocol-and-timers", difference: "complete key swallowed by pending control",
        history: { constructed: "frame-control-singletons-and-active-base" },
        corrupt: (trace: readonly Observation[]) => trace.map(obs => {
          if (obs.checkpoint !== "whole-control-abort-enter") return obs;
          const raw = obs.value as ControlAbortObservation;
          return { ...obs, value: { ...raw, abort: { ...raw.abort, [field]: [{ key: "\x9b12\r" }] } } };
        }),
      },
      {
        name: `aborted-control-swallows-fresh-key-${field}`, law: "menu-input-paste:stream-protocol-and-timers", difference: "aborted control swallowed fresh ordinary key",
        history: { constructed: "frame-control-singletons-and-active-base" },
        corrupt: (trace: readonly Observation[]) => trace.map(obs => {
          if (obs.checkpoint !== "whole-control-abort-enter") return obs;
          const raw = obs.value as ControlAbortObservation;
          return { ...obs, value: { ...raw, recovery: { ...raw.recovery, [field]: [{ key: "\x9b12a" }] } } };
        }),
      },
    ]),
    ...(["events", "returned"] as const).map(field => ({
      name: `stale-control-corrupts-fresh-${field}`, law: "menu-input-paste:stream-protocol-and-timers", difference: "settled control swallowed fresh ordinary key",
      history: { constructed: "frame-control-singletons-and-active-base" },
      corrupt: (trace: readonly Observation[]) => trace.map(obs => obs.checkpoint === "whole-settled-control-recovery" ? { ...obs, value: { ...(obs.value as StreamIntentObservation), [field]: [{ key: "\x9b12a" }] } } : obs),
    })),
    ...(["events", "returned"] as const).map(field => ({
      name: `flushed-control-corrupts-fresh-${field}`, law: "menu-input-paste:stream-protocol-and-timers", difference: "flushed control swallowed fresh ordinary key",
      history: { constructed: "frame-control-singletons-and-active-base" },
      corrupt: (trace: readonly Observation[]) => trace.map(obs => obs.checkpoint === "whole-flushed-control-recovery" ? { ...obs, value: { ...(obs.value as StreamIntentObservation), [field]: [{ key: "\x9b12a" }] } } : obs),
    })),
    {
      name: "logical-paste-lost-at-insertion", law: "menu-input-paste:stream-protocol-and-timers", difference: "events differ",
      history: { constructed: "frame-control-singletons-and-active-base" },
      corrupt: trace => trace.map(obs => obs.checkpoint === "partitioned-1" ? { ...obs, value: { ...(obs.value as StreamIntentObservation), events: [] } } : obs),
    },
    {
      name: "payload-routed-as-command", law: "menu-input-paste:stream-protocol-and-timers", difference: "events differ",
      history: { constructed: "frame-control-singletons-and-active-base" },
      corrupt: trace => trace.map(obs => obs.checkpoint === "singletons-1" ? { ...obs, value: { ...(obs.value as StreamIntentObservation), events: [{ key: "\r" }] } } : obs),
    },
    {
      name: "post-destroy-input-emitted", law: "menu-input-paste:stream-protocol-and-timers", difference: "post-destroy emissions",
      history: { constructed: "generated-base-before-destruction" },
      corrupt: trace => trace.map(obs => obs.checkpoint === "whole-disposed" ? { ...obs, value: { laterEvents: [{ key: "x" }] } } : obs),
    },
    {
      name: "pending-control-callback-after-destroy", law: "menu-input-paste:stream-protocol-and-timers", difference: "post-destroy emissions",
      history: { constructed: "frame-control-singletons-and-active-base" },
      corrupt: trace => trace.map(obs => obs.checkpoint === "whole-pending-control-disposed" ? { ...obs, value: { ...(obs.value as object), laterEvents: [{ key: "\x9b12" }] } } : obs),
    },
    {
      name: "pending-decoder-callback-after-destroy", law: "menu-input-paste:stream-protocol-and-timers", difference: "post-destroy emissions",
      history: { constructed: "frame-control-singletons-and-active-base" },
      corrupt: trace => trace.map(obs => obs.checkpoint === "whole-pending-decoder-disposed" ? { ...obs, value: { ...(obs.value as object), laterEvents: [{ key: "\x1b[12" }] } } : obs),
    },
    {
      name: "logical-key-throws", law: "menu-input-paste:stream-protocol-and-timers", difference: "logical input threw",
      history: { constructed: "c1-keys-and-active-base" },
      corrupt: trace => [...trace, { checkpoint: "whole-error", value: { name: "Error", message: "dummy input failure" } }],
    },
    {
      name: "assembled-key-waits-for-flush", law: "menu-input-paste:stream-protocol-and-timers", difference: "assembled ordinary key did not emit",
      history: { constructed: "c1-keys-and-active-base" },
      corrupt: trace => trace.map(obs => obs.checkpoint === "whole-0-assembled-key" ? { ...obs, value: { events: [], returned: [] } } : obs),
    },
    {
      name: "timed-navigation-becomes-text", law: "menu-input-paste:stream-protocol-and-timers", difference: "assembled ordinary key did not emit",
      history: { constructed: "timed-navigation-and-active-base" },
      corrupt: trace => trace.map(obs => obs.checkpoint === "whole-0-assembled-key" ? { ...obs, value: { events: [{ key: "A" }], returned: [{ key: "A" }] } } : obs),
    },
    {
      name: "timed-c1-navigation-becomes-text", law: "menu-input-paste:stream-protocol-and-timers", difference: "assembled ordinary key did not emit",
      history: { constructed: "timed-navigation-and-active-base" },
      corrupt: trace => trace.map(obs => obs.checkpoint === "whole-1-assembled-key" ? { ...obs, value: { events: [{ key: "5" }, { key: "A" }], returned: [{ key: "5" }, { key: "A" }] } } : obs),
    },
  ],
});
