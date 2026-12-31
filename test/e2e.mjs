import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { strFromU8, unzipSync } from 'fflate';
import { chromium } from 'playwright';

const SECRET = 'S3CRETVALUE';
// Лежит под нейтральным именем: в исходнике страницы его не распознать, но в storage.json быть не должно.
const STORED = 'STOREDVALUE';
const html = `<!doctype html><html lang="ru"><head><title>Тест</title>
<style>#box{color:rgb(1,2,3);width:200px}</style></head><body>
<div id="box">Привет</div><x-card></x-card>
<form><input type="password" name="password" value="${SECRET}"><input name="field1" id="typed"></form><input id="foreign"><p>${SECRET}@example.com</p><img src="/missing.png">
<script>
const savedFetch = window.fetch; // так делают некоторые библиотеки
document.querySelector('x-card').attachShadow({mode:'open'}).innerHTML='<b>внутри shadow</b>';
localStorage.setItem('theme','${STORED}'); document.cookie='visible=${STORED}';
document.getElementById('typed').setAttribute('value', 'S3CRET' + 'VALUE'); // так делает React
const form = new FormData(); form.append('login', 'S3CRET' + 'VALUE'); fetch('/api/form', {method:'POST', body: form});
console.error('Сбой %s', 'оплаты', {code: 42, token: '${SECRET}'});
Promise.reject(new Error('отклонено'));
fetch('/api?access_token=${SECRET}', {method:'POST', headers:{Authorization:'Bearer ${SECRET}'}, body: JSON.stringify({password:'${SECRET}'})});
setTimeout(() => { throw new TypeError('брошено'); });
</script></body></html>`;

