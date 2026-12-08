import {
  mkdtemp,
  mkdir,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DEFAULT_HARNESS_MANIFEST } from "@harsi/core";
import { upsertCustomProvider } from "@harsi/providers";
import { parseInteractiveCliArgs, runCli } from "../src/main.js";

let home: string;
beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "harsi-preflight-"));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});
const run = (...args: string[]) =>
  runCli(["models", ...args, "--pi-home", home, "--json"]);
const target = "custom.lab/org/model";
async function install(baseUrl: string) {
  await upsertCustomProvider(
    home,
    {
      slug: "lab",
      name: "Test",
      protocol: "openai-completions",
      baseUrl,
      models: [{ id: "org/model", contextWindow: 8192, maxTokens: 1024 }],
    },
    { apiKey: "test-only-private-key" },
  );
}

it("lists chat models on a fresh home without initializing the agent or credentials", async () => {
  const { exitCode, stdout } = await run(
    "list",
    "--provider",
    "anthropic",
    "--search",
    "SONNET",
  );
  expect(exitCode).toBe(0);
  const ids: string[] = JSON.parse(stdout).models;
  expect(ids.length).toBeGreaterThan(0);
  expect(
    ids.every((id) => id.startsWith("anthropic/") && id.includes("sonnet")),
  ).toBe(true);
  expect(ids).toEqual([...ids].sort());
  expect(await readdir(home)).toEqual([]);
});

it("plans a role and aliased model offline and shows what a forced profile changes", async () => {
  await install("http://127.0.0.1:1/v1");
  await writeFile(
    path.join(home, "harness", "manifest.json"),
    JSON.stringify({
      ...DEFAULT_HARNESS_MANIFEST,
      aliases: { ...DEFAULT_HARNESS_MANIFEST.aliases, bench: target },
    }),
  );
  const small = await run("inspect", "bench", "--role", "scout");
  expect(small.stderr).toBe("");
  expect(JSON.parse(small.stdout)).toMatchObject({
    model: target,
    profile: "small",
    primerProfile: "frontier",
    workspaceReadOnly: true,
    role: "scout",
    contextWindow: 8192,
    compactAtTokens: 6144,
    maxOutputTokens: 1024,
  });
  expect(small.stdout).not.toMatch(/test-only-private-key|127\.0\.0\.1/);
  const forced = JSON.parse(
    (await run("inspect", target, "--role", "scout", "--profile", "frontier"))
      .stdout,
  );
  expect(forced.compactAtTokens).toBeNull();
  expect(forced.estimatedPromptTokens).toBe(
    JSON.parse(small.stdout).estimatedPromptTokens,
  );
  const examples = await run(
    "inspect",
    target,
    "--role",
    "scout",
    "--profile",
    "small",
  );
  expect(JSON.parse(examples.stdout).estimatedPromptTokens).toBeGreaterThan(
    forced.estimatedPromptTokens,
  );
  expect(await readdir(home)).not.toContain("sessions");
  expect(parseInteractiveCliArgs(["--profile=small"])).toMatchObject({
    ok: true,
    options: { modelProfile: "small" },
  });
  expect(parseInteractiveCliArgs(["--profile=typo"]).ok).toBe(false);
});

it("rejects invalid invocations without calling a provider", async () => {
  for (const args of [
    ["inspect"],
    ["inspect", "missing/model"],
    ["check", "coder", "extra"],
    ["check", "coder", "--role", "scout"],
    ["inspect", "coder", "--role", "absent"],
    ["list", "--provider", "absent"],
    ["list", "--unexpected"],
  ]) {
    expect((await run(...args)).exitCode, args.join(" ")).toBe(1);
  }
  await mkdir(path.join(home, "harness"));
  await writeFile(
    path.join(home, "harness", "manifest.json"),
    '{"private-content"',
  );
  const invalid = await run("inspect", "coder");
  expect(invalid.exitCode).toBe(1);
  expect(invalid.stderr).not.toContain("private-content");
});

