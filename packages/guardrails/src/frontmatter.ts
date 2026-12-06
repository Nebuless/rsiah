export interface ParsedMarkdownFrontmatter {
  readonly hasFrontmatter: boolean;
  readonly frontmatterRaw: string | null;
  readonly frontmatter: Record<string, unknown> | null;
  readonly body: string;
  readonly frontmatterEndLine: number;
  readonly errors: readonly string[];
}

export interface RoleFrontmatterLintResult {
  readonly valid: boolean;
  readonly filePath: string;
  readonly frontmatter: Record<string, unknown> | null;
  readonly errors: readonly string[];
}

function unquoteScalar(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function hasBalancedQuotes(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"')) {
    return trimmed.length >= 2 && trimmed.endsWith('"');
  }
  if (trimmed.startsWith("'")) {
    return trimmed.length >= 2 && trimmed.endsWith("'");
  }
  return true;
}

function parseYamlScalar(raw: string, lineNum: number, errors: string[]): unknown {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === "null" || trimmed === "~") {
    return null;
  }
  if (trimmed === "true") {
    return true;
  }
  if (trimmed === "false") {
    return false;
  }
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
    return Number(trimmed);
  }
  if (!hasBalancedQuotes(trimmed)) {
    errors.push(`Line ${lineNum}: unterminated quoted string`);
    return trimmed;
  }
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    if (trimmed.startsWith("[") && !trimmed.endsWith("]")) {
      errors.push(`Line ${lineNum}: unterminated inline array`);
      return trimmed;
    }
    if (trimmed.startsWith("{") && !trimmed.endsWith("}")) {
      errors.push(`Line ${lineNum}: unterminated inline object`);
      return trimmed;
    }
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      const inner = trimmed.slice(1, -1).trim();
      if (inner === "") {
        return [];
      }
      return inner
        .split(",")
        .map((item) => parseYamlScalar(item, lineNum, errors));
    }
  }
  return unquoteScalar(trimmed);
}

interface BlockFrame {
  readonly indent: number;
  readonly container: Record<string, unknown> | unknown[];
}

/**
 * Parse YAML frontmatter (`--- ... ---`) and validate basic YAML structure.
 */
