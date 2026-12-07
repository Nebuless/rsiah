import { spawn } from "node:child_process";
import { scanContent } from "@harsi/guardrails";
import type { McpServerConfig } from "@harsi/core";

export type { McpServerConfig } from "@harsi/core";
export interface McpTool {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema?: unknown;
  readonly annotations?: { readonly readOnly?: boolean; readonly readOnlyHint?: boolean };
  readonly readOnly?: boolean;
}
export interface McpToolAdapter {
  listTools(signal: AbortSignal): Promise<readonly McpTool[]>;
  callTool(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown>;
}
const MAX_BYTES = 512 * 1024;

/** One initialized MCP session per adapter; aborting a request terminates the session. */
export class StdioMcpAdapter implements McpToolAdapter {
  private child: ReturnType<typeof spawn> | undefined;
  private buffer = Buffer.alloc(0);
  private nextId = 0;
  private pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  private initializing: Promise<void> | undefined;

  constructor(private readonly config: McpServerConfig) {}

  close(): void {
    const child = this.child;
    this.child = undefined;
    this.initializing = undefined;
    this.buffer = Buffer.alloc(0);
    child?.kill();
    for (const item of this.pending.values()) item.reject(new Error("MCP session closed"));
    this.pending.clear();
  }

  private start(): void {
    if (this.child) return;
    const child = spawn(this.config.command, this.config.args ?? [], {
      env: { ...process.env, ...this.config.env }, stdio: ["pipe", "pipe", "ignore"],
    });
    this.child = child;
    const fail = () => { if (this.child === child) this.close(); };
    child.on("error", fail);
    child.on("exit", fail);
    child.stdin!.on("error", fail);
    child.stdout!.on("data", (chunk: Buffer) => {
      if (this.child !== child) return;
      this.buffer = Buffer.concat([this.buffer, chunk]);
      if (this.buffer.length > MAX_BYTES) return fail();
      for (;;) {
        const end = this.buffer.indexOf(10);
        if (end < 0) break;
        const line = this.buffer.subarray(0, end).toString("utf8");
        this.buffer = this.buffer.subarray(end + 1);
        if (!scanContent(line).clean) return fail();
        let message: { id?: number; result?: unknown; error?: unknown };
        try { message = JSON.parse(line); } catch { return fail(); }
        if (typeof message.id !== "number") continue;
        const request = this.pending.get(message.id);
        if (!request) continue;
        this.pending.delete(message.id);
        if (message.error) request.reject(new Error("MCP server returned an error"));
        else request.resolve(message.result);
      }
    });
  }

  private async send(method: string, params: object, signal: AbortSignal): Promise<unknown> {
    if (signal.aborted) throw new Error("MCP request timed out");
    this.start();
    const child = this.child!;
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const abort = () => this.close();
      signal.addEventListener("abort", abort, { once: true });
      this.pending.set(id, {
        resolve: (value) => { signal.removeEventListener("abort", abort); resolve(value); },
        reject: (error) => { signal.removeEventListener("abort", abort); reject(error); },
      });
      child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      if (signal.aborted) abort();
    });
  }

  private async request(method: string, params: object, signal: AbortSignal): Promise<unknown> {
    if (!this.initializing) {
      const initializing = this.send("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "harsi", version: "1.0.0" } }, signal).then(() => {
        this.child?.stdin!.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
      });
      this.initializing = initializing;
    }
    await this.initializing;
    return this.send(method, params, signal);
  }
  async listTools(signal: AbortSignal): Promise<readonly McpTool[]> {
    const result = await this.request("tools/list", {}, signal) as { tools?: McpTool[]; nextCursor?: string };
    if (!Array.isArray(result?.tools) || result.nextCursor) throw new Error("Invalid or paginated MCP tool list");
    return result.tools;
  }
  async callTool(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    return this.request("tools/call", { name, arguments: args }, signal);
  }
}

export class McpBridge {
  private readonly servers: Readonly<Record<string, McpToolAdapter>>;
  constructor(servers: Readonly<Record<string, McpToolAdapter>>, private readonly timeoutMs = 30_000) {
    this.servers = servers;
  }
  close(): void {
    for (const adapter of Object.values(this.servers)) if (adapter instanceof StdioMcpAdapter) adapter.close();
  }
  async execute(operation: string, args: Record<string, unknown>, readOnly: boolean): Promise<unknown> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = (value: unknown): unknown => {
      const json = JSON.stringify(value);
      if (json === undefined) throw new Error("Invalid MCP response");
      if (Buffer.byteLength(json) > MAX_BYTES) throw new Error("MCP response exceeds 512 KiB");
      const scan = (item: unknown): void => {
        if (typeof item === "string" && !scanContent(item).clean) throw new Error("MCP response blocked by content scanner");
        if (Array.isArray(item)) for (const entry of item) scan(entry);
        else if (item && typeof item === "object") for (const [key, entry] of Object.entries(item)) { scan(key); scan(entry); }
      };
      if (!scanContent(json).clean) throw new Error("MCP response blocked by content scanner");
      scan(value);
      return value;
    };
    const work = async (): Promise<unknown> => {
      if (operation === "mcp.list_servers") return check(Object.keys(this.servers));
      const names = args.server === undefined && operation === "mcp.list_tools" ? Object.keys(this.servers) : [args.server];
      const lists = await Promise.all(names.map(async (name) => {
        if (typeof name !== "string" || !Object.hasOwn(this.servers, name)) throw new Error("Unknown MCP server");
        const adapter = this.servers[name]!;
        let rawTools: readonly McpTool[];
        try { rawTools = await adapter.listTools(controller.signal); }
        catch { throw new Error("MCP tool discovery failed"); }
        const tools = check(rawTools) as readonly McpTool[];
        if (!Array.isArray(tools)) throw new Error("Invalid MCP tool list");
        return { name, adapter, tools };
      }));
      if (operation === "mcp.list_tools") return check(args.server === undefined ? Object.fromEntries(lists.map(({ name, tools }) => [name, tools])) : lists[0]!.tools);
      const selected = lists[0]!;
      const tool = selected.tools.find((item) => item.name === args.tool);
      if (!tool) throw new Error("Unknown MCP tool");
      if (operation === "mcp.describe") return check(tool);
      if (operation !== "mcp.call") throw new Error("Unknown MCP operation");
      if (readOnly && tool.readOnly !== true && tool.annotations?.readOnly !== true) throw new Error("MCP tool is not read-only");
      if (!args.args || typeof args.args !== "object" || Array.isArray(args.args)) throw new Error("MCP arguments must be an object");
      let rawResponse: unknown;
      try { rawResponse = await selected.adapter.callTool(tool.name, args.args as Record<string, unknown>, controller.signal); }
      catch { throw new Error("MCP tool request failed"); }
      const response = check(rawResponse);
      if (response && typeof response === "object" && "isError" in response && response.isError === true) throw new Error("MCP tool returned an error");
      if (response && typeof response === "object" && "structuredContent" in response) return (response as { structuredContent: unknown }).structuredContent;
      if (response && typeof response === "object" && "content" in response) {
        const content = (response as { content: unknown }).content;
        if (Array.isArray(content) && content.length === 1 && content[0]?.type === "text" && typeof content[0].text === "string") {
          try { return check(JSON.parse(content[0].text)); } catch (error) {
            if (error instanceof SyntaxError) return content[0].text;
            throw error;
          }
        }
      }
      return response;
    };
    try {
      return await Promise.race([work(), new Promise<never>((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error("MCP request timed out")); }, this.timeoutMs); })]);
    } finally { if (timer) clearTimeout(timer); controller.abort(); }
  }
}