it.each([
  "pass",
  "text only",
  "wrong arguments",
  "wrong marker",
  "upstream error",
] as const)("checks a real OpenAI-compatible stream: %s", async (mode) => {
  let count = 0;
  const bodies: Array<{
    tools: Array<{ function: { name: string } }>;
    messages: Array<{ role: string; content: string; tool_call_id?: string }>;
  }> = [];
  const server = createServer(async (req, res) => {
    count++;
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    bodies.push(body);
    if (mode === "upstream error") {
      res.writeHead(401);
      res.end("test-only-private-key");
      return;
    }
    const result = bodies.at(-1)?.messages.find((m) => m.role === "tool");
    const call = !result && mode !== "text only";
    res.writeHead(200, { "content-type": "text/event-stream" });
    const delta = call
      ? {
          role: "assistant",
          tool_calls: [
            {
              id: "slot-1",
              index: 0,
              type: "function",
              function: {
                name: "read_marker",
                arguments: JSON.stringify({
                  slot: mode === "wrong arguments" ? "oops" : "test",
                }),
              },
            },
          ],
        }
      : {
          role: "assistant",
          content: mode === "pass" ? result?.content : "not a marker",
        };
    for (const [d, reason] of [
      [delta, null],
      [{}, call ? "tool_calls" : "stop"],
    ]) {
      res.write(
        `data: ${JSON.stringify({
          id: "c1",
          model: "org/model",
          object: "chat.completion.chunk",
          created: 1,
          choices: [{ index: 0, delta: d, finish_reason: reason }],
        })}\n\n`,
      );
    }
    res.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("missing port");
    vi.stubEnv("HARSI_PREFLIGHT_TEST_KEY", "test-only-private-key");
    const added = await run(
      "add-local",
      "lab",
      "org/model",
      "--base-url",
      `http://127.0.0.1:${addr.port}/v1`,
      "--context-window",
      "8192",
      "--max-output",
      "1024",
      "--key-env",
      "HARSI_PREFLIGHT_TEST_KEY",
    );
    expect(added.exitCode, added.stderr).toBe(0);
    expect(count).toBe(0);
    const checked = await run("check", target);
    expect(checked.stderr).toBe("");
    expect(checked.stdout).not.toContain("test-only-private-key");
    expect(JSON.parse(checked.stdout)).toMatchObject({
      ok: mode === "pass",
      model: target,
      stage: mode === "pass" || mode === "wrong marker" ? "result" : "request",
    });
    expect(checked.exitCode).toBe(mode === "pass" ? 0 : 1);
    expect(count).toBe(mode === "pass" || mode === "wrong marker" ? 2 : 1);
    expect(bodies[0]?.tools.map((t) => t.function.name)).toEqual([
      "read_marker",
    ]);
    if (count === 2)
      expect(
        bodies[1]?.messages.find((m) => m.role === "tool")?.tool_call_id,
      ).toBe("slot-1");
    expect(await readdir(home)).not.toContain("sessions");
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it("registers without clobbering providers, persisting keys, or accepting remote endpoints", async () => {
  const args = [
    "add-local",
    "lab",
    "org/model",
    "--context-window",
    "8192",
    "--max-output",
    "512",
    "--base-url",
  ];
  for (const url of [
    "https://example.com/v1",
    "http://user:secret@localhost/v1",
    "http://localhost/v1?secret=value",
  ]) {
    expect((await run(...args, url)).exitCode).toBe(1);
  }
  expect(await readdir(home)).toEqual([]);
  const results = await Promise.all([
    run(...args, "http://localhost:8000/v1"),
    run(...args, "http://localhost:8001/v1"),
  ]);
  expect(results.map((r) => r.exitCode).sort()).toEqual([0, 1]);
  const file = path.join(
    home,
    "harness/providers/better-custom/custom-providers.json",
  );
  const original = await readFile(file, "utf8");
  expect((await run(...args, "http://localhost:8002/v1")).exitCode).toBe(1);
  expect(await readFile(file, "utf8")).toBe(original);
  expect(await readdir(home)).not.toContain("credentials");
  expect(
    JSON.parse((await run("list", "--provider", "custom.lab")).stdout).models,
  ).toEqual([target]);
});
