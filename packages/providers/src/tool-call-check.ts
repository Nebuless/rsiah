import { randomBytes } from "node:crypto";
import {
  getSupportedThinkingLevels,
  type AiContext,
  type Api,
  type Model,
  type Models,
  type ThinkingLevel,
} from "@harsi/core";

export type ToolCallCheckErrorClass =
  | "auth"
  | "billing"
  | "not_found"
  | "rate_limit"
  | "bad_request"
  | "timeout"
  | "network"
  | "template"
  | "unknown";

export interface ToolCallCheck {
  readonly ok: boolean;
  readonly stage: "request" | "result";
  readonly detail: string;
  readonly errorClass?: ToolCallCheckErrorClass;
  readonly httpStatus?: number;
}

interface ClassifiedError {
  readonly errorClass: ToolCallCheckErrorClass;
  readonly httpStatus?: number;
  readonly detail: string;
}

function extractHttpStatus(err: unknown): number | undefined {
  if (!err || typeof err !== "object") {
    return undefined;
  }
  const rec = err as Record<string, unknown>;
  for (const key of ["status", "statusCode", "httpStatus"]) {
    const val = rec[key];
    if (typeof val === "number" && Number.isInteger(val) && val >= 100 && val <= 599) {
      return val;
    }
  }
  if (rec.cause && typeof rec.cause === "object") {
    const nested = extractHttpStatus(rec.cause);
    if (nested !== undefined) {
      return nested;
    }
  }
  const msg = typeof rec.message === "string" ? rec.message : "";
  const match = /\b(400|401|402|403|404|408|422|429|500|502|503|504)\b/.exec(msg);
  return match ? Number(match[1]) : undefined;
}

function classifyProviderError(err: unknown, aborted: boolean): ClassifiedError {
  if (aborted) {
    return {
      errorClass: "timeout",
      detail: "Check cancelled or timed out.",
    };
  }
  const status = extractHttpStatus(err);
  const rawMsg =
    err instanceof Error
      ? err.message
      : typeof err === "string"
        ? err
        : "";
  const lower = rawMsg.toLowerCase();

  if (
    status === 401 ||
    status === 403 ||
    lower.includes("unauthorized") ||
    lower.includes("invalid api key") ||
    lower.includes("missing api key") ||
    lower.includes("authentication")
  ) {
    return {
      errorClass: "auth",
      ...(status !== undefined ? { httpStatus: status } : {}),
      detail: "Authentication failed (401/403); verify your API key or OAuth credentials.",
    };
  }
  if (
    status === 402 ||
    lower.includes("insufficient") ||
    lower.includes("credit") ||
    lower.includes("billing") ||
    lower.includes("quota exceeded")
  ) {
    return {
      errorClass: "billing",
      ...(status !== undefined ? { httpStatus: status } : {}),
      detail: "Billing or quota error (402); check provider credits or subscription quota.",
    };
  }
  if (status === 404 || lower.includes("model not found") || lower.includes("does not exist")) {
    return {
      errorClass: "not_found",
      ...(status !== undefined ? { httpStatus: status } : {}),
      detail: "Model or endpoint not found (404); verify the model ID and base URL.",
    };
  }
  if (status === 429 || lower.includes("rate limit") || lower.includes("too many requests")) {
    return {
      errorClass: "rate_limit",
      ...(status !== undefined ? { httpStatus: status } : {}),
      detail: "Rate limited (429); retry later or switch to a fallback provider.",
    };
  }
  if (status === 400 || status === 422 || lower.includes("unsupported") || lower.includes("invalid_request")) {
    return {
      errorClass: "bad_request",
      ...(status !== undefined ? { httpStatus: status } : {}),
      detail:
        "Provider rejected request parameters (400/422); check compat flags (reasoning_effort, developer role, tool schema).",
    };
  }
  if (
    lower.includes("econnrefused") ||
    lower.includes("enotfound") ||
    lower.includes("fetch failed") ||
    lower.includes("network") ||
    (status !== undefined && status >= 500)
  ) {
    return {
      errorClass: "network",
      ...(status !== undefined ? { httpStatus: status } : {}),
      detail:
        status !== undefined
          ? `Provider server error (${status}); endpoint may be temporarily unavailable.`
          : "Network or connection error; verify the endpoint URL and connectivity.",
    };
  }
  return {
    errorClass: "unknown",
    ...(status !== undefined ? { httpStatus: status } : {}),
    detail: "Provider request failed; check endpoint and credentials.",
  };
}

