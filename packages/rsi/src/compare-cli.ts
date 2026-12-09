import { readFile } from "node:fs/promises";
import { compareRsiTrials, type RsiTrialBatch } from "./measured-workflow.js";

const args = process.argv.slice(2);
if (args.length !== 2 || args.includes("--help")) {
  console.error(
    "Usage: eval:rsi:compare <reference.json> <candidate.json> (matched trial batches; no model calls)",
  );
  process.exitCode = args.includes("--help") ? 0 : 2;
} else {
  try {
    const read = async (file: string) =>
      JSON.parse(await readFile(file, "utf8")) as RsiTrialBatch;
    const [reference, candidate] = await Promise.all([
      read(args[0]!),
      read(args[1]!),
    ]);
    console.log(
      JSON.stringify(compareRsiTrials(reference, candidate), null, 2),
    );
  } catch (error) {
    console.error(
      error instanceof SyntaxError
        ? "Invalid trial batch JSON"
        : error instanceof Error
          ? error.message
          : "Could not compare trials",
    );
    process.exitCode = 1;
  }
}
