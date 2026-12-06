import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, "../../..");

const REQUIRED_EARENDIL_PACKAGES = [
  "@earendil-works/pi-durable",
  "@earendil-works/pi-ai",
  "@earendil-works/chord",
  "@earendil-works/pi-schema",
  "@earendil-works/pi-telemetry",
] as const;

const EXACT_PIN_VERSION = "1.8.0";
const EXACT_SEMVER_RE = /^\d+\.\d+\.\d+$/;

interface PackageManifest {
  readonly name?: string;
  readonly dependencies?: Record<string, string>;
  readonly devDependencies?: Record<string, string>;
  readonly peerDependencies?: Record<string, string>;
  readonly optionalDependencies?: Record<string, string>;
}

interface PackageLock {
  readonly packages?: Record<string, { readonly version?: string }>;
}

function readJson<T>(filePath: string): T {
  return JSON.parse(readFileSync(filePath, "utf8")) as T;
}

describe("dependency exact-pin policy", () => {
  it("exact-pins all five @earendil-works/* packages to 1.8.0 in @harsi/core", () => {
    const corePkg = readJson<PackageManifest>(
      path.join(REPO_ROOT, "packages/core/package.json"),
    );

    for (const pkgName of REQUIRED_EARENDIL_PACKAGES) {
      const declaredVersion = corePkg.dependencies?.[pkgName];
      expect(
        declaredVersion,
        `${pkgName} must be declared in packages/core/package.json dependencies`,
      ).toBe(EXACT_PIN_VERSION);
      expect(declaredVersion).toMatch(EXACT_SEMVER_RE);
    }
  });

  it("allows no semver range prefixes on any @earendil-works/* dependency across the workspace", () => {
    const manifestPaths = [path.join(REPO_ROOT, "package.json")];
    const packagesDir = path.join(REPO_ROOT, "packages");
    for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        manifestPaths.push(path.join(packagesDir, entry.name, "package.json"));
      }
    }

    const dependencyFields = [
      "dependencies",
      "devDependencies",
      "peerDependencies",
      "optionalDependencies",
    ] as const;

    for (const manifestPath of manifestPaths) {
      const manifest = readJson<PackageManifest>(manifestPath);
      for (const field of dependencyFields) {
        const deps = manifest[field];
        if (!deps) {
          continue;
        }
        for (const [depName, spec] of Object.entries(deps)) {
          if (depName.startsWith("@earendil-works/")) {
            expect(
              spec,
              `${manifestPath} ${field}.${depName} must be an exact X.Y.Z pin`,
            ).toMatch(EXACT_SEMVER_RE);
          }
        }
      }
    }
  });

  it("resolves all five @earendil-works/* packages to 1.8.0 in package-lock.json", () => {
    const lockfile = readJson<PackageLock>(
      path.join(REPO_ROOT, "package-lock.json"),
    );

    for (const pkgName of REQUIRED_EARENDIL_PACKAGES) {
      const locked = lockfile.packages?.[`node_modules/${pkgName}`];
      expect(
        locked?.version,
        `package-lock.json node_modules/${pkgName} must resolve to ${EXACT_PIN_VERSION}`,
      ).toBe(EXACT_PIN_VERSION);
    }
  });
});
