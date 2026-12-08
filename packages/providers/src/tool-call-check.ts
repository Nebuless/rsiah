import { randomBytes } from "node:crypto";
import type { AiContext, Api, Model, Models } from "@harsi/core";

export interface ToolCallCheck {
  readonly ok: boolean;
  readonly stage: "request" | "result";
  readonly detail: string;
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
  const options = {
    signal,
    maxTokens: Math.min(512, model.maxTokens),
    maxRetries: 0,
  };
  let stage: ToolCallCheck["stage"] = "request";
  const fail = (detail: string): ToolCallCheck => ({
    ok: false,
    stage,
    detail,
  });
  try {
    signal.throwIfAborted();
    const first = await models.completeSimple(model, context, options);
    signal.throwIfAborted();
    if (first.stopReason === "error" || first.stopReason === "aborted") {
      return fail(
        "Request failed; check endpoint, credentials, and tool support.",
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
    if (second.stopReason === "error" || second.stopReason === "aborted")
      return fail("Provider failed to complete the tool-result turn.");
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
      );
    }
    return {
      ok: true,
      stage,
      detail: "Native tool call, arguments, and tool-result reply verified.",
    };
  } catch {
    // Provider exceptions can contain request headers, URLs, or arbitrary remote text.
    return fail(
      signal.aborted
        ? "Check cancelled or timed out."
        : "Provider request failed; check endpoint and credentials.",
    );
  }
}
