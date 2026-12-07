import { afterAll, expect, it } from "vitest";
import { fauxAssistantMessage, fauxToolCall } from "@harsi/core";
import { McpBridge, type McpToolAdapter } from "@harsi/repl";
import { cleanupSharedTestKernelPython, createDurableReplBundle } from "./helpers.js";

afterAll(cleanupSharedTestKernelPython);

const adapter: McpToolAdapter = {
  async listTools() { return [{ name: "search", readOnly: true }, { name: "fetch", annotations: { readOnly: true } }, { name: "write" }]; },
  async callTool(name, args) {
    if (name === "search") return { structuredContent: { id: 42, query: args.query } };
    if (name === "fetch") return { structuredContent: { id: args.id, title: "found" } };
    return { ok: true };
  },
};

it("chains MCP calls in one cell and enforces permissions and guidance", async () => {
  const bundle = await createDurableReplBundle({ replOptions: {
    mcpAdapters: { demo: adapter }, readOnly: true,
    allowedNamespaces: ["mcp", "tools"], allowedTools: ["mcp.*", "tools.*"],
  }});
  try {
    const code = [
      "import json",
      'a = mcp.demo.search(query="harsi")',
      'b = mcp.demo.fetch(id=a["id"])',
      'print(json.dumps([a, b]))',
      'print(tools.describe("mcp.call"))',
      'try: mcp.demo.write()\nexcept Exception as e: print("DENIED:", e)',
    ].join("\n");
    bundle.faux.setResponses([fauxAssistantMessage([fauxToolCall("repl_exec", { code })], { stopReason: "toolUse" }), fauxAssistantMessage("done")]);
    const root = await bundle.harness.root(bundle.ctx);
    const submitted = await root.submit({ type: "input", content: "test MCP" }, bundle.ctx);
    expect((await submitted.wait(bundle.ctx)).status).toBe("done");
    const view = await root.context(bundle.ctx);
    const message = view.messages.find((m) => m.role === "toolResult");
    if (!message || !("content" in message)) throw new Error("Missing tool result");
    const text = message.content.filter((item) => item.type === "text").map((item) => item.text).join("");
    expect(text).toContain('"query": "harsi"');
    expect(text).toContain('"title": "found"');
    expect(text).toContain("mcp.call");
    expect(text).toMatch(/DENIED:.*read.only/i);
  } finally { await bundle.cleanup(); }
}, 120_000);

it("blocks unsafe, oversized and timed-out responses", async () => {
  const make = (value: unknown): McpToolAdapter => ({ listTools: adapter.listTools, async callTool() { return value; } });
  const call = (a: McpToolAdapter, timeout = 100) => new McpBridge({ demo: a }, timeout).execute("mcp.call", { server: "demo", tool: "search", args: {} }, true);
  await expect(call(make({ nested: "ghp_abcdefghijklmnopqrstuvwxyz1234567890" }))).rejects.toThrow(/scanner/);
  await expect(call(make({ text: "x".repeat(512 * 1024) }))).rejects.toThrow(/512 KiB/);
  await expect(call({ listTools: adapter.listTools, callTool: () => new Promise(() => {}) }, 10)).rejects.toThrow(/timed out/);
  await expect(call(make({ ok: true }))).resolves.toEqual({ ok: true });
  await expect(new McpBridge({ demo: adapter }).execute("mcp.call", { server: "demo", tool: "write", args: {} }, true)).rejects.toThrow(/read-only/);
});

it("denies MCP when the namespace ceiling excludes it", async () => {
  const bundle = await createDurableReplBundle({ replOptions: {
    mcpAdapters: { demo: adapter }, allowedNamespaces: ["tools"], allowedTools: ["tools.*"],
  }});
  try {
    bundle.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("repl_exec", { code: 'try: mcp.demo.search(query="x")\nexcept Exception as e: print("DENIED:", e)' })], { stopReason: "toolUse" }),
      fauxAssistantMessage("done"),
    ]);
    const root = await bundle.harness.root(bundle.ctx);
    const submitted = await root.submit({ type: "input", content: "test permissions" }, bundle.ctx);
    await submitted.wait(bundle.ctx);
    const view = await root.context(bundle.ctx);
    const message = view.messages.find((m) => m.role === "toolResult");
    if (!message || !("content" in message)) throw new Error("Missing tool result");
    expect(JSON.stringify(message.content)).toMatch(/DENIED:.*not permitted/i);
  } finally { await bundle.cleanup(); }
}, 120_000);

it("speaks MCP JSON-RPC over stdio", async () => {
  const { StdioMcpAdapter } = await import("@harsi/repl");
  const script = `
const readline = require('node:readline');
readline.createInterface({input:process.stdin}).on('line', line => {
 const msg=JSON.parse(line);
 if(msg.method==='initialize') console.log(JSON.stringify({jsonrpc:'2.0',id:1,result:{protocolVersion:'2025-03-26',capabilities:{},serverInfo:{name:'demo',version:'1'}}}));
 if(msg.method==='tools/list' || msg.method==='tools/call') console.log(JSON.stringify({jsonrpc:'2.0',id:msg.id,result:msg.method==='tools/list'?{tools:[{name:'search',readOnly:true}]}:{structuredContent:{query:msg.params.arguments.query}}}));
});`;
  const bridge = new McpBridge({ demo: new StdioMcpAdapter({ command: process.execPath, args: ["-e", script] }) });
  try {
    await expect(bridge.execute("mcp.call", { server: "demo", tool: "search", args: { query: "harsi" } }, true)).resolves.toEqual({ query: "harsi" });
  } finally { bridge.close(); }
});
