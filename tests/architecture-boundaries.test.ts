import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const SRC_ROOT = resolve(process.cwd(), "src");

function collectTsFiles(dir: string): string[] {
  const results: string[] = [];
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return results;
  }
  for (const name of entries) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      results.push(...collectTsFiles(full));
    } else if (name.endsWith(".ts") || name.endsWith(".tsx")) {
      results.push(full);
    }
  }
  return results;
}

function extractImports(content: string): string[] {
  const out: string[] = [];
  const regex = /(?:import|export)\s+(?:type\s+)?[\s\S]*?\s+from\s+["']([^"']+)["']/g;
  for (const m of content.matchAll(regex)) {
    out.push(m[1]);
  }
  const bareImportRegex = /^\s*import\s+["']([^"']+)["']/gm;
  for (const m of content.matchAll(bareImportRegex)) {
    out.push(m[1]);
  }
  return out;
}

function resolveImportTarget(fromFile: string, spec: string): string {
  if (spec.startsWith("@shared/")) {
    return `src/shared/${spec.slice("@shared/".length)}`;
  }
  if (!spec.startsWith(".")) return spec;
  const resolved = resolve(fromFile, "..", spec);
  const rel = relative(SRC_ROOT, resolved).replace(/\\/g, "/");
  return `src/${rel}`;
}

function assertNoForbiddenImports(
  layerDir: string,
  forbiddenPrefixesOrExact: string[],
): void {
  const files = collectTsFiles(join(SRC_ROOT, layerDir));
  expect(files.length).toBeGreaterThan(0);

  const violations: string[] = [];
  for (const file of files) {
    const content = readFileSync(file, "utf8");
    const relFile = `src/${relative(SRC_ROOT, file).replace(/\\/g, "/")}`;
    for (const rawSpec of extractImports(content)) {
      const target = resolveImportTarget(file, rawSpec);
      for (const rule of forbiddenPrefixesOrExact) {
        if (target === rule || target.startsWith(`${rule}/`) || target.startsWith(`${rule}.`)) {
          violations.push(`${relFile} -> ${target} (forbidden: ${rule})`);
        }
      }
    }
  }
  expect(violations).toEqual([]);
}

describe("Hexagonal Architecture dependency boundaries", () => {
  test("src/shared/* is pure TypeScript with zero Node/Bun, framework, or other layer dependencies", () => {
    const files = collectTsFiles(join(SRC_ROOT, "shared"));
    expect(files.length).toBeGreaterThan(0);

    const violations: string[] = [];
    for (const file of files) {
      const content = readFileSync(file, "utf8");
      const relFile = `src/${relative(SRC_ROOT, file).replace(/\\/g, "/")}`;
      for (const rawSpec of extractImports(content)) {
        const target = resolveImportTarget(file, rawSpec);
        if (!target.startsWith("src/shared/")) {
          violations.push(`${relFile} -> ${target} (only src/shared/* imports allowed)`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  test("src/domain/* has zero framework, storage, ACP, or adapter dependencies", () => {
    assertNoForbiddenImports("domain", [
      "grammy",
      "hono",
      "bun:sqlite",
      "@yitom/acp-client",
      "puppeteer-core",
      "pele",
      "@resvg/resvg-js",
      "src/ports",
      "src/application",
      "src/adapters",
      "src/telegram",
      "src/server",
      "src/storage",
      "src/acp",
      "src/mcp",
      "src/bootstrap",
      "@earendil-works/pi-codemode",
      "@modelcontextprotocol/client",
      "@modelcontextprotocol/server",
    ]);
  });

  test("src/ports/* depends only on domain/shared/config types, never implementations or frameworks", () => {
    assertNoForbiddenImports("ports", [
      "grammy",
      "hono",
      "bun:sqlite",
      "puppeteer-core",
      "pele",
      "@resvg/resvg-js",
      "src/application",
      "src/adapters",
      "src/telegram",
      "src/server",
      "src/storage",
      "src/acp",
      "src/mcp",
      "src/bootstrap",
      "@earendil-works/pi-codemode",
      "@modelcontextprotocol/client",
      "@modelcontextprotocol/server",
    ]);
  });

  test("src/application/* depends only on domain/ports/shared/config, never concrete frameworks or adapters", () => {
    assertNoForbiddenImports("application", [
      "grammy",
      "hono",
      "bun:sqlite",
      "puppeteer-core",
      "pele",
      "@resvg/resvg-js",
      "src/adapters",
      "src/telegram",
      "src/server",
      "src/storage",
      "src/acp",
      "src/mcp",
      "src/bootstrap",
      "@earendil-works/pi-codemode",
      "@modelcontextprotocol/client",
      "@modelcontextprotocol/server",
    ]);
  });

  test("src/server/* (HTTP/WS driving adapter) depends only on inbound ports + webapp/auth, never telegram/storage/acp/grammy", () => {
    assertNoForbiddenImports("server", [
      "grammy",
      "bun:sqlite",
      "puppeteer-core",
      "pele",
      "@resvg/resvg-js",
      "src/telegram",
      "src/storage",
      "src/acp",
      "src/mcp",
      "src/notifications",
      "src/adapters",
      "src/bootstrap",
      "@earendil-works/pi-codemode",
      "@modelcontextprotocol/client",
      "@modelcontextprotocol/server",
    ]);
  });

  test("src/notifications/* and src/media/* remain completely decoupled from grammy and src/telegram/*", () => {
    assertNoForbiddenImports("notifications", [
      "grammy",
      "hono",
      "bun:sqlite",
      "src/telegram",
      "src/adapters",
      "src/bootstrap",
    ]);
    assertNoForbiddenImports("media", [
      "grammy",
      "hono",
      "bun:sqlite",
      "src/telegram",
      "src/adapters",
      "src/bootstrap",
    ]);
  });

  test("src/telegram/* remains decoupled from src/acp/*, src/server/*, src/bootstrap/*, and hono", () => {
    assertNoForbiddenImports("telegram", [
      "hono",
      "src/acp",
      "src/server",
      "src/bootstrap",
    ]);
  });

  test("src/application/* contains zero references to config.telegram or t.me/ links", () => {
    const appFiles = collectTsFiles(join(SRC_ROOT, "application"));
    expect(appFiles.length).toBeGreaterThan(0);
    const leaks: string[] = [];
    for (const file of appFiles) {
      const content = readFileSync(file, "utf8");
      const relFile = `src/${relative(SRC_ROOT, file).replace(/\\/g, "/")}`;
      if (content.includes("config.telegram") || content.includes("t.me/")) {
        leaks.push(relFile);
      }
    }
    expect(leaks).toEqual([]);
  });
});
