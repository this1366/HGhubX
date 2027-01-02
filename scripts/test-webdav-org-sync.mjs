#!/usr/bin/env node
// Fast zero-browser unit test runner for WebDAV source-organization merge and updatedAt stamping.
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
let vite;

try {
  vite = await createServer({
    root,
    logLevel: "error",
    optimizeDeps: { noDiscovery: true },
    server: { middlewareMode: true, hmr: false },
    appType: "custom",
  });
  const mod = await vite.ssrLoadModule("/tests/webdav-org-sync.ts");
  const result = mod.runWebdavOrgSyncTests();
  console.log(`PASS: ${result.passed} WebDAV source-organization sync scenarios (${result.scenarios.join(", ")})`);
} finally {
  await vite?.close();
}
