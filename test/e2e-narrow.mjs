// Доступ выдан только сайту 127.0.0.1: API на другом домене и полная запись на сайте без доступа.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { strFromU8, unzipSync } from 'fflate';
import { chromium } from 'playwright';

const page = `<!doctype html><title>Page</title><button id="go">Go</button><input id="secret" type="password" value="S3CRET" style="position:fixed;left:0;top:200px;width:200px;height:40px"><script>
const api = location.origin.replace('127.0.0.1', 'localhost');
document.getElementById('go').onclick = async () => {
  await fetch(api + '/ok').then((r) => r.text());
  await fetch(api + '/fail', { method: 'POST', body: 'cross-payload' }).then((r) => r.text());
  await fetch(api + '/ok').then((r) => r.text());
  await fetch(api + '/closed', { method: 'POST', body: 'closed-payload' }).catch(() => {});
  window.done = true;
};</script>`;
const server = createServer((req, res) => {
  const cors = req.url === '/closed' ? {} : { 'access-control-allow-origin': '*' };
  if (req.url === '/') res.writeHead(200, { 'content-type': 'text/html' }).end(page);
  else if (req.url === '/ok') res.writeHead(200, { ...cors, 'content-type': 'text/plain', 'cache-control': 'no-store' }).end('fine');
  else res.writeHead(502, { ...cors, 'content-type': 'text/plain' }).end('cross-response');
});
await new Promise((r) => server.listen(0, r));
const { port } = server.address();
const profile = mkdtempSync(join(tmpdir(), 'zipbug-'));
const ext = resolve('dist-e2e-narrow');
const context = await chromium.launchPersistentContext(profile, {
  ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : { channel: 'chromium' }),
  headless: true, args: ['--headless=new', `--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
});
let failed = false;
try {
  const sw = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  for (let i = 0; i < 50 && (await sw.evaluate(async () => (await chrome.scripting.getRegisteredContentScripts()).length)) < 2; i++) {
    await new Promise((r) => setTimeout(r, 100));
  }
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${new URL(sw.url()).host}/popup.html`);
  let seen = 0;
  const scenario = async (url, settings) => {
    // Без щелчка по значку Chrome не даёт сделать снимок
    await sw.evaluate((s) => chrome.storage.local.set({ consent: 'test', consentVersion: 3, settings: { screenshot: false, fullHar: false, ...s } }), settings);
    const tab = await context.newPage();
    await tab.goto(url);
    await tab.waitForTimeout(500);
    const tabId = await sw.evaluate(async () => (await chrome.tabs.query({ active: true }))[0].id);
    const run = async () => {
      const answer = await popup.evaluate((id) => chrome.runtime.sendMessage({ type: 'run', tabId: id, description: '' }), tabId);
      assert.ok(!answer.error, answer.error);
    };
    if (settings.fullHar) { await run(); await tab.waitForTimeout(1500); }
    await tab.locator('#go').click();
    await tab.waitForFunction(() => window.done);
    await tab.waitForTimeout(500);
    await run();
    for (let i = 0; i < 50; i++) {
      const items = await sw.evaluate(() => chrome.downloads.search({ state: 'complete', orderBy: ['-startTime'] }));
      if (items.length > seen) {
        seen = items.length;
        const files = unzipSync(readFileSync(items[0].filename));
        await tab.close();
        return (name) => (name.endsWith('.png') ? files[name] : JSON.parse(strFromU8(files[name])));
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('Архив не скачался');
  };
  const named = (har, path) => har.log.entries.filter((e) => new URL(e.request.url).pathname === path);

  const light = await scenario(`http://127.0.0.1:${port}/`, {});
  const har = light('network.har');
  const [fail, ...more] = named(har, '/fail');
  assert.equal(more.length, 0, 'запрос повторился');
  assert.deepEqual([fail.request.method, fail.response.status, fail.request.postData.text, fail.response.content.text],
    ['POST', 502, 'cross-payload', 'cross-response']);
  assert.equal(named(har, '/ok').length, 2, 'успешные запросы');
  const [closed, ...rest] = named(har, '/closed');
  assert.equal(rest.length, 0);
  assert.equal(closed.request.postData.text, 'closed-payload');
  assert.match(closed.response._error, /TypeError/);
  assert.equal(closed.response.content.text, undefined);
  assert.deepEqual(light('steps.json').map((s) => s.name), ['Page', 'Go']);
  console.log('ok  API на домене без доступа');

  const full = await scenario(`http://localhost:${port}/`, { fullHar: true, screenshot: true });
  assert.deepEqual(full('steps.json').map((s) => [s.kind, s.name]), [['navigate', 'Page'], ['click', 'Go']]);
  assert.equal(named(full('network.har'), '/fail')[0].response.content.text, 'cross-response');
  const color = await popup.evaluate(async (data) => {
    const img = new Image();
    img.src = 'data:image/png;base64,' + data;
    await img.decode();
    const g = Object.assign(document.createElement('canvas'), { width: img.naturalWidth, height: img.naturalHeight }).getContext('2d');
    g.drawImage(img, 0, 0);
    return [...g.getImageData(100, 220, 1, 1).data.slice(0, 3)].join();
  }, Buffer.from(full('screenshot.png')).toString('base64'));
  assert.equal(color, '124,135,148', 'пароль на снимке открыт');
  console.log('ok  действия в полной записи на сайте без доступа');
} catch (e) {
  failed = true;
  console.error(e);
} finally {
  await context.close();
  server.close();
  try { rmSync(profile, { recursive: true, force: true, maxRetries: 5 }); } catch { /* временная папка */ }
}
process.exit(failed ? 1 : 0);
