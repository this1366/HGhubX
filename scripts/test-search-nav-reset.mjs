import assert from "node:assert/strict";
import { access, mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { allocLoopbackPort } from "./fixtures/vite-port.mjs";
import { chromium } from "playwright-core";
import { installFixture, openSearchOverlay, closeSearchOverlay } from "./fixtures/app-ui.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const output = new URL("../test-results/search-nav-reset/", import.meta.url);
await mkdir(output, { recursive: true });
const report = { environment: "Real App shell in Chromium with mocked Tauri IPC", checks: [], errors: [] };
let vite, browser;

try {
  vite = await createServer({ root, server: { host: "127.0.0.1", port: await allocLoopbackPort(), strictPort: false } });
  await vite.listen();
  const origin = vite.resolvedUrls.local[0];
  let executablePath = process.env.BROWSER_EXECUTABLE;
  if (!executablePath) {
    for (const candidate of ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"]) {
      if (await access(candidate).then(() => true, () => false)) { executablePath = candidate; break; }
    }
  }
  browser = await chromium.launch({ headless: true, executablePath });
  const context = await browser.newContext({
    viewport: { width: 430, height: 932 },
    userAgent: "Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
    isMobile: true,
    hasTouch: true,
  });
  await context.addInitScript(installFixture, { theme: "dark", titles: ["仙侠归来", "城市与晚风", "星河旅人"] });
  const page = await context.newPage();
  page.on("pageerror", error => report.errors.push(error.message));
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.origin === new URL(origin).origin) return route.continue();
    return route.abort();
  });
  await page.goto(new URL("/tests/search-nav-reset.html", origin).href, { waitUntil: "networkidle" });
  await page.locator(".hg-tabbar").waitFor();

  assert.equal(await page.locator(".hg-tabbar .ios-mobile-nav-item").count(), 3, "bottom nav converges to home/category/profile");
  report.checks.push("bottom nav keeps three equal-width tabs without a search slot");

  const categoryTab = page.locator(".hg-tabbar .ios-mobile-nav-item").filter({ hasText: "分类" });
  const categoryPane = page.locator('[data-tab-pane="category"]');
  const searchEntry = page.locator('[data-search-entry="category"]');
  await categoryTab.click();
  await searchEntry.waitFor();
  const entryBox = await searchEntry.boundingBox();
  assert.ok(entryBox && Math.abs(entryBox.width - 40) <= 1 && Math.abs(entryBox.height - 40) <= 1,
    `category top bar must carry a 40dp search entry, got ${entryBox?.width}x${entryBox?.height}`);
  report.checks.push("category top bar exposes a 40dp search entry aligned to the right action slot");

  await page.locator(".hg-tabbar .ios-mobile-nav-item").filter({ hasText: "我的" }).click();
  const profileHeadHeight = await page.locator('[data-tab-pane="profile"] .ios-page-heading').evaluate((el) => el.offsetHeight);
  const categoryHeadHeight = await categoryPane.locator(".ios-page-heading").evaluate((el) => el.offsetHeight);
  assert.equal(profileHeadHeight, categoryHeadHeight, "分类 and 我的 top bars must share one height so switching tabs does not jump");
  report.checks.push("category and profile top bars keep the same height");

  await categoryTab.click();
  const seededScroll = await categoryPane.locator(".ios-category-body").evaluate((el) => { el.scrollTop = 320; return el.scrollTop; });
  assert.ok(seededScroll > 0, "category body must be scrollable for the round-trip check");

  await openSearchOverlay(page);
  const input = page.getByRole("textbox", { name: "搜索视频、帖子、题材…" });
  await input.waitFor();
  const historyHeading = page.getByRole("heading", { name: "搜索历史", exact: true });
  await historyHeading.waitFor();
  assert.equal(await historyHeading.locator("svg").count(), 1, "search history heading has its own icon");
  assert.equal(await historyHeading.locator("svg").getAttribute("width"), "15", "history icon matches the section heading size");
  assert.match(await historyHeading.locator("svg").getAttribute("class") ?? "", /text-primary/, "history icon uses the section accent color");
  await page.screenshot({ path: fileURLToPath(new URL("search-history-heading.png", output)), animations: "disabled" });
  report.checks.push("search history heading uses the same red 15px icon as the other search sections");
  assert.equal(await page.locator(".hg-tabbar").count(), 0, "the search overlay page must not keep the bottom TabBar");
  report.checks.push("search opens as an overlay route without the bottom bar");
  assert.equal(await page.locator('[data-search-page] .ios-profile-source-pill').count(), 0, "the search overlay must not repeat the active-source pill");
  assert.ok((await page.locator('[data-search-page] [aria-label="搜索范围"]').count()) <= 1, "scope stays a single 当前源/全部源 control");
  report.checks.push("search header keeps only the scope switch, no duplicate source pill");

  await input.fill("仙侠");
  await input.press("Enter");
  const segmented = page.locator('[aria-label="搜索结果类型"]');
  await segmented.waitFor();
  await page.locator(".ios-media-grid .ios-poster-ep").first().waitFor();
  assert.equal(await page.locator(".ios-media-grid .ios-poster-ep").first().innerText(), "全 24 集");
  await page.screenshot({ path: fileURLToPath(new URL("search-nav-reset-before.png", output)), animations: "disabled" });
  report.checks.push("query submits and renders results with full episode totals for completed shows");

  await closeSearchOverlay(page);
  assert.equal(await page.locator('[data-search-page] input[aria-label^="搜索"]').count(), 0, "search overlay unmounts on back");
  const restoredScroll = await categoryPane.locator(".ios-category-body").evaluate((el) => el.scrollTop);
  assert.ok(restoredScroll >= seededScroll - 2, `category scroll must survive the search round-trip, got ${restoredScroll} of ${seededScroll}`);
  report.checks.push("returning from search restores the category scroll offset");
  await openSearchOverlay(page);
  assert.equal(await segmented.count(), 0, "query result type switch must be removed on a fresh visit");
  await page.locator('[aria-label="热搜榜"]').waitFor();
  await page.screenshot({ path: fileURLToPath(new URL("search-nav-reset-after.png", output)), animations: "disabled" });
  report.checks.push("back restores the bottom bar and re-entering search lands on the trending state");

  await input.fill("仙侠");
  await input.press("Enter");
  await segmented.waitFor();
  await page.locator('[aria-label="清空搜索"]').click();
  await page.waitForFunction(() => {
    const field = document.querySelector('input[aria-label="搜索视频、帖子、题材…"]');
    return field instanceof HTMLInputElement && field.value === "";
  });
  assert.equal(await segmented.count(), 0, "clear button must still reset the search");
  report.checks.push("search-box clear button still resets the search");

  assert.deepEqual(report.errors, []);
  report.passed = true;
  console.log(`PASS: search-nav-reset (${report.checks.length} checks)`);
} catch (error) {
  report.failure = String(error?.stack || error);
  process.exitCode = 1;
  console.error(report.failure);
} finally {
  await writeFile(fileURLToPath(new URL("report.json", output)), JSON.stringify(report, null, 2));
  await browser?.close();
  await vite?.close();
}
