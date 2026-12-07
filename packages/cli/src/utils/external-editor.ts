import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export async function launchExternalEditor(text: string): Promise<string | null> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "harsi-editor-"));
  const file = path.join(dir, "prompt.md");
  try {
    await writeFile(file, text, { mode: 0o600 });
    const command = process.env.VISUAL || process.env.EDITOR || "vi";
    const code = await new Promise<number | null>((resolve, reject) => {
      const child = spawn("sh", ["-c", 'exec ' + command + ' "$1"', "harsi-editor", file], { stdio: "inherit" });
      child.once("error", reject);
      child.once("exit", resolve);
    });
    if (code === 126 || code === 127) {
      throw new Error(`Editor command "${command}" could not be executed (exit ${code})`);
    }
    return code === 0 ? await readFile(file, "utf8") : null;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