function selectProbeThinkingLevel(model: Model<Api>): ThinkingLevel | undefined {
  if (!model.reasoning) {
    return undefined;
  }
  const supported = getSupportedThinkingLevels(model);
  // If the model supports turning thinking off, omit `reasoning` so the API disables it.
  if (supported.includes("off")) {
    return undefined;
  }
  if (supported.includes("minimal")) {
    return "minimal";
  }
  if (supported.includes("low")) {
    return "low";
  }
  return undefined;
}

/** Exercise the configured transport and chat template, not the agent or any host tool. */
export async function checkModelToolCall(
  models: Pick<Models, "completeSimple">,
  model: Model<Api>,
  signal: AbortSignal = AbortSignal.timeout(60_000),
): Promise<ToolCallCheck> {
  const tool = "read_marker";
  const context: AiContext = {
    messages: [
      {
        role: "user",
        content:
          "Call read_marker with slot set to test. Then reply with only the marker returned by the tool.",
        timestamp: Date.now(),
      },
    ],
    tools: [
      {
        name: tool,
        description: "Read the marker for a test slot.",
        parameters: {
          type: "object",
          properties: { slot: { type: "string", enum: ["test"] } },
          required: ["slot"],
          additionalProperties: false,
        },
      },
    ],
  };
  // Reasoning/thinking models (OpenAI o3/o4/gpt-5, Gemini 2.5/3, Synthetic thinking)
  // count internal thought tokens against maxTokens; give them headroom so the tool
  // call and final marker aren't truncated.
  const targetMaxTokens = model.reasoning ? 2048 : 512;
  const probeThinking = selectProbeThinkingLevel(model);
  const options = {
    signal,
    maxTokens: Math.min(targetMaxTokens, model.maxTokens),
    maxRetries: 0,
    ...(probeThinking ? { reasoning: probeThinking } : {}),
  };
  let stage: ToolCallCheck["stage"] = "request";
  const fail = (
    detail: string,
    errorClass: ToolCallCheckErrorClass = "unknown",
    httpStatus?: number,
  ): ToolCallCheck => ({
    ok: false,
    stage,
    detail,
    errorClass,
    ...(httpStatus !== undefined ? { httpStatus } : {}),
  });
  try {
    signal.throwIfAborted();
    const first = await models.completeSimple(model, context, options);
    signal.throwIfAborted();
    if (first.stopReason === "error" || first.stopReason === "aborted") {
      const classified = classifyProviderError(
        first.errorMessage ?? "",
        first.stopReason === "aborted" || signal.aborted,
      );
      return fail(
        classified.errorClass === "unknown"
          ? "Request failed; check endpoint, credentials, and tool support."
          : classified.detail,
        classified.errorClass,
        classified.httpStatus,
      );
    }
    const calls = first.content.filter((part) => part.type === "toolCall");
    const call = calls[0];
    if (
      first.stopReason !== "toolUse" ||
      calls.length !== 1 ||
      !call?.id ||
      call.name !== tool ||
      call.arguments?.slot !== "test" ||
      Object.keys(call.arguments).length !== 1
    ) {
      return fail(
        "Expected one native read_marker call with the requested argument; check the tool-call template.",
        "template",
      );
    }
    stage = "result";
    // Unknown until the result arrives. An endpoint that drops tool-result messages cannot pass by echoing the prompt.
    const marker = randomBytes(6).toString("hex");
    context.messages.push(first, {
      role: "toolResult",
      toolCallId: call.id,
      toolName: tool,
      content: [{ type: "text", text: marker }],
      isError: false,
      timestamp: Date.now(),
    });
    const second = await models.completeSimple(model, context, options);
    signal.throwIfAborted();
    if (second.stopReason === "error" || second.stopReason === "aborted") {
      const classified = classifyProviderError(
        second.errorMessage ?? "",
        second.stopReason === "aborted" || signal.aborted,
      );
      return fail(
        classified.errorClass === "unknown"
          ? "Provider failed to complete the tool-result turn."
          : classified.detail,
        classified.errorClass,
        classified.httpStatus,
      );
    }
    const reply = second.content
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("")
      .trim();
    if (
      second.stopReason !== "stop" ||
      second.content.some((part) => part.type === "toolCall") ||
      reply !== marker
    ) {
      return fail(
        "The final reply did not return the synthetic tool result as requested.",
        "template",
      );
    }
    return {
      ok: true,
      stage,
      detail: "Native tool call, arguments, and tool-result reply verified.",
    };
  } catch (err) {
    // Provider exceptions can contain request headers, URLs, or arbitrary remote text.
    const classified = classifyProviderError(err, signal.aborted);
    return fail(classified.detail, classified.errorClass, classified.httpStatus);
  }
}