export function parseMarkdownFrontmatter(
  markdown: string,
): ParsedMarkdownFrontmatter {
  const lines = markdown.split(/\r?\n/);
  if (lines[0]?.trim() !== "---") {
    return {
      hasFrontmatter: false,
      frontmatterRaw: null,
      frontmatter: null,
      body: markdown,
      frontmatterEndLine: 0,
      errors: [],
    };
  }

  let closingIndex = -1;
  for (let i = 1; i < lines.length; i += 1) {
    const trimmed = lines[i]?.trim();
    if (trimmed === "---" || trimmed === "...") {
      closingIndex = i;
      break;
    }
  }

  if (closingIndex === -1) {
    return {
      hasFrontmatter: true,
      frontmatterRaw: lines.slice(1).join("\n"),
      frontmatter: null,
      body: "",
      frontmatterEndLine: lines.length,
      errors: ["Unterminated YAML frontmatter: missing closing '---'"],
    };
  }

  const fmLines = lines.slice(1, closingIndex);
  const frontmatterRaw = fmLines.join("\n");
  const body = lines.slice(closingIndex + 1).join("\n");
  const errors: string[] = [];
  const root: Record<string, unknown> = {};
  const stack: BlockFrame[] = [{ indent: -1, container: root }];

  for (let i = 0; i < fmLines.length; i += 1) {
    const rawLine = fmLines[i] ?? "";
    const lineNum = i + 2;
    if (rawLine.trim() === "" || rawLine.trim().startsWith("#")) {
      continue;
    }
    if (/^\t+/.test(rawLine)) {
      errors.push(`Line ${lineNum}: tab indentation is invalid in YAML`);
      continue;
    }

    const indentMatch = /^( *)/.exec(rawLine);
    const indent = indentMatch?.[1]?.length ?? 0;
    const trimmed = rawLine.trim();

    while (stack.length > 1) {
      const top = stack[stack.length - 1];
      if (top && indent <= top.indent) {
        stack.pop();
      } else {
        break;
      }
    }

    const currentFrame = stack[stack.length - 1];
    if (!currentFrame) {
      continue;
    }

    if (trimmed.startsWith("- ") || trimmed === "-") {
      if (!Array.isArray(currentFrame.container)) {
        errors.push(`Line ${lineNum}: unexpected sequence item outside list`);
        continue;
      }
      const itemRaw = trimmed === "-" ? "" : trimmed.slice(2).trim();
      currentFrame.container.push(parseYamlScalar(itemRaw, lineNum, errors));
      continue;
    }

    const colonIndex = trimmed.indexOf(":");
    if (colonIndex <= 0) {
      errors.push(`Line ${lineNum}: expected 'key: value' mapping entry`);
      continue;
    }

    const key = trimmed.slice(0, colonIndex).trim();
    if (!/^[A-Za-z0-9_.-]+$/.test(key)) {
      errors.push(`Line ${lineNum}: invalid YAML key '${key}'`);
      continue;
    }

    if (Array.isArray(currentFrame.container)) {
      errors.push(`Line ${lineNum}: mapping key inside sequence is unsupported`);
      continue;
    }

    if (Object.prototype.hasOwnProperty.call(currentFrame.container, key)) {
      errors.push(`Line ${lineNum}: duplicate YAML key '${key}'`);
      continue;
    }

    const rest = trimmed.slice(colonIndex + 1).trim();
    if (rest === "") {
      // Peek ahead to decide whether this nested block is a list or a mapping.
      let nextContainer: Record<string, unknown> | unknown[] = {};
      for (let j = i + 1; j < fmLines.length; j += 1) {
        const peek = fmLines[j] ?? "";
        if (peek.trim() === "" || peek.trim().startsWith("#")) {
          continue;
        }
        const peekIndent = /^( *)/.exec(peek)?.[1]?.length ?? 0;
        if (peekIndent > indent && peek.trim().startsWith("-")) {
          nextContainer = [];
        }
        break;
      }
      currentFrame.container[key] = nextContainer;
      stack.push({ indent, container: nextContainer });
    } else {
      currentFrame.container[key] = parseYamlScalar(rest, lineNum, errors);
    }
  }

  return {
    hasFrontmatter: true,
    frontmatterRaw,
    frontmatter: errors.length === 0 ? root : null,
    body,
    frontmatterEndLine: closingIndex + 1,
    errors,
  };
}

/**
 * Validate a `roles/*.md` file's YAML frontmatter syntax and expected fields.
 */
export function lintRoleMarkdown(
  filePath: string,
  markdown: string,
): RoleFrontmatterLintResult {
  const parsed = parseMarkdownFrontmatter(markdown);
  const errors = [...parsed.errors];

  if (!parsed.hasFrontmatter) {
    errors.push("Role file must start with YAML frontmatter delimited by '---'");
  }

  const fm = parsed.frontmatter;
  if (fm) {
    if (typeof fm["name"] !== "string" || fm["name"].trim().length === 0) {
      errors.push("Role frontmatter 'name' must be a non-empty string");
    }
    if (fm["model"] !== undefined && typeof fm["model"] !== "string") {
      errors.push("Role frontmatter 'model' must be a string or alias");
    }
    if (fm["description"] !== undefined && typeof fm["description"] !== "string") {
      errors.push("Role frontmatter 'description' must be a string");
    }
    if (fm["readOnly"] !== undefined && typeof fm["readOnly"] !== "boolean") {
      errors.push("Role frontmatter 'readOnly' must be a boolean");
    }
    if (fm["tools"] !== undefined && !Array.isArray(fm["tools"])) {
      errors.push("Role frontmatter 'tools' must be a list of tool names");
    }
  }

  return {
    valid: errors.length === 0,
    filePath,
    frontmatter: fm,
    errors,
  };
}
