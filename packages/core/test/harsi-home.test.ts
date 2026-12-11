import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_HARSI_DIR_NAME,
  resolveDefaultHarsiHome,
} from "../src/index.js";

describe("resolveDefaultHarsiHome", () => {
  it("defaults to ~/.harsi and stays isolated from Pi agent's PI_HOME / ~/.pi", () => {
    const resolved = resolveDefaultHarsiHome(
      undefined,
      { PI_HOME: "/custom/.pi" },
      "/home/tester",
    );
    expect(DEFAULT_HARSI_DIR_NAME).toBe(".harsi");
    expect(resolved).toBe(path.join("/home/tester", ".harsi"));
    expect(resolved).not.toContain(".pi");
  });

  it("honors HARSI_HOME and explicit path overrides in precedence order", () => {
    expect(
      resolveDefaultHarsiHome(undefined, { HARSI_HOME: "/srv/harsi-root" }, "/home/tester"),
    ).toBe(path.resolve("/srv/harsi-root"));
    expect(
      resolveDefaultHarsiHome("/tmp/explicit-harsi", { HARSI_HOME: "/srv/harsi-root" }, "/home/tester"),
    ).toBe(path.resolve("/tmp/explicit-harsi"));
  });
});
