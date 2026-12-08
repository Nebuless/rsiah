import { parseArgs } from "node:util";
import { normalizeCustomSlug, upsertCustomProvider } from "@harsi/providers";
import { resolveDefaultPiHome } from "./live-runtime.js";
import type { CliRunResult } from "./main.js";

export const REGISTER_LOCAL_USAGE =
  "  harsi models add-local <slug> <model-id> --base-url <loopback-url> --context-window <tokens> --max-output <tokens> [--key-env <name>] [--pi-home <dir>] [--json]";

function tokenLimit(raw: string | undefined, flag: string) {
  if (
    !raw ||
    !/^\d+$/.test(raw) ||
    Number(raw) <= 0 ||
    !Number.isSafeInteger(Number(raw))
  ) {
    throw new Error(`Expected a positive integer for ${flag}`);
  }
  return Number(raw);
}

/** A deliberately narrow preset for local OpenAI-compatible chat servers. No network or credential access. */
export async function registerLocal(args: string[]): Promise<CliRunResult> {
  const string = { type: "string" } as const;
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      "pi-home": string,
      "base-url": string,
      "context-window": string,
      "max-output": string,
      "key-env": string,
      json: { type: "boolean" },
    },
  });
  const [rawSlug, id] = positionals;
  if (
    positionals.length !== 2 ||
    !rawSlug ||
    !id ||
    /\s|[\x00-\x1f\x7f]/u.test(id)
  )
    throw new Error(REGISTER_LOCAL_USAGE);
  const slug = normalizeCustomSlug(rawSlug);
  const url = values["base-url"] && URL.parse(values["base-url"]);
  if (
    !url ||
    !["http:", "https:"].includes(url.protocol) ||
    !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      "Use an HTTP(S) loopback base URL without credentials, query parameters, or fragments (e.g. http://127.0.0.1:8000/v1).",
    );
  }
  const contextWindow = tokenLimit(
    values["context-window"],
    "--context-window",
  );
  const maxTokens = tokenLimit(values["max-output"], "--max-output");
  if (maxTokens > contextWindow)
    throw new Error("--max-output cannot exceed --context-window");
  const envVar = values["key-env"] ?? "HARSI_LOCAL_API_KEY";
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(envVar))
    throw new Error(
      "--key-env expects an environment variable name, not a credential",
    );
  await upsertCustomProvider(
    resolveDefaultPiHome(values["pi-home"]),
    {
      slug,
      name: slug,
      protocol: "openai-completions",
      baseUrl: url.href.replace(/\/+$/, ""),
      authMode: "api_key",
      envVar,
      models: [{ id, contextWindow, maxTokens }],
    },
    undefined,
    { createOnly: true },
  );
  const model = `custom.${slug}/${id}`;
  return {
    exitCode: 0,
    stderr: "",
    stdout: values.json
      ? `${JSON.stringify({ model, envVar })}\n`
      : `Registered ${model}. Set ${envVar} before inference (a dummy value suffices only if your server ignores authentication).\n`,
  };
}
