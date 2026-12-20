import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { Script, runInNewContext } from "node:vm";
import path from "node:path";
import { test } from "vitest";

const repoRoot = path.resolve(import.meta.dirname, "..");

function readRepoFile(relativePath: string): string {
  return readFileSync(path.join(repoRoot, relativePath), "utf8");
}

test("index.html keeps a stable root manifest link for production installability", () => {
  const indexHtml = readRepoFile("index.html");

  assert.match(indexHtml, /<link\s+rel="manifest"\s+href="\/manifest\.webmanifest"/i);
  assert.doesNotMatch(indexHtml, /href="[^"]*assets\/[^"]*\.webmanifest"/i);
});

test("service worker precache only includes stable root install assets", () => {
  const swSource = readRepoFile("public/sw.js");

  assert.match(swSource, /const CORE_ASSETS = \[[\s\S]*"\.\/"[\s\S]*"\.\/index\.html"[\s\S]*"\.\/manifest\.webmanifest"[\s\S]*\];/);
  assert.doesNotMatch(swSource, /icons\/icon-192\.png|icons\/icon-512\.png|icons\/apple-touch-icon\.png/);
});

test("service worker treats explicit app-update refreshes as fresh navigations with cached fallback", () => {
  const swSource = readRepoFile("public/sw.js");

  assert.match(swSource, /function isUpdateRefreshRequest\(url\)\s*\{\s*return url\.searchParams\.has\("app-updated"\);?\s*\}/);
  assert.match(swSource, /const FRESH_FETCH_TIMEOUT_MS = 8000;/);
  assert.match(swSource, /const cachedPage = await cache\.match\("\.\/index\.html"\);/);
  assert.match(swSource, /if \(isUpdateRefreshRequest\(url\)\) \{[\s\S]*fetchFresh\(request\)[\s\S]*return cachedPage \?\? response \?\? createOfflineResponse\(\);[\s\S]*return cachedPage \?\? createOfflineResponse\(\);[\s\S]*\}/);
});

test("service worker activation claims clients without forcing window navigations", () => {
  const swSource = readRepoFile("public/sw.js");

  assert.match(swSource, /if \(event\.data === "SKIP_WAITING"\) \{\s*self\.skipWaiting\(\);\s*\}/);
  assert.match(swSource, /const staleKeys = keys\.filter\(\(key\) => key !== CACHE_NAME\);/);
  assert.match(swSource, /await self\.clients\.claim\(\);/);
  assert.doesNotMatch(swSource, /client\.navigate\(refreshUrl\)/);
});

test("bootstrap patch clears update and retry params after the refreshed app loads", () => {
  const patchSource = readRepoFile("scripts/patch-index-bootstrap.mjs");

  assert.match(patchSource, /cleanUrl\.searchParams\.delete\("app-updated"\);/);
  assert.match(patchSource, /cleanUrl\.searchParams\.delete\("app-update-source"\);/);
  assert.match(patchSource, /cleanUrl\.searchParams\.delete\(retryParamName\);/);
  assert.match(patchSource, /cleanUrl\.searchParams\.delete\(retryReasonParamName\);/);
});

test("emitted inline bootstrap runs success cleanup and retries module-load failures", async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "whatfees-bootstrap-"));
  try {
    mkdirSync(path.join(directory, "dist"));
    const index = path.join(directory, "dist", "index.html");
    writeFileSync(index, '  <script type="module" crossorigin src="./assets/app.js"></script>\n</body>');
    execFileSync(process.execPath, [path.join(repoRoot, "scripts/patch-index-bootstrap.mjs")], { cwd: directory });
    const html = readFileSync(index, "utf8");
    const source = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
    assert.ok(source);
    assert.doesNotThrow(() => new Script(source));
    assert.doesNotMatch(html, /<script type="module"/);

    // Stub only the dynamic import; run the emitted runtime against browser-shaped ports.
    const runtime = source.replace("import(entryPath)", "loadEntry(entryPath)");
    assert.notEqual(runtime, source);
    for (const fail of [false, true]) {
      const url = "https://example.test/?app-updated=1&app-update-source=worker&app-bootstrap-retry=1&app-bootstrap-reason=module-load&keep=1";
      let historyUrl = "";
      let replacedUrl = "";
      let retryDelay = 0;
      const status = { textContent: "", setAttribute() {} };
      const document = {
        body: { classList: { add() {} } },
        getElementById: (id: string) => id === "startup-splash-status" ? status : null
      };
      const window = {
        location: { href: url, replace(next: string) { replacedUrl = next; } },
        history: { state: null, replaceState(_state: unknown, _title: string, next: string) { historyUrl = next; } },
        setTimeout(callback: () => void, delay: number) { retryDelay = delay; callback(); }
      };
      runInNewContext(runtime, {
        URL, Error, Event, document, window, console: { warn() {}, error() {} },
        loadEntry: async (entry: string) => {
          assert.equal(entry, "./assets/app.js");
          if (fail) throw new Error("Failed to fetch dynamically imported module");
        }
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (fail) {
        assert.equal(retryDelay, 5000);
        assert.equal(new URL(replacedUrl).searchParams.get("app-bootstrap-retry"), "2");
        assert.equal(new URL(replacedUrl).searchParams.get("app-bootstrap-reason"), "module-load");
        assert.match(status.textContent, /Retrying in 5s/);
      } else {
        assert.equal(historyUrl, "https://example.test/?keep=1");
        assert.equal(status.textContent, "");
        assert.equal(retryDelay, 0);
      }
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("production stamping emits the Android web-version manifest", () => {
  const stampSource = readRepoFile("scripts/stamp-sw-version.mjs");

  assert.match(stampSource, /app-version\.json/);
  assert.match(stampSource, /JSON\.stringify\(\{ version: appVersion, buildId: appBuildId \}/);
});
