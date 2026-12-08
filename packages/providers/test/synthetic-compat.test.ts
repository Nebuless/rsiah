import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildCustomProviders,
  buildThinkingLevelMapFromEfforts,
  createHarsiModels,
  discoverCustomProviderModels,
  inferSyntheticOpenAICompat,
  parseDiscoveredModelItem,
  parseUsdPerTokenToPerMillion,
  SYNTHETIC_OPENAI_BASE_URL,
  SYNTHETIC_OPENAI_PROVIDER_PRESET,
  syncModelsDevMetadata,
  upsertCustomProvider,
} from "../src/index.js";

const tempDirs: string[] = [];

async function makeTempHome(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "harsi-synthetic-test-"));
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

describe("Synthetic.new compatibility", () => {
  it("maps Synthetic reasoning_parameters.efforts to exact ThinkingLevelMap values", () => {
    expect(
      buildThinkingLevelMapFromEfforts(["none", "low", "high", "xhigh", "max"]),
    ).toEqual({
      off: "none",
      minimal: "low",
      low: "low",
      medium: "low",
      high: "high",
      xhigh: "xhigh",
      max: "max",
    });

    expect(buildThinkingLevelMapFromEfforts(["low", "high", "max"])).toEqual({
      off: null,
      minimal: "low",
      low: "low",
      medium: "low",
      high: "high",
      xhigh: "max",
      max: "max",
    });

    expect(
      buildThinkingLevelMapFromEfforts(["low", "medium", "xhigh"]),
    ).toEqual({
      off: null,
      minimal: "low",
      low: "low",
      medium: "medium",
      high: "xhigh",
      xhigh: "xhigh",
      max: "xhigh",
    });
  });

  it("parses Synthetic USD-per-token pricing strings into USD-per-1M tokens", () => {
    expect(parseUsdPerTokenToPerMillion("$0.0000006")).toBe(0.6);
    expect(parseUsdPerTokenToPerMillion("$0.0000012")).toBe(1.2);
    expect(parseUsdPerTokenToPerMillion("$0.00000003")).toBe(0.03);
    expect(parseUsdPerTokenToPerMillion("0")).toBe(0);
    expect(parseUsdPerTokenToPerMillion("$0.000002")).toBe(2);
    expect(parseUsdPerTokenToPerMillion("invalid")).toBeUndefined();
  });

  it("extracts full metadata from Synthetic /models entries", () => {
    const parsed = parseDiscoveredModelItem({
      provider: "synthetic",
      display_name: "DeepSeek V4.1 Flash 10/17",
      id: "syn:large:text",
      hugging_face_id: "deepseek-ai/DeepSeek-V4.1-Flash-1017",
      input_modalities: ["text", "image"],
      context_length: 524288,
      max_output_length: 65536,
      supported_features: ["tools", "json_mode", "structured_outputs", "reasoning"],
      reasoning_parameters: {
        efforts: ["none", "low", "high", "xhigh", "max"],
      },
      pricing: {
        prompt: "$0.0000006",
        completion: "$0.0000012",
        input_cache_reads: "$0.00000003",
        input_cache_writes: "0",
      },
      openrouter: { slug: "deepseek-ai/deepseek-v4.1-flash-1017" },
    });

    expect(parsed).toBeDefined();
    expect(parsed!.model).toMatchObject({
      id: "syn:large:text",
      name: "DeepSeek V4.1 Flash 10/17",
      input: ["text", "image"],
      reasoning: true,
      contextWindow: 524288,
      maxTokens: 65536,
      cost: { input: 0.6, output: 1.2, cacheRead: 0.03, cacheWrite: 0 },
      thinkingLevelMap: {
        off: "none",
        minimal: "low",
        low: "low",
        medium: "low",
        high: "high",
        xhigh: "xhigh",
        max: "max",
      },
    });
    expect(parsed!.catalogAliases).toEqual([
      "deepseek-ai/DeepSeek-V4.1-Flash-1017",
      "deepseek-ai/deepseek-v4.1-flash-1017",
    ]);
  });

  it("discovers Synthetic models with full metadata and injects safe OpenAI compat defaults", async () => {
    const piHome = await makeTempHome();
    await upsertCustomProvider(piHome, {
      slug: "synthetic-direct",
      name: "Synthetic Direct",
      protocol: "openai-completions",
      baseUrl: SYNTHETIC_OPENAI_BASE_URL,
      authMode: "bearer",
      envVar: "SYNTHETIC_API_KEY",
      models: [],
    });

    const mockFetch = async (): Promise<Response> =>
      new Response(
        JSON.stringify({
          data: [
            {
              id: "syn:large:vision",
              display_name: "Kimi K3.1 Pro",
              hugging_face_id: "moonshotai/Kimi-K3.1-Pro",
              input_modalities: ["text", "image"],
              context_length: 524288,
              max_output_length: 65536,
              supported_features: ["tools", "reasoning"],
              reasoning_parameters: { efforts: ["low", "high", "max"] },
              pricing: {
                prompt: "$0.000002",
                completion: "$0.00001",
                input_cache_reads: "$0.0000002",
                input_cache_writes: "0",
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );

    const discovered = await discoverCustomProviderModels(
      piHome,
      "synthetic-direct",
      { fetchImpl: mockFetch },
    );
    expect(discovered).toHaveLength(1);
    expect(discovered[0]?.input).toEqual(["text", "image"]);
    expect(discovered[0]?.maxTokens).toBe(65536);
    expect(discovered[0]?.thinkingLevelMap?.off).toBeNull();
    expect(discovered[0]?.thinkingLevelMap?.xhigh).toBe("max");

    const { models } = await createHarsiModels({ piHome });
    const model = models.getModel("custom.synthetic-direct", "syn:large:vision");
    expect(model).toBeDefined();
    expect(model!.cost).toEqual({
      input: 2,
      output: 10,
      cacheRead: 0.2,
      cacheWrite: 0,
    });
    expect(model!.compat).toMatchObject({
      supportsStore: false,
      supportsDeveloperRole: false,
      supportsReasoningEffort: true,
      requiresReasoningContentOnAssistantMessages: true,
    });
  });

  it("strips hf: prefix when matching models.dev catalog entries and allows explicit compat override", async () => {
    const piHome = await makeTempHome();
    await upsertCustomProvider(piHome, {
      slug: "proxy-syn",
      name: "Proxy",
      protocol: "openai-completions",
      baseUrl: "https://proxy.example.test/v1",
      compat: { supportsDeveloperRole: true },
      models: [{ id: "hf:deepseek-ai/DeepSeek-V4.1-Flash-1017", reasoning: true }],
    });

    const mockCatalogFetch = async (): Promise<Response> =>
      new Response(
        JSON.stringify({
          deepseek: {
            models: {
              "deepseek-ai/DeepSeek-V4.1-Flash-1017": {
                name: "DeepSeek V4.1 Flash",
                reasoning: true,
                limit: { context: 524288, output: 65536 },
                cost: { input: 0.6, output: 1.2, cache_read: 0.03 },
              },
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );

    const synced = await syncModelsDevMetadata(piHome, {
      fetchImpl: mockCatalogFetch,
    });
    expect(synced.offline).toBe(false);
    expect(synced.providers["custom.proxy-syn"]?.modelsDevMatchedCount).toBe(1);

    const { models } = await createHarsiModels({ piHome });
    const model = models.getModel(
      "custom.proxy-syn",
      "hf:deepseek-ai/DeepSeek-V4.1-Flash-1017",
    );
    expect(model).toBeDefined();
    expect(model!.cost).toEqual({
      input: 0.6,
      output: 1.2,
      cacheRead: 0.03,
      cacheWrite: 0,
    });
    // Explicit provider compat overrides inferred supportsDeveloperRole=false,
    // while preserving inferred requiresReasoningContentOnAssistantMessages=true.
    expect(model!.compat).toMatchObject({
      supportsStore: false,
      supportsDeveloperRole: true,
      requiresReasoningContentOnAssistantMessages: true,
    });
  });

  it("registers first-class built-in synthetic provider in createHarsiModels()", async () => {
    const piHome = await makeTempHome();
    const { models } = await createHarsiModels({ piHome });
    const synProvider = models.getProvider("synthetic");
    expect(synProvider).toBeDefined();
    expect(synProvider!.baseUrl).toBe(SYNTHETIC_OPENAI_BASE_URL);
    expect(models.getModel("synthetic", "syn:large:text")).toBeDefined();
    expect(models.getModel("synthetic", "hf:moonshotai/Kimi-K3.1-Pro")).toBeDefined();
    expect(SYNTHETIC_OPENAI_PROVIDER_PRESET.slug).toBe("synthetic");
    expect(
      inferSyntheticOpenAICompat("https://api.openai.com/v1", { id: "gpt-4o" }),
    ).toBeUndefined();
  });
});
