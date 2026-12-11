import {
  BRACKETED_PASTE_END,
  BRACKETED_PASTE_START,
  BracketedPasteBuffer,
  decodePrintableText,
  type PasteStreamEvent,
} from "./bracketed-paste.js";
import { isBackspaceKey, isEscapeKey } from "./overlay-frame.js";

const DISALLOWED_MULTILINE_PASTE_CONTROLS_RE =
  // oxlint-disable-next-line no-control-regex
  /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;
const C1_CONTROL_BYTE_RE = /[\x80-\x9f]/;

/**
 * Strip disallowed C0, DEL, and C1 control bytes from multiline editor paste
 * payloads while preserving `\t`, `\n`, and `\r`.
 */
export function sanitizeMultilinePaste(text: string): string {
  return text.replace(DISALLOWED_MULTILINE_PASTE_CONTROLS_RE, "");
}

export interface NonTextPasteAdapterOptions {
  onKey: (key: string) => void;
}

/**
 * Shared input adapter for non-text overlays and dashboards. Buffers terminal
 * chunks through `BracketedPasteBuffer` and discards paste payloads so pasted
 * characters never trigger keybindings or close/navigation actions.
 */
export class NonTextPasteAdapter {
  private readonly pasteBuffer: BracketedPasteBuffer;

  constructor(options: NonTextPasteAdapterOptions) {
    this.pasteBuffer = new BracketedPasteBuffer({
      onEvent: (event) => {
        if (event.paste === undefined) {
          options.onKey(event.key);
        }
      },
    });
  }

  push(data: string): void {
    this.pasteBuffer.push(data);
  }

  dispose(): void {
    this.pasteBuffer.destroy();
  }
}

export interface SingleLineTextInputAdapterOptions {
  isTextActive?: () => boolean;
  onAppendText: (text: string) => void;
  onBackspace: () => void;
  onKey: (key: string) => void;
}

/**
 * Shared input adapter for single-line text-entry menus, drawers, and modal
 * edit fields. Handles chunked bracketed paste, single-key decoding,
 * backspace, and non-text mode paste isolation under one boundary.
 */
export class SingleLineTextInputAdapter {
  private readonly pasteBuffer: BracketedPasteBuffer;

  constructor(options: SingleLineTextInputAdapterOptions) {
    this.pasteBuffer = new BracketedPasteBuffer({
      onEvent: (event) => {
        const active = options.isTextActive ? options.isTextActive() : true;
        if (event.paste !== undefined) {
          if (active && event.paste.length > 0) {
            options.onAppendText(event.paste);
          }
          return;
        }
        if (active) {
          if (isBackspaceKey(event.key)) {
            options.onBackspace();
            return;
          }
          const text = decodePrintableText(event.key);
          if (text !== undefined) {
            options.onAppendText(text);
            return;
          }
        }
        options.onKey(event.key);
      },
    });
  }

  push(data: string): void {
    this.pasteBuffer.push(data);
  }

  flush(): void {
    this.pasteBuffer.flush();
  }

  dispose(): void {
    this.pasteBuffer.destroy();
  }
}

export interface EditorPasteAdapterOptions {
  hasAutocomplete: () => boolean;
  closeAutocomplete: () => void;
  forwardWrappedPaste: (wrapped: string) => void;
  requestRender: () => void;
  onKey: (key: string) => void;
}

/**
 * Shared multiline paste and key-gating adapter for `EditorBar`. Closes open
 * autocomplete on paste or standalone Escape, suppresses C1 bytes, wraps
 * sanitized multiline paste for the underlying editor, and triggers renders.
 */
export class EditorPasteAdapter {
  private readonly options: EditorPasteAdapterOptions;
  private readonly pasteBuffer: BracketedPasteBuffer;

  constructor(options: EditorPasteAdapterOptions) {
    this.options = options;
    this.pasteBuffer = new BracketedPasteBuffer({
      sanitizePaste: false,
      onEvent: (event) => this.handlePasteEvent(event),
    });
  }

  private handlePasteEvent(event: PasteStreamEvent): void {
    if (event.paste !== undefined) {
      this.options.closeAutocomplete();
      const cleaned = sanitizeMultilinePaste(event.paste);
      this.options.forwardWrappedPaste(
        `${BRACKETED_PASTE_START}${cleaned}${BRACKETED_PASTE_END}`,
      );
      this.options.requestRender();
      return;
    }
    const key = event.key;
    if (key.length === 0 || C1_CONTROL_BYTE_RE.test(key)) {
      return;
    }
    if (this.options.hasAutocomplete() && isEscapeKey(key)) {
      this.options.closeAutocomplete();
      this.options.requestRender();
      return;
    }
    this.options.onKey(key);
  }

  push(data: string): void {
    this.pasteBuffer.push(data);
  }

  flush(): void {
    this.pasteBuffer.flush();
  }

  dispose(): void {
    this.pasteBuffer.destroy();
  }
}
