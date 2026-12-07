import { writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, expect, it } from "vitest";
import { fauxAssistantMessage, fauxToolCall } from "@harsi/core";
import { cleanupSharedTestKernelPython, createDurableReplBundle } from "./helpers.js";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a9sAAAAASUVORK5CYII=", "base64");
afterAll(cleanupSharedTestKernelPython);

it("attaches images, enforces permissions and limits, and never returns file bytes on failure", async () => {
  const bundle = await createDurableReplBundle({ replOptions: {
    role: "scout", readOnly: true,
    allowedNamespaces: ["fs", "media", "tools"], allowedTools: ["fs.read", "media.*", "tools.*"],
  }});
  try {
    await writeFile(path.join(bundle.fixture.workspaceDir, "sample.png"), png);
    await writeFile(path.join(bundle.fixture.workspaceDir, "secret.txt"), "secret-file-content");
    const credential = path.join(bundle.fixture.piHome, "credentials", "auth.json");
    await writeFile(credential, "private-credential-content");
    const code = [
      "import json",
      "errors = []",
      `for f in ['secret.txt', ${JSON.stringify(credential)}, '../escape.png']:\n    try: media.view(f)\n    except Exception as e: errors.append(str(e))`,
      "try: media.view(123)\nexcept Exception as e: errors.append(type(e).__name__)",
      "try: fs.write('bad.txt', 'x')\nexcept Exception as e: errors.append(type(e).__name__)",
      "print(json.dumps(errors))",
      "print(tools.describe('media.view'))",
      "for i in range(5): print(media.view('sample.png'))",
    ].join("\n");
    bundle.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("repl_exec", { code })], { stopReason: "toolUse" }),
      fauxAssistantMessage("done"),
    ]);
    const root = await bundle.harness.root(bundle.ctx);
    const submitted = await root.submit({ type: "input", content: "inspect" }, bundle.ctx);
    expect((await submitted.wait(bundle.ctx)).status).toBe("done");
    const view = await root.context(bundle.ctx);
    const message = view.messages.find((m) => m.role === "toolResult");
    if (!message || !("content" in message)) throw new Error("Missing tool result");
    const images = message.content.filter((item) => item.type === "image");
    const text = message.content.filter((item) => item.type === "text").map((item) => item.text).join("");
    expect(images).toHaveLength(4);
    expect(images[0]).toMatchObject({ type: "image", mimeType: "image/png", data: png.toString("base64") });
    expect(text).toMatch(/truncated.*4 per cell/i);
    expect(text).toContain("ToolArgumentError");
    expect(text).toContain("PermissionError");
    expect(text).toContain("media.view");
    expect(text).not.toContain("secret-file-content");
    expect(text).not.toContain("private-credential-content");
  } finally { await bundle.cleanup(); }
}, 120_000);

it("validates image signatures, extensions, file limits and content", async () => {
  const bundle = await createDurableReplBundle();
  try {
    const tool = bundle.controller.codingTools.find((item) => item.name === "media.view")!;
    const api = { env: { cwd: bundle.fixture.workspaceDir } } as never;
    const call = (name: string, maxBytes?: number) => tool.execute(
      { path: name, ...(maxBytes === undefined ? {} : { maxBytes }) }, api, bundle.ctx,
    );
    for (const [name, bytes, mime] of [
      ["a.png", png, "image/png"],
      ["a.jpg", Buffer.from([255, 216, 255, 217]), "image/jpeg"],
      ["a.gif", Buffer.from("GIF89a"), "image/gif"],
      ["a.webp", Buffer.from("RIFF0000WEBP"), "image/webp"],
    ] as const) {
      await writeFile(path.join(bundle.fixture.workspaceDir, name), bytes);
      const result = await call(name);
      expect(result.details).toMatchObject({ mimeType: mime });
    }
    await writeFile(path.join(bundle.fixture.workspaceDir, "fake.png"), "not an image");
    await expect(call("fake.png")).rejects.toThrow(/unsupported image/i);
    await expect(call("a.png", 8)).rejects.toThrow(/larger than/i);
    await writeFile(path.join(bundle.fixture.workspaceDir, "secret.png"), Buffer.concat([png, Buffer.from("sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")]));
    await expect(call("secret.png")).rejects.toThrow(/security scan/i);
  } finally { await bundle.cleanup(); }
}, 120_000);