const server = createServer((req, res) => {
  if (req.url === '/' || req.url.startsWith('/?')) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'set-cookie': `sid=${SECRET}; HttpOnly` }).end(html);
  } else if (req.url === '/api/slow') {
    setTimeout(() => res.writeHead(200).end(), 3000);
  } else if (req.url === '/large') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end('<p>большая</p>' + '<i>x</i>'.repeat(200_000));
  } else if (req.url === '/extra.css') {
    res.writeHead(200, { 'content-type': 'text/css' }).end('a{}');
  } else if (req.url === '/ok') {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end('успешный');
  } else if (req.url.startsWith('/api')) {
    res.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ message: 'сломалось', token: SECRET }));
  } else res.writeHead(404).end();
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}/`;

const profile = mkdtempSync(join(tmpdir(), 'bug-report-'));
const ext = resolve('dist-e2e');
const extensions = `${ext},${resolve('test/fixtures/foreign-extension')}`;
const context = await chromium.launchPersistentContext(profile, {
  // CHROMIUM_PATH: свой Chromium вместо скачанного Playwright.
  ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : { channel: 'chromium' }),
  headless: true,
  // Русский сценарий проверяет всё; test/e2e-en.mjs проверяет английский.
  env: { ...process.env, LANGUAGE: 'ru' },
  args: ['--lang=ru', '--headless=new', `--disable-extensions-except=${extensions}`, `--load-extension=${extensions}`],
});
let failed = false;
try {
  const sw = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  const id = new URL(sw.url()).host;
  const outside = [];
  context.on('request', (r) => {
    if (!r.url().startsWith(url) && /^https?:/.test(r.url())) outside.push(r.url());
  });
  // Ждём регистрации content scripts после установки.
  for (let i = 0; i < 50 && (await sw.evaluate(async () => (await chrome.scripting.getRegisteredContentScripts()).length)) < 2; i++) {
    await new Promise((r) => setTimeout(r, 100));
  }

  await sw.evaluate(() => chrome.storage.local.set({ consent: 'test', consentVersion: 3 }));
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${id}/popup.html`);
  const page = await context.newPage();
  await page.goto(url);
  await page.waitForTimeout(1200);
  const tabId = await sw.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u).id, url);

  const send = async (message) => {
    await page.bringToFront();
    const answer = await popup.evaluate((m) => chrome.runtime.sendMessage(m), { ...message, tabId });
    assert.ok(!answer.error, answer.error);
    return answer.result;
  };
  const { install } = await sw.evaluate(() => chrome.storage.local.get('install'));
  assert.ok(Date.now() - Date.parse(install.installedAt) < 60_000 && install.firstVersion, 'нет даты установки');

  // 0. До подтверждения ничего не собирается
  await sw.evaluate(() => chrome.storage.local.set({ consentVersion: 2 }));
  const early = await popup.evaluate((id) => chrome.runtime.sendMessage({ type: 'run', tabId: id, description: '' }), tabId);
  assert.ok(early.error, 'отчёт собран без подтверждения');
  assert.equal((await sw.evaluate(() => chrome.downloads.search({}))).length, 0);
  await popup.reload();
  assert.ok(await popup.locator('#notice').isVisible() && !(await popup.locator('#app').isVisible()));
  await popup.locator('#accept').click();
  assert.ok(await popup.locator('#app').isVisible());
  assert.ok(await popup.locator('[data-key=fullHar]').isChecked());
  assert.match(await popup.locator('#main').textContent(), /Начать запись|Start recording/);
  console.log('ok  уведомление до первого отчёта, полный HAR включён сразу');

  let seen = 0;
  const report = async (settings) => {
    await sw.evaluate((s) => chrome.storage.local.set({ settings: { fullHar: false, ...s } }), settings);
    const result = await send({ type: 'run', description: 'Описание из теста' });
    return result === 'recording' ? result : lastZip();
  };
  const lastZip = async () => {
    for (let i = 0; i < 100; i++) {
      const items = await sw.evaluate(() => chrome.downloads.search({ state: 'complete', orderBy: ['-startTime'] }));
      if (items.length > seen) {
        seen = items.length;
        const files = unzipSync(readFileSync(items[0].filename));
        return Object.fromEntries(Object.entries(files).map(([n, b]) => [n, n.endsWith('.png') ? b : strFromU8(b)]));
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('Архив не скачался');
  };
  const noSecrets = (files) => {
    for (const [name, body] of Object.entries(files)) {
      if (typeof body === 'string') assert.ok(!body.includes(SECRET), `секрет найден в ${name}: ${body.slice(Math.max(0, body.indexOf(SECRET) - 80), body.indexOf(SECRET) + 20)}`);
    }
  };

  // 1. Обычный отчёт со всеми частями
  const all = await report({ html: true, styles: true, storage: true });
  assert.deepEqual(Object.keys(all).filter((n) => !n.startsWith('screenshot-error-')).sort(), ['console.json', 'environment.json', 'network.har', 'page.html',
    'report.html', 'screenshot.png', 'steps.json', 'storage.json', 'styles.css', 'styles.json']);
  noSecrets(all);
  assert.ok(!all['storage.json'].includes(STORED));
  assert.deepEqual([...all['screenshot.png'].slice(1, 4)], [80, 78, 71]);
  // Плашка лежит на пароле, а пустое поле не тронуто
  const boxes = await page.evaluate(() => ['[type=password]', '#foreign'].map((s) => { const r = document.querySelector(s).getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; }));
  const pixels = (file) => popup.evaluate(async ([data, points]) => {
    const img = new Image();
    img.src = 'data:image/png;base64,' + data;
    await img.decode();
    const c = Object.assign(document.createElement('canvas'), { width: img.naturalWidth, height: img.naturalHeight });
    const g = c.getContext('2d');
    g.drawImage(img, 0, 0);
    return points.map(([x, y]) => [...g.getImageData(x, y, 1, 1).data.slice(0, 3)].join());
  }, [Buffer.from(file).toString('base64'), boxes]);
  assert.deepEqual(await pixels(all['screenshot.png']), ['124,135,148', '255,255,255'], 'поля на снимке');
  assert.equal(await page.locator('zipbug-cover').count(), 0, 'плашки остались на странице');
  // Под полупрозрачным фоном модального окна поле видно, значит, его тоже нужно закрыть
  await page.evaluate(() => { const d = document.createElement('dialog'); d.id = 'modal'; d.textContent = 'Окно'; document.body.append(d); d.showModal(); });
  const [behind] = await pixels((await report({}))['screenshot.png']);
  assert.ok(behind.split(',').every((v, i) => Math.abs(v - [124, 135, 148][i]) < 3), 'поле под фоном окна: ' + behind);
  await page.evaluate(() => document.getElementById('modal').remove());
  const kinds = JSON.parse(all['console.json']).map((e) => e.kind);
  for (const kind of ['error', 'rejection', 'exception', 'resource']) assert.ok(kinds.includes(kind), `нет ${kind}: ${kinds}`);
  assert.match(all['console.json'], /Сбой оплаты/);
  const api = JSON.parse(all['network.har']).log.entries.find((e) => e.request.url.includes('/api?'));
  assert.equal(api.response.status, 500);
  assert.equal(api.request.method, 'POST');
  assert.match(all['page.html'], /внутри shadow/);
  assert.equal(JSON.parse(all['styles.json']).find((e) => e.selector === '#box').styles.color, 'rgb(1, 2, 3)');
  assert.ok(JSON.parse(all['storage.json']).cookies.some((c) => c.name === 'sid'), 'нет HttpOnly cookie');
  assert.match(all['report.html'], /Описание из теста/);
  console.log('ok  обычный отчёт, секреты скрыты');

  assert.match(api.response.content.text, /сломалось/, 'нет ответа упавшего запроса');
  assert.match(api.request.postData.text, /password/, 'нет Payload упавшего запроса');

  // 1б. Действия, Payload и ответы записываются в фоне
  await page.evaluate(() => {
    document.body.insertAdjacentHTML('beforeend', `<section id="shop"><label>Промокод <input id="promo"></label>
      <label><input type="checkbox" id="agree"> Согласен</label><label>Город <select id="city"><option>Алматы<option>Ташкент</select></label>
      <button id="pay"><span>Оплатить</span></button><p id="plain">Личный текст</p>
      <form id="search" aria-label="Поиск" onsubmit="return false"><input id="q" aria-label="Запрос"></form><button id="fake">Скрипт</button></section>
      <div id="app"><div id="back" style="padding:30px"><div><h2>Вход</h2><div><label>Почта</label><input id="input-42" placeholder="you@site.com"></div>
      <div id="enter" style="cursor:pointer"><span>Войти</span></div><span id="eye" style="cursor:pointer"><svg width="20" height="20"><use href="#icon-eye"/></svg></span>
      <table><tr><td id="cell">Личный текст</td></tr></table></div></div></div>`);
    document.getElementById('pay').onclick = async () => {
      const post = (name, body, init) => savedFetch('/api/' + name, { method: 'POST', body, ...init }).then((r) => r.text(), (e) => e.name);
      await post('order', '{"email":"amina@gmail.com","item":7}');
      await savedFetch('/ok', { method: 'POST', body: 'успешный' });
      window.results = [await post('slow', 'долго', { signal: AbortSignal.timeout(200) }), await post('slow', 'x', { signal: AbortSignal.abort() })];
      history.pushState({}, '', '/spa/page'); document.title = 'Оплата';
      window.done = true;
    };
  });
  await page.locator('#promo').pressSequentially('ВВЕДЕНО');
  await page.locator('#agree').check();
  await page.locator('#city').focus();
  await page.keyboard.press('ArrowDown');
  await page.locator('#plain').click();
  await page.evaluate(() => document.getElementById('fake').click());
  await page.locator('#q').fill('НАЙДЕНО');
  await page.locator('#q').press('Enter');
  await page.locator('#input-42').fill('ВВЕДЕНО');
  await page.locator('#enter span').click();
  await page.locator('#eye').click();
  await page.locator('#cell').click();
  await page.locator('#back').click({ position: { x: 5, y: 5 } });
  await page.locator('#pay').click();
  await page.waitForFunction(() => window.done);
  assert.deepEqual(await page.evaluate(() => window.results), ['TimeoutError', 'AbortError']);
  await page.waitForTimeout(600);
  const quiet = await report({});
  assert.ok(quiet['screenshot-error-1.jpg'], 'снимок ошибки в фоне');
  const all5 = JSON.parse(quiet['steps.json']);
  assert.deepEqual(all5.splice(7, 5).map((s) => [s.kind, s.target, s.name, s.place]), [
    ['input', 'field', 'Почта', 'Вход'], ['click', 'element', 'Войти', 'Вход'], ['click', 'icon', 'icon-eye', 'Вход'],
    ['click', 'row', '', 'Вход'], ['click', 'empty', '', 'Вход']]);
  assert.deepEqual([all5[4].target, all5[5].area, all5[5].place, all5[7].target], ['text', 'form', 'Поиск', 'button']);
  const steps = all5.map((s) => [s.kind, s.name]);
  const stepsPage = await context.newPage();
  await stepsPage.setContent(quiet['report.html']);
  await stepsPage.locator('[data-view=steps]').click();
  const lines = (await stepsPage.locator('.row .text').allInnerTexts());
  for (const line of ['элемент «Войти» · раздел «Вход»', 'пустое место · раздел «Вход»', 'форма «Поиск»', 'поле «Запрос» · форма «Поиск»', 'текст · #plain']) assert.ok(lines.includes(line), `${line} | ${lines}`);
  await stepsPage.close();
  await page.bringToFront();
  if (process.env.SHOT) writeFileSync(process.env.SHOT.replace('.png', '-steps.html'), quiet['report.html']);
  assert.deepEqual(steps, [['navigate', 'Тест'], ['input', 'Промокод'], ['choose', 'Согласен'], ['choose', 'Город'], ['click', ''],
    ['input', 'Запрос'], ['submit', 'Поиск'], ['click', 'Оплатить'], ['navigate', 'Оплата']]);
  for (const [name, body] of Object.entries(quiet)) {
    if (typeof body === 'string') assert.doesNotMatch(body, /ВВЕДЕНО|НАЙДЕНО|Личный текст|успешный/, name);
  }
  const quietHar = JSON.parse(quiet['network.har']).log.entries;
  const order = quietHar.filter((e) => e.request.url.endsWith('/api/order'));
  assert.equal(order.length, 1);
  assert.equal(order[0].request.postData.text, '{"email":"am***@gmail.com","item":7}');
  assert.match(order[0].response.content.text, /сломалось/);
  const slow = quietHar.find((e) => e.request.url.endsWith('/api/slow'));
  assert.match(slow.response._error, /Timeout/);
  assert.equal(slow.request.postData.text, 'долго');
  await page.goto(url);
  await page.waitForTimeout(800);
  console.log('ok  действия и упавшие запросы в фоне');

  // 1а. Клавиши назначены, и команда скачивает отчёт без окна
  const command = (await sw.evaluate(() => chrome.commands.getAll())).find((c) => c.name === 'quick-report');
  assert.equal(command.shortcut, 'Alt+B', 'Chrome не назначил клавиши');
  assert.match(await popup.locator('#shortcut').textContent(), /Alt\+B/);
  await page.bringToFront();
  await sw.evaluate(async (id) => chrome.commands.onCommand.dispatch('quick-report', await chrome.tabs.get(id)), tabId);
  assert.ok((await lastZip())['report.html']);
  console.log('ok  клавиши и быстрый отчёт');

  // 2. Без маскирования данные остаются
  const raw = await report({ storage: true, mask: false });
  assert.ok(raw['storage.json'].includes(SECRET) && raw['storage.json'].includes(STORED));
  assert.ok(!(await pixels(raw['screenshot.png'])).includes('124,135,148'), 'без маскирования поля открыты');
  console.log('ok  маскирование отключается');

  // 3. Всё выключено: только report.html
  const off = { steps: false, screenshot: false, environment: false, console: false, network: false };
  assert.deepEqual(Object.keys(await report(off)), ['report.html']);
  console.log('ok  галочки убирают файлы');

  // 4. Полный HAR
  assert.equal(await report({ fullHar: true }), 'recording');
  assert.equal((await send({ type: 'state' })).recording, 'here');
  await page.waitForTimeout(1500);
  await send({ type: 'run', description: '' });
  const full = await lastZip();
  noSecrets(full);
  const fullApi = JSON.parse(full['network.har']).log.entries.find((e) => e.request.url.includes('/api?'));
  assert.equal(fullApi.response.status, 500);
  assert.match(fullApi.response.content.text, /сломалось/);
  assert.ok(fullApi.request.postData.text.includes('password'));
  assert.match(full['console.json'], /брошено/);
  assert.equal(JSON.parse(full['console.json']).filter((e) => /Сбой/.test(e.message)).length, 1, 'сообщения прошлой загрузки');
  assert.ok(!full['console.json'].includes('recorder.js'));
  assert.equal((await send({ type: 'state' })).recording, 'none');
  console.log('ok  полный HAR с телами ответов');

  // 4а. Только API: стиль и сама страница не попадают ни в HAR, ни в отчёт
  const addStyle = () => page.evaluate(() => new Promise((done) => {
    const link = Object.assign(document.createElement('link'), { rel: 'stylesheet', href: '/extra.css', onload: done });
    document.head.append(link);
  }));
  const record = async (settings) => {
    await report({ fullHar: true, ...settings });
    await page.waitForTimeout(1500);
    await addStyle();
    await page.evaluate(() => fetch('/ok').then((r) => r.text()));
    await page.evaluate(() => new Promise((done) => document.body.append(Object.assign(document.createElement('iframe'), { src: '/large', onload: done }))));
    await page.waitForTimeout(300);
    await send({ type: 'run', description: '' });
    const files = await lastZip();
    return { files, entries: JSON.parse(files['network.har']).log.entries };
  };
  const has = (entries, end) => entries.some((e) => e.request.url.endsWith(end));
  const apiReport = await record({ apiOnly: true });
  assert.ok(!has(apiReport.entries, '/extra.css') && !apiReport.entries.some((e) => e.request.url === url), 'лишние запросы');
  assert.match(apiReport.entries.find((e) => e.request.url.endsWith('/ok')).response.content.text, /успешный/);
  assert.ok(apiReport.entries.some((e) => e.request.url.includes('/api?')));
  const everything = await record({});
  assert.ok(has(everything.entries, '/extra.css') && has(everything.entries, '/ok'));

  const css = (entries) => entries.find((e) => e.request.url.endsWith('/extra.css')).response.content;
  assert.equal(css(everything.entries).text, undefined, 'содержимое стиля');
  assert.equal(css(everything.entries).size, 3, 'размер стиля');
  assert.ok(everything.entries.find((e) => e.request.url === url).response.content.text.includes('<'), 'HTML страницы');
  assert.match(everything.entries.find((e) => e.request.url.endsWith('/large')).response.content.text, /^<p>большая/, 'страница больше 1 МБ');
  assert.match(everything.files['report.html'], /"screenshot":"data:image\/webp/);
  assert.equal(css((await record({ assets: true })).entries).text, 'a{}');

  const look = await context.newPage();
  const openReport = async (files, name) => {
    writeFileSync(join(profile, name), files['report.html']);
    await look.goto(pathToFileURL(join(profile, name)).href);
    await look.locator('[data-view=requests]').click();
  };
  await openReport(everything.files, 'all.html');
  const style = look.locator('.row', { hasText: '/extra.css' });
  assert.equal(await style.count(), 0, 'стиль сразу скрыт');
  if (process.env.SHOT) await look.screenshot({ path: process.env.SHOT.replace('.png', '-api.png') });
  const before = await look.locator('.row').count();
  await look.locator('.only input').uncheck();
  assert.equal(await style.count(), 1, 'стиль можно показать');
  const total = await look.locator('.row').count();
  assert.ok(total > before);
  assert.match(await look.locator('[data-view=requests]').innerText(), new RegExp('\\(' + total + '\\)'));
  // Поиск: по пути, домену и методу, вместе с «Только запросы к API»
  const find = (text) => look.locator('.search').fill(text);
  await find('/API/form');
  assert.equal(await look.locator('.row').count(), 1);
  assert.match(await look.locator('.detail').innerText(), /\/api\/form/);
  assert.match(await look.locator('[data-view=requests]').innerText(), /\(1\)/);
  await find(new URL(url).host);
  assert.equal(await look.locator('.row').count(), total, 'свой домен');
  await find('post form');
  assert.equal(await look.locator('.row').count(), 1);
  await find('other.test');
  assert.equal(await look.locator('.row').count(), 0);
  assert.match(await look.locator('.list').innerText(), /Ничего не найдено/);
  await find('extra.css');
  assert.equal(await style.count(), 1);
  await look.locator('.only input').check();
  assert.match(await look.locator('.list').innerText(), /скрытые запросы \(1\)/);
  await find('');
  assert.equal(await look.locator('.row').count(), before);
  if (process.env.SHOT) { await find('/api'); await look.screenshot({ path: process.env.SHOT.replace('.png', '-search.png') }); }
  await openReport(apiReport.files, 'api.html');
  assert.ok(!(await look.locator('.only').isVisible()), 'скрывать нечего');
  await look.close();
  await page.bringToFront();
  console.log('ok  только запросы к API');

  // 5. Панель на странице: переживает переход, перетаскивается, останавливает запись и не попадает в отчёт
  await report({ fullHar: true, html: true });
  const panel = page.locator('zipbug-panel');
  await panel.waitFor({ state: 'visible' });
  await page.goto(url + '?second');
  await panel.waitFor({ state: 'visible' });
  await page.waitForTimeout(1300);
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT.replace('.png', '-panel.png') });
  let box = await panel.boundingBox();
  assert.equal(await sw.evaluate((t) => chrome.action.getPopup({ tabId: t }), tabId), '');
  await page.mouse.move(box.x + 6, box.y + 6);
  await page.mouse.down();
  await page.mouse.move(106, 106, { steps: 4 });
  await page.mouse.up();
  await page.reload();
  await panel.waitFor({ state: 'visible' });
  await page.waitForTimeout(1300);
  box = await panel.boundingBox();
  assert.ok(Math.abs(box.x - 100) < 3 && Math.abs(box.y - 100) < 3, JSON.stringify(box));
  await page.evaluate(() => document.querySelector('zipbug-panel').click());
  assert.equal((await send({ type: 'state' })).recording, 'here', 'страница не должна управлять записью');
  await page.mouse.click(box.x + box.width - 80, box.y + box.height / 2);
  const viaPanel = await lastZip();
  assert.ok(viaPanel['screenshot.png'] && viaPanel['network.har']);
  assert.ok(!viaPanel['page.html'].includes('zipbug-panel'), 'панель попала в HTML');
  await panel.waitFor({ state: 'detached' });
  assert.match(await sw.evaluate((t) => chrome.action.getPopup({ tabId: t }), tabId), /popup\.html$/);

  await report({ fullHar: true });
  await panel.waitFor({ state: 'visible' });
  await page.waitForTimeout(300);
  box = await panel.boundingBox();
  await page.mouse.click(box.x + box.width - 20, box.y + box.height / 2);
  await panel.waitFor({ state: 'detached' });
  assert.equal((await send({ type: 'state' })).recording, 'none');
  console.log('ok  панель записи');

  // 5а. Чужое расширение вставило iframe, и Chrome отключил отладку: запись продолжается
  const act = (name) => page.evaluate(async (n) => {
    console.error('событие ' + n);
    await savedFetch('/api/' + n, { method: 'POST', body: '{"n":1}' });
  }, name);
  const entry = (files, name) => {
    const found = JSON.parse(files['network.har']).log.entries.filter((e) => e.request.url.endsWith('/api/' + name));
    assert.equal(found.length, 1, `запрос ${name}: ${found.length}`);
    assert.equal(found[0].response.status, 500);
    assert.equal(JSON.parse(files['console.json']).filter((e) => e.message === 'событие ' + name).length, 1, 'консоль ' + name);
    return found[0];
  };
  await report({ fullHar: true });
  await panel.waitFor({ state: 'visible' });
  await page.waitForTimeout(1500);
  await act('before');
  await page.waitForTimeout(300);
  await page.locator('#foreign').focus();
  await page.waitForTimeout(1500);
  assert.equal((await send({ type: 'state' })).recording, 'here', 'запись прервалась');
  assert.ok(await panel.isVisible(), 'панель исчезла');
  await act('gap');
  // Страница должна видеть запросы так же, как без расширения
  const seenByPage = await page.evaluate(async () => {
    const xhr = (name, type, body) => new Promise((done) => {
      const x = new XMLHttpRequest();
      x.open('POST', '/api/' + name);
      x.responseType = type;
      x.onload = () => done([x.status, type === 'json' ? x.response.message : x.responseText]);
      x.send(body);
    });
    const form = new FormData();
    form.append('comment', 'из формы'); form.append('password', 'S3CRET' + 'VALUE');
    form.append('file', new File(['12345'], 'a.txt'));
    const text = await xhr('xhr-text', 'text', '{"n":2}');
    const json = await xhr('xhr-json', 'json', form);
    const request = await fetch(new Request('/api/request', { method: 'POST', body: 'из Request' }));
    const requestText = await request.text();
    let unhandled = 0;
    const count = (e) => { if (e.reason instanceof TypeError) unhandled++; };
    addEventListener('unhandledrejection', count);
    fetch('/api/refused', { headers: { 'bad name': 'x' } }); // TypeError без обращения к сети
    const stop = new AbortController();
    const aborted = fetch('/api/aborted', { signal: stop.signal }).catch((e) => e.name);
    stop.abort();
    const abortName = await aborted;
    await new Promise((r) => setTimeout(r, 3000));
    removeEventListener('unhandledrejection', count);
    return { text, json, requestText, unhandled, abortName, name: fetch.name, native: /native code/.test(String(fetch)) };
  });
  assert.equal(seenByPage.text[0], 500);
  assert.match(seenByPage.text[1], /сломалось/);
  assert.deepEqual(seenByPage.json, [500, 'сломалось']);
  assert.match(seenByPage.requestText, /сломалось/);
  assert.equal(seenByPage.unhandled, 1, 'unhandledrejection');
  assert.deepEqual([seenByPage.abortName, seenByPage.name, seenByPage.native], ['AbortError', 'fetch', true]);
  await page.locator('#foreign').blur();
  await page.waitForTimeout(1500);
  await act('after');
  await page.waitForTimeout(300);
  await send({ type: 'run', description: '' });
  const resumed = await lastZip();
  noSecrets(resumed);
  assert.match(entry(resumed, 'before').response.content.text, /сломалось/);
  assert.match(entry(resumed, 'gap').response.content.text, /сломалось/);
  assert.equal(entry(resumed, 'gap').request.postData.text, '{"n":1}');
  const caught = (name) => {
    const found = JSON.parse(resumed['network.har']).log.entries.filter((e) => e.request.url.endsWith('/api/' + name));
    assert.equal(found.length, 1, `запрос ${name}: ${found.length}`);
    assert.match(found[0].response.content.text, /сломалось/, name);
    return found[0].request.postData.text;
  };
  assert.equal(caught('xhr-text'), '{"n":2}');
  const sentForm = caught('xhr-json');
  assert.match(sentForm, /из формы/);
  assert.match(sentForm, /a\.txt, 5 bytes/);
  assert.equal(caught('request'), 'из Request');
  assert.match(entry(resumed, 'after').response.content.text, /сломалось/);
  assert.match(resumed['report.html'], /другое расширение/);
  assert.deepEqual(JSON.parse(resumed['steps.json']).map((s) => s.kind), ['navigate'], 'действия полной записи');

  // Окно чужого расширения открыто и в начале записи, и в конце
  await page.locator('#foreign').focus();
  await page.waitForTimeout(500);
  await report({ fullHar: true });
  await panel.waitFor({ state: 'visible' });
  await page.waitForTimeout(1500);
  await act('restarted');
  await page.waitForTimeout(300);
  await page.locator('#foreign').focus();
  await page.waitForTimeout(1500);
  await act('last');
  await page.waitForTimeout(300);
  await send({ type: 'run', description: '' });
  const unfinished = await lastZip();
  assert.match(entry(unfinished, 'restarted').response.content.text, /сломалось/);
  assert.match(entry(unfinished, 'last').response.content.text, /сломалось/);
  assert.equal(entry(unfinished, 'last').request.postData.text, '{"n":1}');
  assert.ok(unfinished['screenshot.png']);
  assert.equal((await send({ type: 'state' })).recording, 'none');
  await page.reload();
  console.log('ok  запись продолжается, когда мешает другое расширение');

  // 5б. report.html открывается с диска, без сети и ошибок
  const saved = join(profile, 'report.html');
  writeFileSync(saved, resumed['report.html']);
  if (process.env.SHOT) writeFileSync(process.env.SHOT.replace('.png', '-report.html'), resumed['report.html']);
  const viewer = await context.newPage();
  const problems = [];
  viewer.on('pageerror', (error) => problems.push(String(error)));
  viewer.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()); });
  await viewer.goto(pathToFileURL(saved).href);
  const filter = (id) => viewer.locator(`[data-view=${id}]`).click();
  assert.equal(await viewer.locator('.row', { hasText: 'Failed to load resource' }).count(), 0);
  assert.ok(await viewer.locator('.row', { hasText: /POST \/api → 500$/ }).count(), 'адрес без параметров и со статусом');
  await filter('requests');
  for (const name of ['before', 'gap', 'after']) {
    await viewer.locator('.row', { hasText: '/api/' + name }).click();
    const dark = await viewer.locator('.detail .shot img').evaluate(async (img) => {
      await img.decode();
      const c = Object.assign(document.createElement('canvas'), { width: img.naturalWidth, height: img.naturalHeight });
      const g = c.getContext('2d');
      g.drawImage(img, 0, 0);
      // Внизу посередине стоит панель записи: на снимке её быть не должно
      const { data } = g.getImageData(c.width / 2 - 100, c.height - 60, 200, 40);
      return data.filter((v, i) => i % 4 === 0 && v < 100).length;
    });
    assert.equal(dark, 0, 'панель на снимке ошибки ' + name);
  }
  await viewer.locator('.row', { hasText: '/api/gap' }).click();
  const shown = await viewer.locator('.detail').innerText();
  assert.match(shown, /Отправлено \(Payload\)\s+\{\s+"n": 1/);
  assert.match(shown, /Ответ сервера[\s\S]+сломалось/);
  assert.ok(!shown.includes(SECRET));
  await filter('console');
  assert.ok(await viewer.locator('.row', { hasText: 'событие gap' }).isVisible());
  await viewer.locator('.row').first().focus();
  await viewer.keyboard.press('ArrowDown');
  assert.equal(await viewer.locator('.row').nth(1).getAttribute('aria-current'), 'true');
  await filter('screenshot');
  assert.ok(await viewer.locator('.detail .shot').count() >= 2, 'снимки ошибок в списке скриншотов');
  assert.ok(await viewer.locator('.detail > img').evaluate((img) => img.decode().then(() => img.naturalWidth > 0)), 'нет скриншота');
  assert.ok(await viewer.locator('.logo').evaluate((img) => img.naturalWidth > 0), 'нет логотипа');
  await filter('steps');
  assert.match(await viewer.locator('.row').first().innerText(), /Переход[\s\S]*«Тест»/);
  await filter('about');
  assert.match(await viewer.locator('.detail').innerText(), /другое расширение/);
  assert.deepEqual(problems, []);
  if (process.env.SHOT) { await filter('important'); await viewer.screenshot({ path: process.env.SHOT.replace('.png', '-report.png') }); }
  await viewer.close();
  console.log('ok  report.html открывается с диска');

  // 6. Отмена записи и неподдерживаемая страница
  await report({ fullHar: true });
  await send({ type: 'cancel' });
  assert.equal((await send({ type: 'state' })).recording, 'none');
  const ownTab = await sw.evaluate(async (p) => (await chrome.tabs.query({})).find((t) => t.url !== p).id, url);
  const denied = await popup.evaluate((t) => chrome.runtime.sendMessage({ type: 'run', tabId: t, description: '' }), ownTab);
  assert.match(denied.error, /не разрешает/);
  console.log('ok  отмена и неподдерживаемые страницы');

  // 7. Большая страница и поток ошибок
  await page.goto(url + '?big');
  const flood = await page.evaluate(() => {
    document.body.insertAdjacentHTML('beforeend', '<div class="row"><b>a</b><i>b</i></div>'.repeat(3000));
    const started = performance.now();
    for (let i = 0; i < 20000; i++) console.error('поток', i, { a: [1, 2, 3] });
    return performance.now() - started;
  });
  const started = Date.now();
  await report({ html: true, styles: true });
  const took = Date.now() - started;
  assert.ok(took < 10_000, `отчёт собирался ${took} мс`);
  console.log(`ok  9000 элементов: ${took} мс, 20000 ошибок подряд: ${Math.round(flood)} мс`);

  assert.deepEqual(outside, []);
  console.log('ok  посторонних сетевых запросов нет');

  if (process.env.SHOT) {
    await sw.evaluate(() => chrome.storage.local.set({ settings: {} }));
    await popup.setViewportSize({ width: 320, height: 600 });
    await popup.reload();
    await popup.waitForTimeout(500);
    await popup.screenshot({ path: process.env.SHOT, fullPage: true });
  }
} catch (e) {
  failed = true;
  console.error(e);
} finally {
  await context.close();
  server.close();
  try { rmSync(profile, { recursive: true, force: true, maxRetries: 5 }); } catch { /* временная папка */ }
}
process.exit(failed ? 1 : 0);
