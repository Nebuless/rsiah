import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createModels, DEFAULT_HARNESS_MANIFEST } from "@harsi/core";
import {
  createHarsiModels,
  discoverCustomProviderModels,
  ensureCustomProviderModel,
  type FetchLike,
  FileModelsStore,
  getBetterCustomPaths,
  resolveModelAlias,
  syncCustomProvidersIntoModels,
  syncModelsDevMetadata,
  toCustomProviderId,
  upsertCustomProvider,
} from "@harsi/providers";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("better-custom-bridge, FileModelsStore, and alias resolution", () => {
  it("keeps secrets strictly separate from harness config, supports all 4 protocols + compat, syncs models.dev & /models, and hot-reloads MutableModels", async () => {
    const piHome = await mkdtemp(path.join(os.tmpdir(), "harsi-bcb-"));
    tempDirs.push(piHome);

    // Register 4 custom providers covering all 4 protocols with compat flags.
    await upsertCustomProvider(piHome, {
      slug: "ollama-local",
      name: "Ollama Local",
      protocol: "openai-completions",
      baseUrl: "http://127.0.0.1:11434/v1",
      authMode: "none",
      compat: {
        supportsStore: false,
        supportsDeveloperRole: false,
        maxTokensField: "max_tokens",
      },
      models: [{ id: "qwen3-8b", name: "Qwen3 8B", reasoning: true }],
    });

    await upsertCustomProvider(
      piHome,
      {
        slug: "proxy-responses",
        name: "OpenAI Responses Proxy",
        protocol: "openai-responses",
        baseUrl: "https://proxy.example.test/v1",
        authMode: "bearer",
        compat: {
          sessionAffinityFormat: "openai",
        },
        models: [{ id: "gpt-proxy-1", name: "GPT Proxy 1" }],
      },
      { apiKey: "sk-secret-responses-1234" },
    );

    await upsertCustomProvider(
      piHome,
      {
        slug: "claude-proxy",
        name: "Anthropic Messages Proxy",
        protocol: "anthropic-messages",
        baseUrl: "https://anthropic-proxy.example.test/v1",
        authMode: "x-api-key",
        compat: {
          forceAdaptiveThinking: true,
        },
        models: [{ id: "claude-custom-sonnet", reasoning: true }],
      },
      { apiKey: "sk-ant-secret-claude-5678" },
    );

    await upsertCustomProvider(
      piHome,
      {
        slug: "gemini-proxy",
        name: "Google Gemini Proxy",
        protocol: "google-generative-ai",
        baseUrl: "https://gemini-proxy.example.test/v1beta",
        authMode: "api_key",
        compat: {
          supportsStrictMode: true,
        },
        models: [{ id: "gemini-custom-flash" }],
      },
      { headers: { "x-goog-api-key": "gem-secret-9999" } },
    );

    const paths = getBetterCustomPaths(piHome);
    const configRaw = await readFile(paths.configPath, "utf8");
    const authRaw = await readFile(paths.authPath, "utf8");
    const authStat = await stat(paths.authPath);
    expect(authStat.mode & 0o777).toBe(0o600);

    // Non-secret config in harness must NEVER contain API keys.
    expect(configRaw).not.toContain("sk-secret-responses-1234");
    expect(configRaw).not.toContain("sk-ant-secret-claude-5678");
    expect(configRaw).not.toContain("gem-secret-9999");
    expect(authRaw).toContain("sk-secret-responses-1234");
    expect(authRaw).toContain("sk-ant-secret-claude-5678");
    expect(authRaw).toContain("gem-secret-9999");

    // Mock fetch for /models discovery and models.dev sync.
    const mockFetch: FetchLike = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/models")) {
        return new Response(
          JSON.stringify({
            data: [{ id: "qwen3-14b" }, { id: "llama3.3-70b" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("models.dev")) {
        return new Response(
          JSON.stringify({
            ollama: {
              models: {
                "qwen3-14b": {
                  name: "Qwen3 14B (models.dev)",
                  reasoning: true,
                  limit: { context: 65536, output: 16384 },
                  cost: { input: 0, output: 0 },
                },
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("Not found", { status: 404 });
    };

    const discovered = await discoverCustomProviderModels(
      piHome,
      "ollama-local",
      { fetchImpl: mockFetch },
    );
    expect(discovered.map((m) => m.id)).toEqual(["qwen3-14b", "llama3.3-70b"]);

    const syncedMeta = await syncModelsDevMetadata(piHome, {
      fetchImpl: mockFetch,
    });
    expect(syncedMeta.offline).toBe(false);
    expect(syncedMeta.warning).toBeUndefined();
    expect(syncedMeta.providers["custom.ollama-local"]).toBeDefined();

    // Hot-reload into MutableModels and check all 4 custom.* providers & compat flags.
    const models = createModels();
    await syncCustomProvidersIntoModels(models, piHome);

    expect(models.getProvider(toCustomProviderId("ollama-local"))).toBeDefined();
    expect(
      models.getProvider(toCustomProviderId("proxy-responses")),
    ).toBeDefined();
    expect(models.getProvider(toCustomProviderId("claude-proxy"))).toBeDefined();
    expect(models.getProvider(toCustomProviderId("gemini-proxy"))).toBeDefined();

    const qwen8b = models.getModel("custom.ollama-local", "qwen3-8b");
    expect(qwen8b?.api).toBe("openai-completions");
    const qwenCompat =
      qwen8b?.compat && "supportsStore" in qwen8b.compat
        ? qwen8b.compat
        : undefined;
    expect(qwenCompat?.supportsStore).toBe(false);
    const qwen14b = models.getModel("custom.ollama-local", "qwen3-14b");
    expect(qwen14b?.id).toBe("qwen3-14b");

    const claudeModel = models.getModel(
      "custom.claude-proxy",
      "claude-custom-sonnet",
    );
    expect(claudeModel?.api).toBe("anthropic-messages");
    const claudeCompat =
      claudeModel?.compat && "forceAdaptiveThinking" in claudeModel.compat
        ? claudeModel.compat
        : undefined;
    expect(claudeCompat?.forceAdaptiveThinking).toBe(true);

    const geminiModel = models.getModel(
      "custom.gemini-proxy",
      "gemini-custom-flash",
    );
    expect(geminiModel?.api).toBe("google-generative-ai");
    const geminiCompat =
      geminiModel?.compat && "supportsStrictMode" in geminiModel.compat
        ? geminiModel.compat
        : undefined;
    expect(geminiCompat?.supportsStrictMode).toBe(true);

    // Verify FileModelsStore roundtrip + createHarsiModels builtin registration.
    const modelsStore = new FileModelsStore(piHome);
    await modelsStore.write("custom.ollama-local", {
      models: qwen8b ? [qwen8b] : [],
      checkedAt: 123456,
    });
    const readBack = await modelsStore.read("custom.ollama-local");
    expect(readBack?.checkedAt).toBe(123456);
    expect(readBack?.models).toHaveLength(1);

    const fullRegistry = await createHarsiModels({ piHome });
    expect(fullRegistry.models.getProvider("anthropic")).toBeDefined();
    expect(fullRegistry.models.getProvider("openai-codex")).toBeDefined();
    expect(
      fullRegistry.models.getProvider("custom.ollama-local"),
    ).toBeDefined();
  });

  it("resolves model aliases in strict precedence: perCall -> roleFrontmatter -> conversation -> defaultModel", () => {
    const manifest = {
      ...DEFAULT_HARNESS_MANIFEST,
      defaultModel: "oracle",
      aliases: {
        fast: "anthropic/claude-haiku-4-5",
        coder: "openai-codex/gpt-5.3-codex",
        reviewer: "anthropic/claude-sonnet-4-5",
        oracle: "openai/o3",
        optimizer: "anthropic/claude-opus-4-6",
        "local-small": "custom.ollama-local/qwen3-8b",
      },
    };

    const resolved1 = resolveModelAlias({
      perCallModel: "fast",
      roleFrontmatterModel: "coder",
      conversationModel: "reviewer",
      manifest,
    });
    expect(resolved1).toEqual({
      requested: "fast",
      resolvedTarget: "anthropic/claude-haiku-4-5",
      providerId: "anthropic",
      modelId: "claude-haiku-4-5",
      source: "perCall",
    });

    const resolved2 = resolveModelAlias({
      roleFrontmatterModel: "coder",
      conversationModel: "reviewer",
      manifest,
    });
    expect(resolved2.source).toBe("roleFrontmatter");
    expect(resolved2.providerId).toBe("openai-codex");

    const resolved3 = resolveModelAlias({
      conversationModel: "custom.ollama-local/qwen3-8b",
      manifest,
    });
    expect(resolved3.source).toBe("conversation");
    expect(resolved3.providerId).toBe("custom.ollama-local");
    expect(resolved3.modelId).toBe("qwen3-8b");

    const resolved4 = resolveModelAlias({ manifest });
    expect(resolved4.source).toBe("defaultModel");
    expect(resolved4.resolvedTarget).toBe("openai/o3");
  });

  it("degrades gracefully in syncModelsDevMetadata when fetch fails offline or returns HTTP error", async () => {
    const piHome = await mkdtemp(path.join(os.tmpdir(), "harsi-bcb-offline-"));
    tempDirs.push(piHome);

    await upsertCustomProvider(piHome, {
      slug: "ollama-offline",
      name: "Ollama Offline",
      protocol: "openai-completions",
      baseUrl: "http://127.0.0.1:11434/v1",
      authMode: "none",
      models: [{ id: "qwen3-8b", name: "Qwen3 8B" }],
    });

    // Seed existing sync metadata via an initial online sync.
    const onlineFetch: FetchLike = async () =>
      new Response(
        JSON.stringify({
          ollama: {
            models: {
              "qwen3-8b": {
                name: "Qwen3 8B Cached",
                limit: { context: 32768, output: 8192 },
              },
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    const initial = await syncModelsDevMetadata(piHome, {
      fetchImpl: onlineFetch,
    });
    expect(initial.offline).toBe(false);
    expect(initial.providers["custom.ollama-offline"]?.modelsDevMatchedCount).toBe(1);

    // Network failure rejects fetchImpl -> returns cached sync state with offline=true and warning.
    const networkFailFetch: FetchLike = async () => {
      throw new Error("ENOTFOUND models.dev");
    };
    const offlineNetworkResult = await syncModelsDevMetadata(piHome, {
      fetchImpl: networkFailFetch,
    });
    expect(offlineNetworkResult.offline).toBe(true);
    expect(offlineNetworkResult.warning).toContain("ENOTFOUND models.dev");
    expect(
      offlineNetworkResult.providers["custom.ollama-offline"],
    ).toEqual(initial.providers["custom.ollama-offline"]);

    // HTTP 503 failure -> returns cached sync state with offline=true and warning.
    const httpErrorFetch: FetchLike = async () =>
      new Response("Service Unavailable", {
        status: 503,
        statusText: "Service Unavailable",
      });
    const offlineHttpResult = await syncModelsDevMetadata(piHome, {
      fetchImpl: httpErrorFetch,
    });
    expect(offlineHttpResult.offline).toBe(true);
    expect(offlineHttpResult.warning).toContain("503");
    expect(
      offlineHttpResult.providers["custom.ollama-offline"],
    ).toEqual(initial.providers["custom.ollama-offline"]);
  });

  it("populates models.dev pricing by exact ID or suffix after '/', supports dynamic models, preserves explicit pricing, and stays offline-safe", async () => {
    const piHome = await mkdtemp(path.join(os.tmpdir(), "harsi-bcb-pricing-"));
    tempDirs.push(piHome);

    await upsertCustomProvider(piHome, {
      slug: "crtxi-1",
      name: "CRTXI Proxy",
      protocol: "openai-completions",
      baseUrl: "https://crtxi.example.test/v1",
      authMode: "bearer",
      models: [
        // Exact match in models.dev
        { id: "claude-sonnet-4-5" },
        // Prefixed match via suffix after '/'
        { id: "anthropic/claude-sonnet-4-5" },
        // Explicit custom pricing must NEVER be overwritten
        {
          id: "claude-opus-4-6",
          cost: { input: 99, output: 199, cacheRead: 9, cacheWrite: 19 },
        },
      ],
    });

    const pricingFetch: FetchLike = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("models.dev")) {
        return new Response(
          JSON.stringify({
            anthropic: {
              models: {
                "claude-sonnet-4-5": {
                  name: "Claude Sonnet 4.5",
                  reasoning: true,
                  limit: { context: 200000, output: 16384 },
                  cost: {
                    input: 3,
                    output: 15,
                    cache_read: 0.3,
                    cache_write: 3.75,
                  },
                },
                "claude-opus-4-6": {
                  name: "Claude Opus 4.6",
                  cost: {
                    input: 15,
                    output: 75,
                    cache_read: 1.5,
                    cache_write: 18.75,
                  },
                },
              },
            },
            "other-unpriced-provider": {
              models: {
                // Unpriced entry should not clobber priced entry above
                "claude-sonnet-4-5": {
                  name: "Claude Sonnet 4.5 (unpriced)",
                },
              },
            },
            openrouter: {
              models: {
                "openai/gpt-5.4": {
                  name: "GPT-5.4",
                  cost: {
                    input: 2.5,
                    output: 10,
                    cache_read: 0.25,
                    cache_write: 0,
                  },
                },
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/models")) {
        return new Response(
          JSON.stringify({
            data: [{ id: "claude-sonnet-4-5" }, { id: "custom/gpt-5.4" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("Not found", { status: 404 });
    };

    const syncRes = await syncModelsDevMetadata(piHome, {
      fetchImpl: pricingFetch,
    });
    expect(syncRes.offline).toBe(false);

    const models = createModels();
    await syncCustomProvidersIntoModels(models, piHome);

    // Exact ID match populated full cost
    const exactSonnet = models.getModel("custom.crtxi-1", "claude-sonnet-4-5");
    expect(exactSonnet?.cost).toEqual({
      input: 3,
      output: 15,
      cacheRead: 0.3,
      cacheWrite: 3.75,
    });

    // Suffix-after-'/' match populated full cost
    const prefixedSonnet = models.getModel(
      "custom.crtxi-1",
      "anthropic/claude-sonnet-4-5",
    );
    expect(prefixedSonnet?.cost).toEqual({
      input: 3,
      output: 15,
      cacheRead: 0.3,
      cacheWrite: 3.75,
    });

    // Explicit custom cost was preserved
    const explicitOpus = models.getModel("custom.crtxi-1", "claude-opus-4-6");
    expect(explicitOpus?.cost).toEqual({
      input: 99,
      output: 199,
      cacheRead: 9,
      cacheWrite: 19,
    });

    // Dynamic model registration inherits cached models.dev pricing (by suffix after '/')
    const ensured = await ensureCustomProviderModel(
      models,
      piHome,
      "custom.crtxi-1",
      "vendor/gpt-5.4",
    );
    expect(ensured).toBe(true);
    const dynamicGpt = models.getModel("custom.crtxi-1", "vendor/gpt-5.4");
    expect(dynamicGpt?.cost).toEqual({
      input: 2.5,
      output: 10,
      cacheRead: 0.25,
      cacheWrite: 0,
    });

    // /models discovery retains models.dev pricing from cached catalog
    const discovered = await discoverCustomProviderModels(piHome, "crtxi-1", {
      fetchImpl: pricingFetch,
    });
    expect(discovered.find((m) => m.id === "custom/gpt-5.4")?.cost).toEqual({
      input: 2.5,
      output: 10,
      cacheRead: 0.25,
      cacheWrite: 0,
    });

    // Subsequent offline sync failure never throws and keeps previously synced pricing
    const offlineRes = await syncModelsDevMetadata(piHome, {
      fetchImpl: async () => {
        throw new Error("ECONNREFUSED");
      },
    });
    expect(offlineRes.offline).toBe(true);
    expect(offlineRes.warning).toContain("ECONNREFUSED");
    await syncCustomProvidersIntoModels(models, piHome);
    expect(models.getModel("custom.crtxi-1", "claude-sonnet-4-5")?.cost).toEqual({
      input: 3,
      output: 15,
      cacheRead: 0.3,
      cacheWrite: 3.75,
    });
  });
});
