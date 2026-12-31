// Снимки для магазина из настоящего расширения на вымышленной странице магазина.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { unzipSync } from 'fflate';
import { chromium } from 'playwright';

const TEXT = {
  en: {
    title: 'Checkout', item: 'Desk lamp', total: 'Total', pay: 'Pay', fail: 'Payment failed. Please try again.',
    bug: 'Clicked “Pay” and got an error',
    heads: ['The report stays on your computer', 'Everything a developer needs, in one ZIP', 'Record the bug, then click “Done”'],
    sub: 'No sign-up. Recognized passwords and tokens are masked.',
  },
  ru: {
    title: 'Оформление заказа', item: 'Настольная лампа', total: 'Итого', pay: 'Оплатить', fail: 'Оплата не прошла. Попробуйте ещё раз.',
    bug: 'Нажал «Оплатить» и получил ошибку',
    heads: ['Отчёт остаётся на вашем компьютере', 'Всё для разработчика в одном ZIP', 'Запишите ошибку и нажмите «Готово»'],
    sub: 'Без регистрации. Распознанные пароли и токены скрыты.',
  },
};
const shop = (t) => `<!doctype html><meta charset="utf-8"><title>${t.title}</title><style>
body{margin:0;background:#eef1f4;font:18px/1.5 system-ui;color:#1c2024}main{width:560px;margin:70px 0 0 90px;padding:36px;background:#fff;border-radius:12px}
h1{margin:0 0 20px;font-size:30px}.r{display:flex;justify-content:space-between;padding:14px 0;border-top:1px solid #dfe4e8}
button{width:100%;margin-top:18px;padding:14px;border:0;border-radius:8px;background:#1d6b4f;color:#fff;font:600 18px system-ui}.e{margin:18px 0 0;color:#b3261e;visibility:hidden}</style>
<main><h1>${t.title}</h1><div class="r"><span>${t.item}</span><span>$48.00</span></div><div class="r"><b>${t.total}</b><b>$48.00</b></div><button>${t.pay}</button><p class="e">${t.fail}</p></main>
<script>document.querySelector('button').onclick=()=>{fetch('/api/pay?token=demo-token-123',{method:'POST',body:JSON.stringify({login:'demo',amount:48})}).then(r=>{if(r.ok)return;document.querySelector('.e').style.visibility='visible';console.error('Payment failed: HTTP',r.status)});
setTimeout(()=>{null.receipt},50)}</script>`;
const frame = (head, body, sub = '') => `<!doctype html><meta charset="utf-8"><style>*{box-sizing:border-box}body{margin:0;width:1280px;height:800px;overflow:hidden;background:#26201f;font-family:system-ui;color:#fff}
h1{margin:0;padding:34px 48px 26px;font-size:40px;line-height:1.2}.stage{position:absolute;left:48px;right:48px;top:112px;bottom:0;overflow:hidden;border-radius:12px 12px 0 0;background:#fff}
.stage>img.page{width:1184px;display:block}.pop{position:absolute;right:28px;top:18px;border-radius:10px;box-shadow:0 12px 44px rgb(0 0 0/.4);height:650px}
.sub{margin:-18px 48px 0;font-size:24px;color:#e4d9d6}.sub+.stage{top:152px}
</style><h1>${head}</h1>${sub && `<p class="sub">${sub}</p>`}<div class="stage">${body}</div>`;
const img = (buffer, cls) => `<img class="${cls}" src="data:image/png;base64,${buffer.toString('base64')}">`;

