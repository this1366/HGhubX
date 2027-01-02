#!/usr/bin/env node
// Fast zero-browser unit test runner for WebDAV favorite order / detail snapshot merging.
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
  const mod = await vite.ssrLoadModule("/tests/webdav-favorites-sync.ts");
  const result = mod.runWebdavFavoritesSyncTests();
  console.log(`PASS: ${result.passed} WebDAV favorite sync scenarios (${result.scenarios.join(", ")})`);
} finally {
  await vite?.close();
}
