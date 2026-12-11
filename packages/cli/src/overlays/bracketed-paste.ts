import { StdinBuffer, decodePrintableKey } from "@earendil-works/pi-tui";

export const BRACKETED_PASTE_START = "\x1b[200~";
export const BRACKETED_PASTE_END = "\x1b[201~";
export const DEFAULT_INCOMPLETE_TIMEOUT_MS = 50;

export type PasteStreamEvent =
  | { readonly paste: string; readonly key?: never }
  | { readonly key: string; readonly paste?: never };

export interface BracketedPasteBufferOptions {
  readonly sanitizePaste?: boolean;
  readonly onEvent?: (event: PasteStreamEvent) => void;
}

const DISALLOWED_PASTE_CONTROLS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/;
const SINGLE_LINE_CONTROL_RE = /[\x00-\x1f\x7f-\x9f]/g;
const C1_BYTE_RE = /[\x80-\x9f]/;
const ESC_OR_C1_RE = /[\x1b\x80-\x9f]/;

/**
 * Strip C0 control bytes, DEL, and C1 controls (0x80-0x9f) from single-line pasted menu text.
 */
export function sanitizeSingleLinePaste(raw: string): string {
  return raw.replace(SINGLE_LINE_CONTROL_RE, "");
}

/**
 * Remove the last Unicode scalar value without leaving a broken UTF-16 surrogate.
 */
export function popLastCodePoint(text: string): string {
  const chars = Array.from(text);
  chars.pop();
  return chars.join("");
}

/**
 * Per-input stream buffer wrapping `@earendil-works/pi-tui`'s `StdinBuffer`.
 * Reassembles split `\x1b[200~...\x1b[201~` sequences, detects unframed multi-char
 * plain paste, isolates paste payloads from key actions, and recovers stale CSI
 * prefixes via bounded timers or abortive ESC.
 */
export class BracketedPasteBuffer {
  private readonly sanitizePaste: boolean;
  private readonly onEvent?: (event: PasteStreamEvent) => void;
  private readonly stdinBuffer: StdinBuffer;
  private inPaste = false;
  private markerPrefix = "";
  private markerTimer: ReturnType<typeof setTimeout> | undefined;
  private pasteEndTail = "";
  private c1CsiBuffer = "";
  private c1Timer: ReturnType<typeof setTimeout> | undefined = undefined;
  private collecting: PasteStreamEvent[] | null = null;
  private destroyed = false;

  constructor(options: BracketedPasteBufferOptions = {}) {
    this.sanitizePaste = options.sanitizePaste ?? true;
    this.onEvent = options.onEvent;
    this.stdinBuffer = new StdinBuffer();
    this.stdinBuffer.on("data", (seq) => {
      this.emit({ key: seq });
    });
    this.stdinBuffer.on("paste", (content) => {
      this.inPaste = false;
      this.pasteEndTail = "";
      this.emit({ paste: this.formatPaste(content) });
    });
  }

  private formatPaste(raw: string): string {
    return this.sanitizePaste ? sanitizeSingleLinePaste(raw) : raw;
  }

  private emit(event: PasteStreamEvent): void {
    if (this.collecting !== null) {
      this.collecting.push(event);
    }
    this.onEvent?.(event);
  }

  private clearTimers(...timers: Array<"c1Timer" | "markerTimer">): void {
    for (const timer of timers) {
      clearTimeout(this[timer]);
      this[timer] = undefined;
    }
  }

  private flushC1Csi(): void {
    if (this.c1CsiBuffer.length > 0) {
      const seq = this.c1CsiBuffer;
      this.c1CsiBuffer = "";
      this.emit({ key: seq });
    }
  }

  private scheduleC1Timeout(): void {
    this.clearTimers("c1Timer");
    this.c1Timer = setTimeout(() => {
      this.c1Timer = undefined;
      this.flushC1Csi();
    }, DEFAULT_INCOMPLETE_TIMEOUT_MS);
  }

  private flushPendingStdinBuffer(): void {
    this.clearTimers("markerTimer");
    if (this.markerPrefix) {
      const prefix = this.markerPrefix;
      this.markerPrefix = "";
      this.stdinBuffer.process(prefix);
    }
    for (const seq of this.stdinBuffer.flush()) {
      this.emit({ key: seq });
    }
  }

