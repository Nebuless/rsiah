import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, "../../..");
const PACKAGES_DIR = path.join(REPO_ROOT, "packages");
const ADAPTERS_DIR = path.join(PACKAGES_DIR, "core/src/adapters");

const RESTRICTED_PACKAGES = [
  "@earendil-works/pi-durable",
  "@earendil-works/pi-ai",
] as const;

const CODE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
]);
const IGNORED_DIRS = new Set(["node_modules", "dist", ".git"]);

function walkCodeFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (IGNORED_DIRS.has(entry.name)) {
      continue;
    }
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkCodeFiles(fullPath));
    } else if (
      entry.isFile() &&
      CODE_EXTENSIONS.has(path.extname(entry.name))
    ) {
      results.push(fullPath);
    }
  }
  return results;
}

function isInsideAdapters(filePath: string): boolean {
  const rel = path.relative(ADAPTERS_DIR, filePath);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function findDirectPackageImports(source: string): string[] {
  const specifiers: string[] = [];
  const patterns = [
    /(?:import|export)\s+(?:type\s+)?[\s\S]*?\sfrom\s*["']([^"']+)["']/g,
    /import\s*\(\s*["']([^"']+)["']\s*\)/g,
    /import\s+["']([^"']+)["']/g,
    /require\s*\(\s*["']([^"']+)["']\s*\)/g,
  ];

  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      const spec = match[1];
      if (!spec) {
        continue;
      }
      if (
        RESTRICTED_PACKAGES.some(
          (restricted) =>
            spec === restricted || spec.startsWith(`${restricted}/`),
        )
      ) {
        specifiers.push(spec);
      }
    }
  }
  return specifiers;
}

describe("adapter isolation boundary", () => {
  it("forbids direct imports of @earendil-works/pi-durable and @earendil-works/pi-ai anywhere in the repo outside packages/core/src/adapters/", () => {
    const allCodeFiles = walkCodeFiles(REPO_ROOT);
    const nonAdapterFiles = allCodeFiles.filter(
      (file) => !isInsideAdapters(file),
    );
    expect(nonAdapterFiles.length).toBeGreaterThan(0);

    const violations: string[] = [];
    for (const filePath of nonAdapterFiles) {
      const source = readFileSync(filePath, "utf8");
      const directImports = findDirectPackageImports(source);
      if (directImports.length > 0) {
        violations.push(
          `${path.relative(REPO_ROOT, filePath)} -> ${directImports.join(", ")}`,
        );
      }
    }

    expect(violations).toEqual([]);
  });

  it("keeps all package source and test files free of as any and @ts-ignore/@ts-expect-error suppressions", () => {
    const allFiles = walkCodeFiles(PACKAGES_DIR).filter((filePath) => {
      if (path.resolve(filePath) === path.resolve(fileURLToPath(import.meta.url))) {
        return false;
      }
      const rel = path.relative(PACKAGES_DIR, filePath);
      const bucket = rel.split(path.sep)[1];
      return bucket === "src" || bucket === "test";
    });
    expect(allFiles.length).toBeGreaterThan(0);

    const suppressions: string[] = [];
    const forbiddenPattern = /\bas\s+any\b|@ts-ignore|@ts-expect-error/;
    for (const filePath of allFiles) {
      const source = readFileSync(filePath, "utf8");
      if (forbiddenPattern.test(source)) {
        suppressions.push(path.relative(REPO_ROOT, filePath));
      }
    }

    expect(suppressions).toEqual([]);
  });
});
