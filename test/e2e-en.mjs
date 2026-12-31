// Chrome не на русском: в окне, панели и архиве не должно быть русского текста.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { strFromU8, unzipSync } from 'fflate';
import { chromium } from 'playwright';

const lang = process.argv[2] ?? 'de';
const server = createServer((_req, res) => res.writeHead(200, { 'content-type': 'text/html' })
  .end('<!doctype html><title>Test</title><style>p{color:red}</style><p>Hello</p><iframe></iframe><script>console.error("boom")</script>'));
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}/`;
const profile = mkdtempSync(join(tmpdir(), 'zipbug-'));
const ext = resolve('dist-e2e');
const context = await chromium.launchPersistentContext(profile, {
  ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : { channel: 'chromium' }),
  headless: true, env: { ...process.env, LANGUAGE: lang },
  args: [`--lang=${lang}`, '--headless=new', `--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
});
let failed = false;
try {
  const sw = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  const ui = await sw.evaluate(() => chrome.i18n.getUILanguage());
  assert.ok(ui.startsWith(lang), `язык Chrome ${ui}, ожидался ${lang}`);
  const latin = (text, where) => assert.doesNotMatch(text, /[а-яё]/i, where);

  latin(JSON.stringify(await sw.evaluate(() => chrome.runtime.getManifest())), 'манифест');
  await sw.evaluate(() => chrome.storage.local.set({ consent: 'test', consentVersion: 3 }));
  const popup = await context.newPage();
  await popup.setViewportSize({ width: 320, height: 600 });
  await popup.goto(`chrome-extension://${new URL(sw.url()).host}/popup.html`);
  await popup.waitForTimeout(300);
  latin(await popup.content(), 'окно');
  assert.equal(await popup.getAttribute('html', 'lang'), 'en');
  if (process.env.SHOT) await popup.screenshot({ path: process.env.SHOT.replace('.png', '-en.png'), fullPage: true });

  const page = await context.newPage();
  await page.goto(url);
  const tabId = await sw.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u).id, url);
  await sw.evaluate(() => chrome.storage.local.set({ settings: { fullHar: true, html: true, styles: true, storage: true } }));
  const run = () => popup.evaluate((id) => chrome.runtime.sendMessage({ type: 'run', tabId: id, description: '' }), tabId);
  assert.equal((await run()).result, 'recording');
  await page.locator('zipbug-panel').waitFor({ state: 'visible' });
  await page.waitForTimeout(1300);
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT.replace('.png', '-panel-en.png') });
  assert.equal((await run()).result, 'downloaded');
  let item;
  for (let i = 0; i < 50 && !item; i++) {
    [item] = await sw.evaluate(() => chrome.downloads.search({ state: 'complete' }));
    await new Promise((r) => setTimeout(r, 100));
  }
  const files = unzipSync(readFileSync(item.filename));
  for (const [name, body] of Object.entries(files)) if (!/\.(?:png|jpg)$/.test(name)) latin(strFromU8(body), name);
  assert.match(strFromU8(files['report.html']), /<title>Bug report/);
  console.log(`ok  Chrome на «${ui}»: всё на английском`);
} catch (e) {
  failed = true;
  console.error(e);
} finally {
  await context.close();
  server.close();
  try { rmSync(profile, { recursive: true, force: true, maxRetries: 5 }); } catch { /* временная папка */ }
}
process.exit(failed ? 1 : 0);
