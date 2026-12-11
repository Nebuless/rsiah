import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  detectHerdrEnvironment,
  HcClient,
  parseHcMessageEnvelope,
  type HcExecFn,
} from "../src/herdr/bridge.js";
import { runCli } from "../src/main.js";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Herdr Core, Herdr App & Herdr TUI bridge", () => {
  it("detects herdr-core, legacy herdr-tui, and standalone environments", () => {
    const core = detectHerdrEnvironment(
      { HC_SESSION: "work", HC_TERMINAL_ID: "t7", HC_TERMINAL_SOCKET: "/tmp/hc.sock" },
      { hcInstalled: true, homeDir: "/home/dev" },
    );
    expect(core.runtime).toBe("herdr-core");
    expect(core.hcInstalled).toBe(true);
    expect(core.hcSession).toBe("work");
    expect(core.hcTerminalId).toBe("t7");
    expect(core.hcTemplatesDir).toBe("/home/dev/.config/herdr-core/templates");

    const tui = detectHerdrEnvironment(
      { HERDR_SOCKET: "/tmp/herdr.sock", HERDR_PANE_ID: "p3" },
      { hcInstalled: false, homeDir: "/home/dev" },
    );
    expect(tui.runtime).toBe("herdr-tui");
    expect(tui.herdrPaneId).toBe("p3");

    const none = detectHerdrEnvironment({}, { hcInstalled: false, homeDir: "/home/dev" });
    expect(none.runtime).toBe("none");
  });

  it("parses <hc ...> message envelopes cleanly without confusing normal prompts", () => {
    expect(parseHcMessageEnvelope("<hc from=t9>Build green</hc>")).toEqual({
      isHcMessage: true,
      header: "hc from=t9",
      body: "Build green",
    });
    expect(parseHcMessageEnvelope("refactor auth module")).toEqual({
      isHcMessage: false,
      body: "refactor auth module",
    });
  });

  it("invokes hc CLI commands with Herdr App space/tab labels and handles wait exit 9", async () => {
    const calls: { binary: string; args: readonly string[] }[] = [];
    const exec: HcExecFn = async (binary, args) => {
      calls.push({ binary, args });
      if (args[0] === "ls") return { exitCode: 0, stdout: JSON.stringify([{ id: "t1", state: "working" }]), stderr: "" };
      if (args[0] === "wait") return { exitCode: 9, stdout: JSON.stringify({ state: "blocked" }), stderr: "" };
      if (args[0] === "read") return { exitCode: 0, stdout: "line 1\nline 2\n", stderr: "" };
      return { exitCode: 0, stdout: "{}", stderr: "" };
    };

    const hc = new HcClient({ binary: "hc", exec });
    const terminals = await hc.ls({ all: true });
    expect(terminals).toEqual([{ id: "t1", state: "working" }]);

    await hc.run({
      command: "harsi",
      args: ["--role", "reviewer"],
      bg: true,
      name: "rev",
      space: "main",
      tab: "review",
    });
    expect(calls.at(-1)?.args).toEqual([
      "run", "--json", "--bg", "--name", "rev",
      "--label", "herdr.space=main", "--label", "herdr.tab=review",
      "harsi", "--role", "reviewer",
    ]);

    const waitRes = await hc.wait("rev");
    expect(waitRes.blocked).toBe(true);
    expect(waitRes.exitCode).toBe(9);
    expect(await hc.read("rev", 40)).toContain("line 2");
  });

  it("supports `harsi integrations herdr --json` and `--install-template`", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "harsi-hc-tpl-"));
    tempDirs.push(tmp);

    const res = await runCli([
      "integrations", "herdr", "--json", "--install-template", "--templates-dir", tmp,
    ]);
    expect(res.exitCode).toBe(0);
    const parsed = JSON.parse(res.stdout) as {
      skillName: string;
      installedTemplatePath: string;
      herdrAppModSnippet: string;
    };
    expect(parsed.skillName).toBe("herdr-orchestration");
    expect(parsed.installedTemplatePath).toBe(path.join(tmp, "harsi.md"));
    expect(parsed.herdrAppModSnippet).toContain("terminal.report?.app !== 'harsi'");

    const written = readFileSync(parsed.installedTemplatePath, "utf8");
    expect(written).toContain("name: harsi");
    expect(written).toContain("command: harsi");
  });
});
