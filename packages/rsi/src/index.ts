export const PACKAGE_NAME = "@harsi/rsi" as const;

export * from "./sim-store.js";
export * from "./fast-loop.js";
export * from "./rsi-optimize.js";
export * from "./canary.js";
export * from "./autonomous.js";
export * from "./rsi-extension.js";
export * from "./host-client-impl.js";
export * from "./eval-runner.js";
export * from "./eval-cli.js";

import { HARSI_CORE_DOCS } from "@harsi/core";
import { RsiFastLoopDoc } from "./fast-loop.js";

export const HARSI_RSI_DOCS = [...HARSI_CORE_DOCS, RsiFastLoopDoc] as const;
export * from "./measured-workflow.js";