for (const [lang, t] of Object.entries(TEXT)) {
  const server = createServer((q, s) => (q.url.startsWith('/api')
    ? s.writeHead(500, { 'content-type': 'application/json' }).end('{"error":"gateway"}')
    : s.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(shop(t))));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://localhost:${server.address().port}/`;
  const profile = mkdtempSync(join(tmpdir(), 'zipbug-store-'));
  const ext = resolve('dist-e2e');
  const context = await chromium.launchPersistentContext(profile, {
    ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : { channel: 'chromium' }),
    headless: true, viewport: { width: 1184, height: 688 }, colorScheme: 'light',
    args: [`--lang=${lang}`, '--headless=new', `--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
  });
  try {
    const sw = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
    for (let i = 0; i < 50 && (await sw.evaluate(async () => (await chrome.scripting.getRegisteredContentScripts()).length)) < 2; i++) await new Promise((r) => setTimeout(r, 100));
    await sw.evaluate(() => chrome.storage.local.set({ consent: 'demo', consentVersion: 3, settings: { html: true } }));
    const page = await context.newPage();
    await page.goto(url);
    await page.locator('button').click();
    await page.waitForTimeout(2500);
    const tabId = await sw.evaluate(async (u) => (await chrome.tabs.query({})).find((x) => x.url === u).id, url);
    const plain = await page.screenshot();

    const popup = await context.newPage();
    await popup.setViewportSize({ width: 320, height: 600 });
    // Окно, открытое вкладкой, должно показывать состояние демонстрационной страницы.
    await popup.addInitScript((id) => { chrome.tabs.query = async () => [await chrome.tabs.get(id)]; }, tabId);
    await popup.goto(`chrome-extension://${new URL(sw.url()).host}/popup.html`);
    await popup.fill('#description', t.bug);
    await popup.waitForTimeout(400);
    const height = await popup.evaluate(() => Math.ceil(document.body.getBoundingClientRect().height));
    await popup.setViewportSize({ width: 320, height });
    const zoomed = await popup.screenshot();

    await sw.evaluate(() => chrome.storage.local.set({ settings: { fullHar: true, html: true } }));
    await page.bringToFront();
    const run = () => popup.evaluate(([id, d]) => chrome.runtime.sendMessage({ type: 'run', tabId: id, description: d }), [tabId, t.bug]);
    const first = await run();
    if (first.error) throw new Error(first.error);
    await page.locator('zipbug-panel').waitFor({ state: 'visible' });
    await page.waitForTimeout(1500);
    await page.locator('button').click();
    await page.waitForTimeout(2800);
    const recording = await page.screenshot();
    const second = await run();
    if (second.error) throw new Error(second.error);
    let item;
    for (let i = 0; i < 50 && !item; i++) {
      [item] = await sw.evaluate(() => chrome.downloads.search({ state: 'complete' }));
      await new Promise((r) => setTimeout(r, 100));
    }
    const saved = join(profile, 'report.html');
    writeFileSync(saved, unzipSync(readFileSync(item.filename))['report.html']);
    // Плашка отладки сжимает окно, и снимок в нём выходит с повтором, поэтому отчёт открываем в отдельном браузере.
    const clean = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
    const viewer = await clean.newPage({ viewport: { width: 1184, height: 688 }, colorScheme: 'light' });
    await viewer.goto(pathToFileURL(saved).href);
    await viewer.locator('.row', { hasText: '/api/pay' }).click();
    const report = await viewer.screenshot();

    const canvas = await clean.newPage({ viewport: { width: 1280, height: 800 } });
    const shots = [
      img(report, 'page'), img(plain, 'page') + img(zoomed, 'pop'), img(recording, 'page'),
    ];
    for (const [i, body] of shots.entries()) {
      await canvas.setContent(frame(t.heads[i], body, i === 0 ? t.sub : ''));
      await canvas.screenshot({ path: `store/images/${lang}-${i + 1}.png` });
    }
    if (lang === 'en') {
      await canvas.setViewportSize({ width: 440, height: 280 });
      await canvas.setContent(`<style>body{margin:0;height:280px;display:flex;align-items:center;justify-content:center;gap:4px;background:#26201f;color:#fff;font:700 54px system-ui}</style>${img(readFileSync('dist-e2e/icons/128.png'), '')}<span>ZipBug</span>`);
      await canvas.screenshot({ path: 'store/images/promo-440x280.png' });
    }
    await clean.close();
  } finally {
    await context.close();
    server.close();
    rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
  }
}
console.log('Готово: store/images/');
