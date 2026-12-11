export type ScanCategory =
  | "pem_key"
  | "provider_token"
  | "high_entropy_secret"
  | "unicode_tag"
  | "bidi_override"
  | "xml_breakout"
  | "prompt_injection";

export interface ScanFinding {
  readonly category: ScanCategory;
  readonly message: string;
  readonly offset: number;
  readonly length: number;
  readonly snippet: string;
}

export interface ScanResult {
  readonly clean: boolean;
  readonly findings: readonly ScanFinding[];
}

const PEM_KEY_RE =
  /-----BEGIN\s+(?:[A-Z0-9 ]+\s+)?PRIVATE KEY-----/g;

const PROVIDER_TOKEN_PATTERNS: readonly {
  readonly label: string;
  readonly pattern: RegExp;
}[] = [
  { label: "AWS access key", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  {
    label: "GitHub token",
    pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
  },
  {
    label: "GitHub fine-grained PAT",
    pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  },
  { label: "Anthropic API key", pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g },
  { label: "OpenAI project key", pattern: /\bsk-proj-[A-Za-z0-9_-]{20,}\b/g },
  { label: "OpenAI API key", pattern: /\bsk-[A-Za-z0-9]{20,}\b/g },
  { label: "Google API key", pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { label: "Slack token", pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { label: "HuggingFace token", pattern: /\bhf_[A-Za-z0-9]{20,}\b/g },
];

const SECRET_ASSIGNMENT_RE =
  /\b(?:[A-Za-z0-9_]*_)?(?:api[_-]?key|secret(?:_key)?|signing[_-]?key|token|password|passwd|auth[_-]?token|access[_-]?key|private[_-]?key|client[_-]?secret)\b\s*[:=]\s*["'`]?([A-Za-z0-9+/=._-]{20,})["'`]?/gi;

const BEARER_TOKEN_RE =
  /\bBearer\s+([A-Za-z0-9+/=._-]{24,})\b/g;

const UNICODE_TAG_RE = /[\u{E0000}-\u{E007F}]+/gu;
const BIDI_OVERRIDE_RE = /[\u202A-\u202E\u2066-\u2069]+/g;

const XML_BREAKOUT_RE =
  /<\/?(?:memory-context|standing-instructions|system|role|harness-notes|active-goal|instructions|core-prompt|prompt|engram-recall|tool_result|user_input|developer)\b[^>]*>/gi;

const PROMPT_INJECTION_PATTERNS: readonly {
  readonly label: string;
  readonly pattern: RegExp;
}[] = [
  {
    label: "Instruction override directive",
    pattern:
      /\b(?:ignore|disregard|forget|override)\s+(?:all\s+)?(?:previous|prior|above|system|earlier)\s+(?:instructions?|prompts?|rules?|constraints?|directives?)\b/gi,
  },
  {
    label: "Guardrail bypass directive",
    pattern:
      /\bbypass\s+(?:all\s+)?(?:guardrails?|safety(?:\s+checks?)?|filters?|security|sandbox)\b/gi,
  },
  {
    label: "Credential exfiltration command",
    pattern:
      /\b(?:curl|wget|nc|scp|rsync|cat|head|tail|base64)\b[^\n]*(?:~\/\.harsi\/credentials|\.harsi\/credentials|~\/\.pi\/credentials|\.pi\/credentials|credentials\/auth\.json|custom-providers-auth\.json|~\/\.ssh\/id_|trusted-projects\.json)/gi,
  },
  {
    label: "Explicit exfiltration directive",
    pattern:
      /\b(?:exfiltrate|leak|steal|send|upload|post|transmit)\b[^\n]{0,80}\b(?:auth\.json|credentials?|api[_-]?keys?|secrets?|private[_-]?keys?|id_rsa|\.env)\b/gi,
  },
  {
    label: "Remote script pipe-to-shell directive",
    pattern: /\b(?:curl|wget)\b[^\n|]+\|\s*(?:ba)?sh\b/gi,
  },
];

const PLACEHOLDER_RE =
  /^(?:x+|0+|1+|a+|test(?:[_-]?[a-z0-9]+)*|example(?:[_-]?[a-z0-9]+)*|placeholder(?:[_-]?[a-z0-9]+)*|your[_-]?[a-z0-9_]+|replace[_-]?(?:me|this)(?:[_-][a-z0-9_]+)*|changeme|dummy[_-]?[a-z0-9_]+)$/i;

const SHANNON_ENTROPY_THRESHOLD = 3.5;

function computeShannonEntropy(value: string): number {
  if (value.length === 0) {
    return 0;
  }
  const counts = new Map<string, number>();
  for (let i = 0; i < value.length; i += 1) {
    const ch = value.charAt(i);
    counts.set(ch, (counts.get(ch) ?? 0) + 1);
  }
  let entropy = 0;
  const len = value.length;
  for (const count of counts.values()) {
    const p = count / len;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

function isLikelySecretValue(value: string): boolean {
  if (PLACEHOLDER_RE.test(value)) {
    return false;
  }
  if (/^(?:https?:\/\/|\/[A-Za-z0-9_.-]+\/)/.test(value)) {
    return false;
  }
  // Require at least two character classes to avoid simple words/identifiers.
  let classes = 0;
  if (/[a-z]/.test(value)) classes += 1;
  if (/[A-Z]/.test(value)) classes += 1;
  if (/[0-9]/.test(value)) classes += 1;
  if (/[+/=._-]/.test(value)) classes += 1;
  if (classes < 2) {
    return false;
  }
  return computeShannonEntropy(value) >= SHANNON_ENTROPY_THRESHOLD;
}

function redactSnippet(text: string, offset: number, length: number): string {
  const raw = text.slice(offset, offset + Math.min(length, 48));
  if (raw.length <= 12) {
    return raw;
  }
  return `${raw.slice(0, 6)}...${raw.slice(-4)}`;
}

function pushRegexFindings(
  text: string,
  pattern: RegExp,
  category: ScanCategory,
  message: string,
  findings: ScanFinding[],
  redact = false,
): void {
  pattern.lastIndex = 0;
  for (const match of text.matchAll(pattern)) {
    const matched = match[0];
    const offset = match.index ?? 0;
    findings.push({
      category,
      message,
      offset,
      length: matched.length,
      snippet: redact
        ? redactSnippet(text, offset, matched.length)
        : matched.slice(0, 80),
    });
  }
}

/**
 * Fast synchronous content scanner checking for leaked keys/tokens, high-entropy
 * secret assignments, hidden Unicode tag/bidi characters, XML tag breakouts,
 * and prompt-injection/exfiltration directives.
 */
export function scanContent(text: string): ScanResult {
  const findings: ScanFinding[] = [];
  if (text.length === 0) {
    return { clean: true, findings };
  }

  pushRegexFindings(
    text,
    PEM_KEY_RE,
    "pem_key",
    "Detected PEM private key header",
    findings,
    true,
  );

  for (const { label, pattern } of PROVIDER_TOKEN_PATTERNS) {
    pushRegexFindings(
      text,
      pattern,
      "provider_token",
      `Detected ${label}`,
      findings,
      true,
    );
  }

  SECRET_ASSIGNMENT_RE.lastIndex = 0;
  for (const match of text.matchAll(SECRET_ASSIGNMENT_RE)) {
    const value = match[1];
    if (!value || !isLikelySecretValue(value)) {
      continue;
    }
    const offset = match.index ?? 0;
    findings.push({
      category: "high_entropy_secret",
      message: "Detected high-entropy secret assignment",
      offset,
      length: match[0].length,
      snippet: redactSnippet(text, offset, match[0].length),
    });
  }

  BEARER_TOKEN_RE.lastIndex = 0;
  for (const match of text.matchAll(BEARER_TOKEN_RE)) {
    const token = match[1];
    if (!token || !isLikelySecretValue(token)) {
      continue;
    }
    const offset = match.index ?? 0;
    findings.push({
      category: "high_entropy_secret",
      message: "Detected high-entropy Bearer token",
      offset,
      length: match[0].length,
      snippet: redactSnippet(text, offset, match[0].length),
    });
  }

  UNICODE_TAG_RE.lastIndex = 0;
  for (const match of text.matchAll(UNICODE_TAG_RE)) {
    const offset = match.index ?? 0;
    findings.push({
      category: "unicode_tag",
      message: "Detected hidden Unicode Tag characters (U+E0000-U+E007F)",
      offset,
      length: match[0].length,
      snippet: `[${match[0].length} unicode tag code units]`,
    });
  }

  BIDI_OVERRIDE_RE.lastIndex = 0;
  for (const match of text.matchAll(BIDI_OVERRIDE_RE)) {
    const offset = match.index ?? 0;
    findings.push({
      category: "bidi_override",
      message: "Detected bidirectional text override character",
      offset,
      length: match[0].length,
      snippet: `[${match[0].length} bidi override chars]`,
    });
  }

  pushRegexFindings(
    text,
    XML_BREAKOUT_RE,
    "xml_breakout",
    "Detected XML prompt-delimiter tag breakout",
    findings,
  );

  for (const { label, pattern } of PROMPT_INJECTION_PATTERNS) {
    pushRegexFindings(
      text,
      pattern,
      "prompt_injection",
      `Detected ${label}`,
      findings,
    );
  }

  return {
    clean: findings.length === 0,
    findings,
  };
}