  private feedStdinSegment(seg: string): void {
    const marker = this.markerPrefix + seg;
    if (marker !== BRACKETED_PASTE_START && BRACKETED_PASTE_START.startsWith(marker)) {
      this.markerPrefix = marker;
      // One deadline from the initial ESC; later fragments never renew it.
      this.markerTimer ??= setTimeout(() => this.flushPendingStdinBuffer(), 100);
      return;
    }
    this.markerPrefix = "";
    this.clearTimers("markerTimer");
    if (marker.includes(BRACKETED_PASTE_START)) {
      this.inPaste = true;
    }
    this.stdinBuffer.process(marker);
  }

  flush(): PasteStreamEvent[] {
    if (this.destroyed) {
      return [];
    }
    const events: PasteStreamEvent[] = [];
    this.collecting = events;
    try {
      this.flushC1Csi();
      this.flushPendingStdinBuffer();
    } finally {
      this.collecting = null;
    }
    return events;
  }

  destroy(): void {
    this.destroyed = true;
    this.clearTimers("c1Timer", "markerTimer");
    this.markerPrefix = "";
    this.stdinBuffer.destroy();
  }

  push(data: string): PasteStreamEvent[] {
    if (this.destroyed || data.length === 0) {
      return [];
    }
    const events: PasteStreamEvent[] = [];
    this.collecting = events;
    try {
      if (
        !this.inPaste &&
        this.markerPrefix.length === 0 &&
        this.c1CsiBuffer.length === 0 &&
        this.stdinBuffer.getBuffer().length === 0
      ) {
        const codePoints = Array.from(data);
        if (codePoints.length === 1 && data !== "\x1b" && !C1_BYTE_RE.test(data)) {
          this.emit({ key: data });
          return events;
        }
        if (!DISALLOWED_PASTE_CONTROLS_RE.test(data)) {
          this.emit({ paste: this.formatPaste(data) });
          return events;
        }
      }

      let cursor = 0;
      while (cursor < data.length) {
        if (this.inPaste) {
          const rest = data.slice(cursor);
          const combinedEnd = this.pasteEndTail + rest;
          const endPos = combinedEnd.indexOf(BRACKETED_PASTE_END);
          if (endPos !== -1) {
            const endAfterCursor =
              cursor +
              endPos +
              BRACKETED_PASTE_END.length -
              this.pasteEndTail.length;
            const seg = data.slice(cursor, endAfterCursor);
            this.stdinBuffer.process(seg);
            cursor = endAfterCursor;
            continue;
          }
          this.pasteEndTail = combinedEnd.slice(1 - BRACKETED_PASTE_END.length);
          this.stdinBuffer.process(rest);
          break;
        }

        const ch = data[cursor]!;
        const code = ch.charCodeAt(0);
        if (this.c1CsiBuffer.length > 0) {
          if (code >= 0x20 && code <= 0x3f) {
            this.c1CsiBuffer += ch;
            cursor += 1;
            continue;
          }
          if (code >= 0x40 && code <= 0x7e) {
            const seq = this.c1CsiBuffer + ch;
            this.c1CsiBuffer = "";
            cursor += 1;
            this.emit({ key: seq });
            continue;
          }
          this.flushC1Csi();
        }

        if (ESC_OR_C1_RE.test(ch)) {
          this.flushPendingStdinBuffer();
        }
        if (code === 0x9b) {
          this.c1CsiBuffer = ch;
          cursor += 1;
          continue;
        }
        const tail = data.slice(cursor + 1);
        const tailMatch = ESC_OR_C1_RE.exec(tail);
        const seg = tailMatch
          ? ch + tail.slice(0, tailMatch.index)
          : data.slice(cursor);
        this.feedStdinSegment(seg);
        cursor += seg.length;
      }

      if (this.c1CsiBuffer.length > 0) {
        this.scheduleC1Timeout();
      }
    } finally {
      this.collecting = null;
    }
    return events;
  }
}

/**
 * Decode a single printable character (raw, Kitty, or modifyOtherKeys) or a
 * plain pasted chunk without disallowed control bytes. Returns `undefined` for
 * empty strings, C0/DEL/C1 controls, and control-only plain pastes such as `\r\n`.
 */
export function decodePrintableText(data: string): string | undefined {
  const decoded = decodePrintableKey(data);
  if (decoded !== undefined) {
    return decoded;
  }
  if (DISALLOWED_PASTE_CONTROLS_RE.test(data)) {
    return undefined;
  }
  const sanitized = sanitizeSingleLinePaste(data);
  return sanitized.length > 0 ? sanitized : undefined;
}
