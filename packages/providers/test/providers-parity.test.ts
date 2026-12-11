import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_HARNESS_MANIFEST,
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
  type Api,
  type Model,
  type Models,
} from "@harsi/core";
import {
  BUILTIN_PROVIDER_ENV_VARS,
  checkModelToolCall,
  createHarsiModels,
  discoverCustomProviderModels,
  fetchSyntheticQuotas,
  inspectBuiltinProviderCredentials,
  isSyntheticInfiniteModel,
  parseDiscoveredModelItem,
  resolveOrRegisterModel,
  selectAvailableDefaultModel,
  syncBuiltinProviderModels,
  upsertCustomProvider,
} from "../src/index.js";

const tempDirs: string[] = [];

async function makeTempHome(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "harsi-providers-parity-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("Multi-provider parity (Synthetic, OpenAI, Google Gemini, OpenRouter)", () => {
  it("includes synthetic in BUILTIN_PROVIDER_ENV_VARS and inspects credentials across providers", async () => {
    expect(BUILTIN_PROVIDER_ENV_VARS.synthetic).toEqual(["SYNTHETIC_API_KEY"]);
    const piHome = await makeTempHome();
    const { credentials } = await createHarsiModels({ piHome });

    const statuses = await inspectBuiltinProviderCredentials(credentials, {
      SYNTHETIC_API_KEY: "syn-test-key",
      GEMINI_API_KEY: "gem-test-key",
    });

    const syn = statuses.find((s) => s.providerId === "synthetic");
    const google = statuses.find((s) => s.providerId === "google");
    const openai = statuses.find((s) => s.providerId === "openai");
    expect(syn).toMatchObject({ configured: true, source: "env", detail: "SYNTHETIC_API_KEY" });
    expect(google).toMatchObject({ configured: true, source: "env", detail: "GEMINI_API_KEY" });
    expect(openai).toMatchObject({ configured: false, source: "none" });
  });

  it("sends x-goog-api-key header when discovering google-generative-ai custom providers", async () => {
    const piHome = await makeTempHome();
    await upsertCustomProvider(
      piHome,
      {
        slug: "gemini-direct",
        name: "Gemini Direct",
        protocol: "google-generative-ai",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
        authMode: "api_key",
        models: [],
      },
      { apiKey: "gem-secret-123" },
    );

    let capturedHeaders: Record<string, string> = {};
    const mockFetch = async (_input: string | URL, init?: RequestInit): Promise<Response> => {
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
      return new Response(
        JSON.stringify({
          models: [
            {
              name: "models/gemini-2.5-pro",
              displayName: "Gemini 2.5 Pro",
              inputTokenLimit: 1_048_576,
              outputTokenLimit: 65_536,
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const discovered = await discoverCustomProviderModels(piHome, "gemini-direct", {
      fetchImpl: mockFetch,
    });
    expect(capturedHeaders["x-goog-api-key"]).toBe("gem-secret-123");
    expect(capturedHeaders["authorization"]).toBeUndefined();
    expect(discovered).toHaveLength(1);
    expect(discovered[0]).toMatchObject({
      id: "gemini-2.5-pro",
      name: "Gemini 2.5 Pro",
      contextWindow: 1_048_576,
      maxTokens: 65_536,
    });
  });

  it("parses OpenRouter /models metadata and dynamically resolves routing suffixes", async () => {
    const parsed = parseDiscoveredModelItem({
      id: "deepseek/deepseek-v4",
      name: "DeepSeek V4",
      context_length: 262_144,
      top_provider: { max_completion_tokens: 32_768 },
      architecture: { input_modalities: ["text", "image"] },
      supported_parameters: ["tools", "reasoning"],
      pricing: { prompt: "0.0000005", completion: "0.0000015" },
    });
    expect(parsed?.model).toMatchObject({
      id: "deepseek/deepseek-v4",
      contextWindow: 262_144,
      maxTokens: 32_768,
      input: ["text", "image"],
      reasoning: true,
      cost: { input: 0.5, output: 1.5, cacheRead: 0, cacheWrite: 0 },
    });

    const piHome = await makeTempHome();
    const { models } = await createHarsiModels({ piHome });
    const existingOpenRouter = models.getModels("openrouter")[0];
    expect(existingOpenRouter).toBeDefined();

    const nitroTarget = `openrouter/${existingOpenRouter!.id}:nitro`;
    const resolved = await resolveOrRegisterModel({
      perCallModel: nitroTarget,
      manifest: DEFAULT_HARNESS_MANIFEST,
      models,
      piHome,
    });
    expect(resolved.model).toBeDefined();
    expect(resolved.model!.id).toBe(`${existingOpenRouter!.id}:nitro`);
    expect(resolved.model!.contextWindow).toBe(existingOpenRouter!.contextWindow);
  });

  it("syncs live Synthetic models into FileModelsStore and reloads them in createHarsiModels()", async () => {
    const piHome = await makeTempHome();
    expect(isSyntheticInfiniteModel("infinite:small:vision")).toBe(true);
    expect(isSyntheticInfiniteModel("syn:large:text")).toBe(false);

    const syncResult = await syncBuiltinProviderModels(piHome, "synthetic", {
      env: { SYNTHETIC_API_KEY: "syn-key" },
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            data: [
              {
                id: "hf:acme/new-coder-99b",
                display_name: "New Coder 99B",
                context_length: 262_144,
                max_output_length: 32_768,
                supported_features: ["tools", "reasoning"],
                reasoning_parameters: { efforts: ["low", "high"] },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });
    expect(syncResult.providerId).toBe("synthetic");
    expect(syncResult.modelCount).toBe(1);

    const { models } = await createHarsiModels({ piHome });
    const syncedModel = models.getModel("synthetic", "hf:acme/new-coder-99b");
    expect(syncedModel).toBeDefined();
    expect(syncedModel!.contextWindow).toBe(262_144);
    expect(syncedModel!.compat).toMatchObject({
      supportsStore: false,
      requiresReasoningContentOnAssistantMessages: true,
    });

    const quota = await fetchSyntheticQuotas("syn-key", {
      fetchImpl: async () =>
        new Response(JSON.stringify({ subscription: { limit: 1000, requests: 42 } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });
    expect(quota.ok).toBe(true);
    expect(quota.subscription).toEqual({ limit: 1000, requests: 42 });
  });

  it("selects an available fallback default model when ANTHROPIC_API_KEY is missing", async () => {
    const piHome = await makeTempHome();
    const { models, credentials } = await createHarsiModels({ piHome });

    const fallback = await selectAvailableDefaultModel({
      models,
      credentials,
      manifest: DEFAULT_HARNESS_MANIFEST,
      env: { SYNTHETIC_API_KEY: "syn-only" },
    });
    expect(fallback.fallbackApplied).toBe(true);
    expect(fallback.target).toBe("synthetic/syn:large:text");
    expect(fallback.configuredProviders).toEqual(["synthetic"]);
  });

  it("falls back to a ready custom provider when no built-in provider has credentials", async () => {
    const piHome = await makeTempHome();
    await upsertCustomProvider(
      piHome,
      {
        slug: "crtxi",
        name: "CRTXI",
        protocol: "openai-completions",
        baseUrl: "http://127.0.0.1:8080/v1",
        models: [{ id: "gpt-6.2-sol" }],
      },
      { apiKey: "test-crtxi-key" },
    );
    const { models, credentials } = await createHarsiModels({ piHome });

    const fallback = await selectAvailableDefaultModel({
      models,
      credentials,
      manifest: DEFAULT_HARNESS_MANIFEST,
      env: {},
      piHome,
    });
    expect(fallback.fallbackApplied).toBe(true);
    expect(fallback.target).toBe("custom.crtxi/gpt-6.2-sol");
    expect(fallback.configuredProviders).toEqual(["custom.crtxi"]);
  });

  it("gives reasoning models 2048 maxTokens in checkModelToolCall and classifies provider errors", async () => {
    const reasoningModel: Model<Api> = {
      id: "o3-mini",
      name: "o3-mini",
      api: "openai-responses",
      provider: "openai",
      baseUrl: "https://api.openai.com/v1",
      input: ["text"],
      cost: { input: 1, output: 4, cacheRead: 0, cacheWrite: 0 },
      reasoning: true,
      contextWindow: 200_000,
      maxTokens: 65_536,
    };

    let observedMaxTokens: number | undefined;
    let callCount = 0;
    const okModels: Pick<Models, "completeSimple"> = {
      completeSimple: async (_model, ctx, opts) => {
        observedMaxTokens = opts?.maxTokens;
        callCount += 1;
        if (callCount === 1) {
          return fauxAssistantMessage([
            fauxToolCall("read_marker", { slot: "test" }, { id: "call_1" }),
          ], { stopReason: "toolUse" });
        }
        const toolMsg = ctx.messages.find((m) => m.role === "toolResult");
        const marker =
          toolMsg && toolMsg.role === "toolResult" && toolMsg.content[0]?.type === "text"
            ? toolMsg.content[0].text
            : "";
        return fauxAssistantMessage([fauxText(marker)]);
      },
    };

    const passRes = await checkModelToolCall(okModels, reasoningModel);
    expect(passRes.ok).toBe(true);
    expect(observedMaxTokens).toBe(2048);

    const authFailModels: Pick<Models, "completeSimple"> = {
      completeSimple: async () => {
        const err = new Error("401 Unauthorized: invalid api key");
        throw err;
      },
    };
    const authRes = await checkModelToolCall(authFailModels, reasoningModel);
    expect(authRes.ok).toBe(false);
    expect(authRes.errorClass).toBe("auth");
    expect(authRes.httpStatus).toBe(401);

    const rateLimitModels: Pick<Models, "completeSimple"> = {
      completeSimple: async () => {
        throw Object.assign(new Error("Too Many Requests"), { status: 429 });
      },
    };
    const rlRes = await checkModelToolCall(rateLimitModels, reasoningModel);
    expect(rlRes.ok).toBe(false);
    expect(rlRes.errorClass).toBe("rate_limit");
    expect(rlRes.httpStatus).toBe(429);
  });
});
