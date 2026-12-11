/** Approved C2: initial ESC to complete START is one100ms window.
 * Independent scheduled intents; no parser/timer-state model or timer-count law.
 * Boundary timestamps denote deterministic callback order, not OS scheduling latency.
 */
import { oracleProperty, useOracleClock } from "@tanstack/oracles";
import fc from "fast-check";
import { vi } from "vitest";
import { BracketedPasteBuffer, type PasteStreamEvent } from "../src/overlays/bracketed-paste.js";
const START = "\x1b[200~", END = "\x1b[201~";
const LAW = "menu-input-paste:approved-marker-window";
type Case = { readonly kind: "frame"; readonly cuts: readonly number[]; readonly completeAt: number; readonly inputFirst: boolean; readonly payload: string; readonly delay: number } | { readonly kind: "escape" | "destroy" };
interface History { readonly cases: readonly Case[]; readonly reuseAfter: "flush" | "frame" }
interface Result { readonly accepted: boolean; readonly early: readonly PasteStreamEvent[]; readonly atDeadline: readonly PasteStreamEvent[]; readonly beforeEnd: readonly PasteStreamEvent[]; readonly inserted: readonly PasteStreamEvent[]; readonly neighbor: readonly PasteStreamEvent[]; readonly afterDestroy: readonly PasteStreamEvent[]; readonly fresh: { readonly resolved: readonly PasteStreamEvent[]; readonly early: readonly PasteStreamEvent[]; readonly atDeadline: readonly PasteStreamEvent[] } | null }
const payloadArb = fc.array(fc.constantFrom<string>(...Array.from("abcdefghijklmnopqrstuvwxyz-"), "?", "u", "\r", "\t", "\x13", "\x1b[A", "\x9bA", "🚀"), { maxLength: 40 }).map(a => a.join(""), s => { if (typeof s !== "string") throw new Error("expected payload text"); return s.match(/\x1b\[A|\x9bA|[\s\S]/gu) ?? []; });
const frameArb = fc.record({ kind: fc.constant("frame" as const), cuts: fc.array(fc.integer({ min: 1, max: 5 })), completeAt: fc.integer({ min: 0, max: 130 }), inputFirst: fc.boolean(), payload: payloadArb, delay: fc.integer({ min: 0, max: 2000 }) });
const historyArb: fc.Arbitrary<History> = fc.record({ cases: fc.array(fc.oneof(frameArb, fc.record({ kind: fc.constantFrom("escape" as const, "destroy" as const) })), { minLength: 1 }), reuseAfter: fc.constantFrom("flush" as const, "frame" as const) });
const logicalText = (text: string) => Array.from(text).filter(c => { const n = c.codePointAt(0)!; return n >= 32 && !(n >= 127 && n <= 159); }).join("");

export const markerWindowProperty = oracleProperty({
  id: LAW,
  law: {
    statement: "For every start marker completed within100ms of its initial ESC, before the deadline callback, logical paste stays isolated through delayed payload/end fragments; standalone Escape resolves at that deadline, and start fragments cannot reset it.",
    authority: "Maintainer100ms selection2026-12-09; specs/hars-28/request.md C2 and decisions.md superseding timing decision.",
    limits: "Deterministic timer/input event ordering, not hard real-time scheduler latency. Expired incomplete prefixes retain unframed semantics; their exact key grouping is free.",
  },
  owns: ["src/overlays/bracketed-paste.ts"],
  histories: {
    arbitrary: historyArb, runs: 80, fixedSeeds: [20261209, 20261210], bases: 1,
    states: ["accepted-frame", "expired-window", "standalone-escape", "pending-disposal", "active-base", "fresh-marker-window"],
    constructed: [{
      name: "deadline-ordering-all-splits-and-active-base",
      enters: ["accepted-frame", "expired-window", "standalone-escape", "pending-disposal", "active-base"],
      build: generated => ({ ...generated, cases: [
        ...[1, 2, 3, 4, 5].map(cut => ({ kind: "frame" as const, cuts: [cut], completeAt: 99, inputFirst: false, payload: "du\tmmy?\r\x13", delay: 1000 })),
        { kind: "frame" as const, cuts: [1, 2, 3, 4, 5], completeAt: 100, inputFirst: true, payload: "at-deadline", delay: 2000 },
        { kind: "frame" as const, cuts: [1, 2, 3, 4, 5], completeAt: 100, inputFirst: false, payload: "after-deadline", delay: 0 },
        { kind: "frame" as const, cuts: [1, 2, 3, 4, 5], completeAt: 120, inputFirst: false, payload: "no-reset", delay: 0 },
        { kind: "escape" as const }, { kind: "destroy" as const },
        ...generated.cases,
      ] }),
    }, ...(["flush", "frame"] as const).map(reuseAfter => ({
      name: `fresh-marker-window-after-${reuseAfter}`,
      enters: ["fresh-marker-window"],
      build: (generated: History) => ({ ...generated, reuseAfter, cases: [{ kind: "escape" as const }, ...generated.cases] }),
    }))],
  },
  model: history => history.cases.map(c => ({
    accepted: c.kind === "frame" && (c.completeAt < 100 || c.completeAt === 100 && c.inputFirst),
    text: c.kind === "frame" ? logicalText(c.payload) : "",
    resolved: history.reuseAfter === "flush" ? [{ key: "\x1b" }] : [{ paste: "repeat" }],
  })),
  reached: (history, trace) => {
    const states = new Set<string>();
    for (const [i, c] of history.cases.entries()) {
      const raw = trace.find(o => o.checkpoint === `case-${i}`)?.value as Result | undefined;
      if (!raw) continue;
      if (i >= 10) states.add("active-base");
      if (c.kind === "frame" && raw.inserted.some(e => "paste" in e) && !raw.atDeadline.length && !raw.beforeEnd.length) states.add("accepted-frame");
      if (c.kind === "frame" && raw.atDeadline.some(e => "key" in e)) states.add("expired-window");
      if (c.kind === "escape" && raw.atDeadline.some(e => "key" in e && e.key === "\x1b")) states.add("standalone-escape");
      if (c.kind === "destroy" && !raw.atDeadline.length && !raw.neighbor.length && !raw.afterDestroy.length) states.add("pending-disposal");
      if (raw.fresh?.resolved.length && !raw.fresh.early.length && raw.fresh.atDeadline.some(e => "key" in e && e.key === "\x1b")) states.add("fresh-marker-window");
    }
    return [...states];
  },
  driver: async (history, observe) => {
    const clock = useOracleClock({ maxTimers: 1000 });
    try {
      for (const [i, c] of history.cases.entries()) {
        const events: PasteStreamEvent[] = [], early: PasteStreamEvent[] = [];
        const buffer = new BracketedPasteBuffer({ onEvent: e => events.push(e) });
        const began = Date.now();
        let atDeadline: PasteStreamEvent[] = [], beforeEnd: PasteStreamEvent[] = [], inserted: PasteStreamEvent[] = [];
        let fresh: Result["fresh"] = null;
        const accepted = c.kind === "frame" && (c.completeAt < 100 || c.completeAt === 100 && c.inputFirst);
        try {
          if (c.kind === "frame") {
            const cuts = [...new Set([...(c.cuts.length ? c.cuts : [1]), 6])].sort((a, b) => a - b);
            const initial = cuts[0]!;
            const callbacks = () => {
              let previous = initial;
              for (const [j, cut] of cuts.slice(1).entries()) {
                const start = previous, at = Math.floor(c.completeAt * (j + 1) / (cuts.length - 1));
                setTimeout(() => {
                  buffer.push(START.slice(start, cut));
                  if (Date.now() - began < 100) early.push(...events.splice(0));
                }, at);
                previous = cut;
              }
            };
            if (c.inputFirst) callbacks();
            buffer.push(START.slice(0, initial));
            if (!c.inputFirst) callbacks();
            early.push(...events.splice(0));
            await vi.advanceTimersByTimeAsync(100);
            atDeadline = [...events];
            await vi.advanceTimersByTimeAsync(Math.max(0, c.completeAt - 100));
            if (accepted) {
              events.length = 0;
              const middle = Math.floor(c.payload.length / 2);
              buffer.push(c.payload.slice(0, middle));
              await vi.advanceTimersByTimeAsync(c.delay);
              buffer.push(c.payload.slice(middle) + END.slice(0, 3));
              await vi.advanceTimersByTimeAsync(c.delay);
              beforeEnd = [...events];
              buffer.push(END.slice(3));
              inserted = [...events];
            }
          } else {
            buffer.push("\x1b");
            await vi.advanceTimersByTimeAsync(c.kind === "destroy" ? 50 : 99);
            early.push(...events);
            if (c.kind === "destroy") buffer.destroy();
            await vi.advanceTimersByTimeAsync(c.kind === "destroy" ? 150 : 1);
            atDeadline = [...events];
          }
          buffer.flush();
          events.length = 0;
          buffer.push(START + "neighbor" + END);
          const neighbor = [...events];
          if (c.kind !== "destroy") {
            events.length = 0;
            buffer.push("\x1b");
            if (history.reuseAfter === "flush") buffer.flush();
            else buffer.push(START.slice(1) + "repeat" + END);
            const resolved = [...events];
            await vi.advanceTimersByTimeAsync(20);
            events.length = 0;
            buffer.push("\x1b");
            await vi.advanceTimersByTimeAsync(99);
            const freshEarly = [...events];
            await vi.advanceTimersByTimeAsync(1);
            fresh = { resolved, early: freshEarly, atDeadline: [...events] };
          }
          events.length = 0;
          buffer.push("\x1b[20");
          buffer.destroy();
          await vi.advanceTimersByTimeAsync(2100);
          buffer.push("\r"); buffer.flush();
          observe(`case-${i}`, { accepted, early, atDeadline, beforeEnd, inserted, neighbor, fresh, afterDestroy: [...events] } satisfies Result);
        } catch (error) {
          observe(`case-${i}-error`, error instanceof Error ? { name: error.name, message: error.message } : { thrown: String(error) });
        } finally { buffer.destroy(); }
      }
    } finally { clock.release(); }
  },
  check: (history, trace, expected) => {
    for (const [i, c] of history.cases.entries()) {
      const checkpoint = `case-${i}`, raw = trace.find(o => o.checkpoint === checkpoint)?.value as Result | undefined;
      const fail = (difference: string) => ({ kind: "violation" as const, checkpoint, law: LAW, difference });
      if (trace.some(o => o.checkpoint === `${checkpoint}-error`)) return fail("scheduled input threw");
      if (!raw) return fail("missing scheduled input observation");
      if (raw.early.length) return fail("input escaped before marker deadline");
      if (raw.afterDestroy.length) return fail("disposed pending input produced effects");
      if (c.kind === "destroy") {
        if (raw.atDeadline.length || raw.neighbor.length) return fail("pending disposal failed to prevent input effects");
      } else if (c.kind === "escape") {
        if (JSON.stringify(raw.atDeadline) !== JSON.stringify([{ key: "\x1b" }])) return fail("standalone Escape did not resolve at100ms");
      } else if (expected[i]!.accepted) {
        if (raw.atDeadline.length || raw.beforeEnd.length) return fail("recognized frame leaked navigation or payload keys");
        if (JSON.stringify(raw.inserted) !== JSON.stringify([{ paste: expected[i]!.text }])) return fail("logical insertion lost across scheduled marker/payload/end fragments");
      } else if (!raw.atDeadline.some(e => "key" in e)) return fail("start fragments reset the initial Escape deadline");
      if (c.kind !== "destroy" && JSON.stringify(raw.neighbor) !== JSON.stringify([{ paste: "neighbor" }])) return fail("expired or completed frame corrupted following logical insertion");
      if (c.kind !== "destroy" && (!raw.fresh || raw.fresh.early.length || JSON.stringify(raw.fresh.atDeadline) !== JSON.stringify([{ key: "\x1b" }]) || JSON.stringify(raw.fresh.resolved) !== JSON.stringify(expected[i]!.resolved))) return fail("resolved input corrupted fresh Escape deadline");
    }
    return { kind: "pass" };
  },
  calibrations: [
    { name: "early-Escape", law: LAW, difference: "before marker deadline", history: { constructed: "deadline-ordering-all-splits-and-active-base" }, corrupt: trace => trace.map(o => o.checkpoint === "case-0" ? { ...o, value: { ...(o.value as Result), early: [{ key: "\x1b" }] } } : o) },
    { name: "logical-text-lost", law: LAW, difference: "logical insertion lost", history: { constructed: "deadline-ordering-all-splits-and-active-base" }, corrupt: trace => trace.map(o => o.checkpoint === "case-0" ? { ...o, value: { ...(o.value as Result), inserted: [] } } : o) },
    { name: "Escape-never-resolves", law: LAW, difference: "standalone Escape", history: { constructed: "deadline-ordering-all-splits-and-active-base" }, corrupt: trace => trace.map(o => o.checkpoint === "case-8" ? { ...o, value: { ...(o.value as Result), atDeadline: [] } } : o) },
    { name: "fresh-Escape-expires-early", law: LAW, difference: "fresh Escape deadline", history: { constructed: "fresh-marker-window-after-flush" }, corrupt: trace => trace.map(o => o.checkpoint === "case-0" ? { ...o, value: { ...(o.value as Result), fresh: { ...(o.value as Result).fresh!, early: [{ key: "\x1b" }] } } } : o) },
    { name: "scheduled-key-throws", law: LAW, difference: "scheduled input threw", history: { constructed: "fresh-marker-window-after-frame" }, corrupt: trace => [...trace, { checkpoint: "case-0-error", value: { name: "Error", message: "dummy scheduled input failure" } }] },
  ],
});
