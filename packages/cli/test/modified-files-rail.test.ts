import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { collectModifiedFiles } from "@harsi/rsi";
import { afterEach, expect, it } from "vitest";
import { EditorBar, HARSI_MIDNIGHT_THEME, TelemetryRailComponent, TuiMainScreen, VirtualTerminal, compileTheme, stripTerminalSequences, visibleWidth } from "../src/index.js";
import { createDefaultHostStatus } from "../src/components/status-footer.js";

const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "harsi-modified-"));
  dirs.push(dir);
  return dir;
};
const git = (dir: string, ...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

it("collects tracked and untracked changes and handles non-repositories", async () => {
  const dir = tempDir();
  expect(await collectModifiedFiles(dir)).toEqual([]);
  git(dir, "init");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "user.name", "Test");
  writeFileSync(path.join(dir, "tracked.txt"), "before\n");
  git(dir, "add", "tracked.txt");
  git(dir, "commit", "-m", "initial");
  writeFileSync(path.join(dir, "tracked.txt"), "after\nextra\n");
  writeFileSync(path.join(dir, "new.txt"), "new\n");
  expect(await collectModifiedFiles(dir)).toEqual([
    { path: "new.txt", added: 0, removed: 0, untracked: true },
    { path: "tracked.txt", added: 2, removed: 1 },
  ]);
});

it("renders narrow paths, stats, untracked files and overflow within the rail", () => {
  const theme = compileTheme(HARSI_MIDNIGHT_THEME);
  const modifiedFiles = [
    { path: "very/long/path/to/app.ts", added: 12, removed: 3 },
    { path: "new.ts", added: 0, removed: 0, untracked: true },
    ...Array.from({ length: 5 }, (_, i) => ({ path: `file${i}`, added: 1, removed: 0 })),
  ];
  const rail = new TelemetryRailComponent({ status: { ...createDefaultHostStatus(), modifiedFiles }, taskGraph: { nodes: [] }, theme });
  const lines = rail.render(20);
  const plain = lines.map(stripTerminalSequences).join("\n");
  expect(plain).toContain("MODIFIED FILES");
  expect(plain).toContain("app.ts +12 -3");
  expect(plain).toContain("[new]");
  expect(plain).toContain("+1 more");
  expect(lines.every(line => visibleWidth(line) <= 20)).toBe(true);
});

it("shows the modified count only in the collapsed dock", () => {
  const editor = new EditorBar({ tui: new TuiMainScreen(new VirtualTerminal({ columns: 100, rows: 24 })), theme: compileTheme(HARSI_MIDNIGHT_THEME) });
  editor.setDockState({ modifiedFileCount: 3 });
  expect(editor.render(100).map(stripTerminalSequences).join("\n")).toContain("[mod 3]");
  editor.setDockState({ railExpanded: true });
  expect(editor.render(100).map(stripTerminalSequences).join("\n")).not.toContain("[mod 3]");
});
