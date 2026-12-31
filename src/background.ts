import { strToU8, zipSync } from 'fflate';
import { collectPage } from './collector';
import { canUse, firstInstall, type Install } from './core/access';
import { addPageRequests, fillConsoleGaps, fillNetworkGaps, parsePageRequest } from './core/gaps';
import { isFailed, mergeResources } from './core/har';
import { maskHost } from './core/hosts';
import { dictionary, t } from './core/i18n';
import {
  addConsole, addFailedRequest, addNetwork, addStep, clip, emptyJournal, fitJournals, journalSize, LIMITS, parseConsoleEvent, parseStep,
} from './core/journal';
import { buildReport, reportName } from './core/report';
import { addShot, fitShots, SHOT_LIMITS } from './core/shots';
import {
  CONSENT_VERSION, DEFAULT_SETTINGS, type Header, type Journal, type PageData, type PopupState, type Settings, type Shot,
} from './core/types';
import { DebugRecording } from './debug-recording';

type Tab = chrome.tabs.Tab;

// ---------- Журналы вкладок ----------

// Только в памяти браузера (storage.session): на диск журналы не пишутся.
const KEY = 'journal:';
const SAVE_EVERY_MS = 2000;
const journals = new Map<number, Journal>();
const sizes = new Map<number, number>();
const changed = new Set<number>();
let saveTimer: ReturnType<typeof setTimeout> | undefined;

const SHOTS_KEY = 'shots:';
/** Снимки ошибок на включённых сайтах, тоже только в памяти. */
const tabShots = new Map<number, { host: string; shots: Shot[] }>();

const journalsReady = chrome.storage.session.get(null).then((saved) => {
  for (const [key, journal] of Object.entries(saved)) {
    if (key.startsWith(SHOTS_KEY)) tabShots.set(Number(key.slice(SHOTS_KEY.length)), journal as { host: string; shots: Shot[] });
    if (!key.startsWith(KEY)) continue;
    const id = Number(key.slice(KEY.length));
    journals.set(id, journal as Journal);
    sizes.set(id, journalSize(journal as Journal));
  }
});

/** Сохраняет только изменившиеся вкладки и не чаще раза в две секунды. */
function saveJournal(tabId: number) {
  changed.add(tabId);
  saveTimer ??= setTimeout(() => {
    saveTimer = undefined;
    for (const id of changed) {
      const journal = journals.get(id);
      if (journal) sizes.set(id, journalSize(journal));
    }
    for (const id of fitJournals(journals, sizes)) changed.add(id);
    const update: Record<string, Journal> = {};
    for (const id of changed) {
      const journal = journals.get(id);
      if (journal) update[KEY + id] = journal;
    }
    changed.clear();
    chrome.storage.session.set(update).catch((e) => console.warn('Journal was not saved', e));
  }, SAVE_EVERY_MS);
}

function deleteJournal(tabId: number) {
  journals.delete(tabId);
  sizes.delete(tabId);
  changed.delete(tabId);
  tabShots.delete(tabId);
  void chrome.storage.session.remove([KEY + tabId, SHOTS_KEY + tabId]);
}

function hostOf(url: string | undefined): string {
  try { return new URL(url ?? '').hostname; } catch { return ''; }
}

/** Журнал живёт в пределах одного сайта: чужие данные не должны попасть в отчёт. */
function journalFor(tabId: number, host: string): Journal {
  let journal = journals.get(tabId);
  if (!journal || journal.host !== host) journals.set(tabId, (journal = emptyJournal(host)));
  return journal;
}

// ---------- Снимок в момент ошибки ----------

const shotTimers = new Set<number>();
const lastShots = new Map<number, number>();

/** Ошибки, случившиеся почти одновременно, получают один снимок. */
function shootSoon(tabId: number) {
  if (shotTimers.has(tabId)) return;
  shotTimers.add(tabId);
  const wait = Math.max(SHOT_LIMITS.delay, (lastShots.get(tabId) ?? 0) + SHOT_LIMITS.every - Date.now());
  setTimeout(() => {
    lastShots.set(tabId, Date.now());
    // Невидимая вкладка может не ответить: не ждём её вечно.
    void Promise.race([shoot(tabId), new Promise((r) => setTimeout(r, 3000))])
      .catch(() => { /* Chrome не разрешил снимок этой вкладки */ })
      .finally(() => shotTimers.delete(tabId));
  }, wait);
}

async function withoutPanel<T>(tabId: number, take: () => Promise<T>): Promise<T> {
  const tell = (type: string) => chrome.tabs.sendMessage(tabId, { type }, { frameId: 0 }).catch(() => { /* панели на странице нет */ });
  await tell('panel-fade');
  try { return await take(); } finally { void tell('panel-unfade'); }
}

/** Закрывает или открывает поля во всех доступных фреймах. true, если главный фрейм подтвердил. */
async function coverFields(tabId: number, on: boolean, current: DebugRecording | null): Promise<boolean> {
  const target = { tabId, allFrames: true };
  try {
    if (on) await chrome.scripting.executeScript({ target, files: ['cover.js'], injectImmediately: true });
    const results = await chrome.scripting.executeScript({
      target, injectImmediately: true, args: [on],
      func: (show: boolean) => {
        const { __zipbugCover: cover } = globalThis as { __zipbugCover?: { on(): Promise<boolean>; off(): boolean } };
        return show ? cover?.on() : cover?.off();
      },
    });
    return results.find((r) => r.frameId === 0)?.result === true;
  } catch (e) {
    if (!current || current.stopped || current.limited) throw e;
    return current.cover(on);
  }
}

/** Снимок с закрытыми полями. Если закрыть их не удалось, снимка не будет: лучше без него, чем с паролем. */
let shotQueue: Promise<unknown> = Promise.resolve();
function takeCovered<T>(tabId: number, mask: boolean, current: DebugRecording | null, take: () => Promise<T>): Promise<T> {
  if (!mask) return take();
  // По одному: иначе снимок ошибки уберёт плашки, пока делается снимок отчёта.
  const wait = Promise.race([shotQueue, new Promise((r) => setTimeout(r, 3000))]);
  const shot = wait.then(() => coverAndTake(tabId, current, take));
  shotQueue = shot.catch(() => {});
  return shot;
}

async function coverAndTake<T>(tabId: number, current: DebugRecording | null, take: () => Promise<T>): Promise<T> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const covered = await coverFields(tabId, true, current);
    let shot: T | undefined;
    let safe = false;
    try { if (covered) shot = await take(); } finally { safe = await coverFields(tabId, false, current).catch(() => false); }
    if (covered && safe) return shot!;
  }
  throw new Error(t('errCover'));
}

/** Chrome разрешает два снимка в секунду, а снимок ошибки мог быть только что: ждём и повторяем. */
async function captureTab(tab: Tab, options: chrome.extensionTypes.ImageDetails): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    try {
      const url = await chrome.tabs.captureVisibleTab(tab.windowId, options);
      // Снимается та вкладка, что открыта сейчас: за время ожидания её могли сменить.
      const after = await chrome.tabs.get(tab.id!);
      if (!after.active || after.windowId !== tab.windowId) throw new Error(t('errTabChanged'));
      return url.split(',')[1];
    } catch (e) {
      if (attempt === 3 || !String(e).includes('MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND')) throw e;
      await new Promise((done) => setTimeout(done, 550));
    }
  }
}

async function shoot(tabId: number) {
  await Promise.all([journalsReady, consentReady]);
  const { screenshot, mask } = await getSettings();
  if (!consented || !screenshot) return;
  const tab = await chrome.tabs.get(tabId);
  const host = hostOf(tab.url);
  const current = recording?.tabId === tabId ? recording : null;
  if (!tab.active || current?.stopped || (!current && !(await isEnabled(tab.url)))) return;
  const time = Date.now();
  if (current && !current.limited) {
    const data = await withoutPanel(tabId, () => takeCovered(tabId, mask, current, () => current.screenshot({ format: 'jpeg', quality: 60 })));
    if (recording === current) addShot(current.shots, time, data, SHOT_LIMITS.recorded);
    return;
  }
  const capture = () => takeCovered(tabId, mask, current, () => captureTab(tab, { format: 'jpeg', quality: 50 }));
  const data = await (current ? withoutPanel(tabId, capture) : capture());
  // Chrome снимает ту вкладку, что открыта сейчас. Если её сменили, на снимке чужая страница.
  const after = await chrome.tabs.get(tabId);
  if (!after.active || after.windowId !== tab.windowId || hostOf(after.url) !== host) return;
  if (current) {
    if (recording === current) addShot(current.shots, time, data, SHOT_LIMITS.recorded);
    return;
  }
  if (!(await isEnabled(after.url))) return;
  let own = tabShots.get(tabId);
  if (own?.host !== host) tabShots.set(tabId, (own = { host, shots: [] }));
  addShot(own.shots, time, data, SHOT_LIMITS.perTab);
  const update = Object.fromEntries([tabId, ...fitShots(tabShots)].map((id) => [SHOTS_KEY + id, tabShots.get(id)]));
  await chrome.storage.session.set(update);
}

chrome.tabs.onRemoved.addListener(async (tabId) => {
  if (recording?.tabId === tabId) dropRecording();
  await journalsReady;
  deleteJournal(tabId);
});

// ---------- Лёгкий лог сети ----------

const filter = { urls: ['http://*/*', 'https://*/*'] };
const headers = (list?: chrome.webRequest.HttpHeader[]): Header[] =>
  (list ?? []).map((h) => ({ name: h.name, value: clip(h.value ?? '') }));

async function updateRequest(tabId: number, id: string, change: (e: Journal['network'][number]) => void) {
  await journalsReady;
  const entry = journals.get(tabId)?.network.findLast((e) => e.id === id);
  if (!entry) return;
  change(entry);
  saveJournal(tabId);
}

/** Payload форм и sendBeacon: скрипт на странице их не видит. Хранится только до завершения запроса. */
const sentBodies = new Map<string, string>();
const BODY_TYPES = ['main_frame', 'sub_frame', 'ping'];

function readSent(body: chrome.webRequest.OnBeforeRequestDetails['requestBody']): string | undefined {
  if (body?.formData) {
    return JSON.stringify(Object.fromEntries(Object.entries(body.formData as Record<string, unknown[]>).map(([k, v]) => [k, v.length > 1 ? v : v[0]])));
  }
  const parts = (body?.raw ?? []).map((part) => {
    if (part.file) return `[${part.file.split(/[\\/]/).pop()}]`;
    if (!part.bytes) return '';
    try { return new TextDecoder('utf-8', { fatal: true }).decode(part.bytes); } catch { return `[binary, ${part.bytes.byteLength} bytes]`; }
  });
  return parts.length ? parts.join('') : undefined;
}

/** Payload упавшего запроса сохраняем, остальные забываем. */
function settleBody(entry: Journal['network'][number]) {
  const sent = sentBodies.get(entry.id);
  sentBodies.delete(entry.id);
  if (sent !== undefined && isFailed(entry)) entry.postData = clip(sent, LIMITS.failedBody);
}

chrome.webRequest.onBeforeRequest.addListener((d) => {
  if (d.tabId < 0) return undefined;
  void journalsReady.then(() => {
    const journal = d.type === 'main_frame' ? journalFor(d.tabId, hostOf(d.url)) : journals.get(d.tabId);
    if (!journal) return;
    addNetwork(journal, {
      id: d.requestId, url: clip(d.url), method: d.method, type: d.type, start: d.timeStamp,
      status: 0, requestHeaders: [], responseHeaders: [],
    });
    if (consented && BODY_TYPES.includes(d.type)) {
      const sent = readSent(d.requestBody);
      if (sent !== undefined) sentBodies.set(d.requestId, sent);
      if (sentBodies.size > 50) sentBodies.delete(sentBodies.keys().next().value!);
    }
    saveJournal(d.tabId);
  });
  return undefined;
}, filter, ['requestBody']);

chrome.webRequest.onSendHeaders.addListener((d) => {
  void updateRequest(d.tabId, d.requestId, (e) => { e.requestHeaders = headers(d.requestHeaders); });
}, filter, ['requestHeaders', 'extraHeaders']);

chrome.webRequest.onBeforeRedirect.addListener((d) => {
  void updateRequest(d.tabId, d.requestId, (e) => {
    e.id = `${e.id}-redirect`;
    e.end = d.timeStamp;
    e.status = d.statusCode;
    e.redirectUrl = clip(d.redirectUrl);
    e.responseHeaders = headers(d.responseHeaders);
  });
}, filter, ['responseHeaders', 'extraHeaders']);

chrome.webRequest.onCompleted.addListener((d) => {
  void updateRequest(d.tabId, d.requestId, (e) => {
    e.end = d.timeStamp;
    e.status = d.statusCode;
    e.statusText = d.statusLine.replace(/^\S+\s+\d+\s*/, '');
    e.protocol = d.statusLine.split(' ')[0];
    e.ip = d.ip;
    e.responseHeaders = headers(d.responseHeaders);
    settleBody(e);
    if (d.type === 'main_frame' && d.statusCode >= 400) shootSoon(d.tabId);
  });
}, filter, ['responseHeaders', 'extraHeaders']);

chrome.webRequest.onErrorOccurred.addListener((d) => {
  void updateRequest(d.tabId, d.requestId, (e) => { e.end = d.timeStamp; e.error = d.error; settleBody(e); });
}, filter);

// ---------- Включённые сайты: это сайты, к которым пользователь дал доступ ----------

let syncing: Promise<void> = Promise.resolve();
function syncScripts() {
  syncing = syncing.then(async () => {
    const { origins = [] } = await chrome.permissions.getAll();
    const ids = (await chrome.scripting.getRegisteredContentScripts()).map((s) => s.id);
    if (ids.length) await chrome.scripting.unregisterContentScripts({ ids });
    if (!origins.length) return;
    const common = { matches: origins, runAt: 'document_start' as const, allFrames: true, persistAcrossSessions: true };
    await chrome.scripting.registerContentScripts([
      { ...common, id: 'bridge', js: ['bridge.js', 'steps.js'] },
      { ...common, id: 'recorder', js: ['recorder.js', 'requests.js'], world: 'MAIN' },
    ]);
  }).catch((e) => console.error('Could not update the site list', e));
  return syncing;
}
chrome.permissions.onAdded.addListener(syncScripts);
chrome.permissions.onRemoved.addListener(async () => {
  void syncScripts();
  // Пользователь отключил сайт: забываем всё, что по нему записано.
  await journalsReady;
  for (const [tabId, { host }] of [...journals]) {
    if (!(await chrome.permissions.contains({ origins: [`*://${host}/*`] }))) deleteJournal(tabId);
  }
});
chrome.runtime.onStartup.addListener(syncScripts);

async function rememberInstall() {
  const { install, consent } = await chrome.storage.local.get(['install', 'consent']);
  const { version } = chrome.runtime.getManifest();
  await chrome.storage.local.set({
    install: firstInstall(install as Install | undefined, consent as string | undefined, version, new Date()),
  });
}

chrome.runtime.onInstalled.addListener(() => {
  void rememberInstall();
  void syncScripts();
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: 'quick-report', title: t('menuReport'), contexts: ['all'] });
  });
});

// ---------- Полная запись ----------

const MAX_RECORDING_MS = 10 * 60_000;
let recording: DebugRecording | null = null;
let autoStop: ReturnType<typeof setTimeout> | undefined;

function dropRecording() {
  clearTimeout(autoStop);
  recording?.dispose();
  recording = null;
}

/** Значок, щелчок по нему и панель. Chrome сбрасывает их при каждом переходе, поэтому ставим заново. */
async function showRecording(tabId: number) {
  const current = recording;
  if (current?.tabId !== tabId) return;
  await badge(tabId, current.stopped ? 'REC!' : 'REC');
  await chrome.action.setPopup({ tabId, popup: '' }).catch(() => {});
  await chrome.action.setTitle({ tabId, title: t('titleRecording') }).catch(() => {});
  await chrome.scripting.executeScript({ target: { tabId }, files: ['bridge.js', 'panel.js'] })
    .catch(() => { /* нет доступа к новому сайту: остаются значок и клавиши */ });
}

async function hideRecording(tabId: number) {
  await badge(tabId, '');
  await chrome.action.setPopup({ tabId, popup: 'popup.html' }).catch(() => {});
  await chrome.action.setTitle({ tabId, title: t('titleIdle') }).catch(() => {});
}

chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (!change.status || recording?.tabId !== tabId) return;
  void showRecording(tabId);
  if (recording.limited) void recordOnPage(tabId, true);
});
chrome.action.onClicked.addListener((tab) => void quickRun(tab));

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (recording && source.tabId === recording.tabId) recording.handle(method, (params ?? {}) as Record<string, unknown>);
});
chrome.debugger.onDetach.addListener((source, reason) => {
  if (!recording || source.tabId !== recording.tabId || recording.stopped) return;
  // target_closed приходит не только при закрытии вкладки (его обрабатывает tabs.onRemoved), но и когда
  // другое расширение, например менеджер паролей, вставляет в страницу свой iframe.
  if (reason === 'target_closed') {
    recording.interrupt();
    return;
  }
  recording.stoppedAt = Date.now();
  recording.notes.push(t('noteHarDetached'));
  void showRecording(recording.tabId);
});

/** Пока отладка отключена, консоль и тела запросов записывают скрипты на странице. */
async function recordOnPage(tabId: number, on: boolean) {
  const target = { tabId };
  try {
    if (on) {
      await chrome.scripting.executeScript({ target, files: ['bridge.js', 'steps.js'], injectImmediately: true });
      await chrome.scripting.executeScript({ target, files: ['recorder.js', 'requests.js'], world: 'MAIN', injectImmediately: true });
    }
    await chrome.scripting.executeScript({
      target, injectImmediately: true, args: [on],
      func: (detail: boolean) => { document.dispatchEvent(new CustomEvent('__bug_report_pause__', { detail })); },
    });
  } catch { /* нет доступа к сайту: останутся сообщения, которые Chrome повторит при подключении */ }
}

async function startRecording(tab: Tab) {
  const { apiOnly, assets } = await getSettings();
  if (recording) throw new Error(t('errRecording'));
  const next = new DebugRecording(tab.id!, (limited) => void recordOnPage(tab.id!, limited), () => shootSoon(tab.id!), assets && !apiOnly);
  recording = next;
  try {
    await next.start();
  } catch (e) {
    dropRecording();
    throw e;
  }
  autoStop = setTimeout(async () => {
    if (recording !== next || next.stopped) return;
    await next.stop();
    next.notes.push(t('noteHarTimeout'));
    await showRecording(next.tabId);
  }, MAX_RECORDING_MS);
  await showRecording(tab.id!);
}

async function cancelRecording() {
  const current = recording;
  if (!current) return;
  dropRecording();
  await current.stop();
  await hideRecording(current.tabId);
}

// ---------- Сборка отчёта ----------

async function getSettings(): Promise<Settings> {
  const { settings } = await chrome.storage.local.get('settings');
  return { ...DEFAULT_SETTINGS, ...(settings as Partial<Settings> | undefined) };
}

/** Версия 2: действия, Payload и ответы упавших запросов. Согласие с прежним текстом их не покрывает. */
async function hasConsent(): Promise<boolean> {
  const { consent, consentVersion } = await chrome.storage.local.get(['consent', 'consentVersion']);
  return Boolean(consent) && Number(consentVersion) >= CONSENT_VERSION;
}
let consented = false;
const checkConsent = () => hasConsent().then((v) => { consented = v; });
const consentReady = checkConsent();
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && (changes.consent || changes.consentVersion)) void checkConsent();
});

async function badge(tabId: number, text: string) {
  await chrome.action.setBadgeBackgroundColor({ color: '#b3261e' });
  await chrome.action.setBadgeText({ tabId, text }).catch(() => {});
}

function isSupported(url: string | undefined): boolean {
  return /^(https?|file):/.test(url ?? '')
    && !/^https:\/\/(chromewebstore\.google\.com|chrome\.google\.com\/webstore)/.test(url!);
}

async function readCookies(url: string, page: PageData) {
  if (!page.storage) return;
  try {
    const cookies = await chrome.cookies.getAll({ url });
    if (cookies.length || !page.storage.cookies.length) {
      page.storage.cookies = cookies as unknown as typeof page.storage.cookies;
      if (cookies.length) return;
    }
  } catch { /* нет доступа к сайту: остаются cookies, видимые странице */ }
  page.notes.push(t('noteCookies'));
}

async function createReport(tab: Tab, description: string) {
  const tabId = tab.id!;
  const settings = await getSettings();
  const notes: string[] = [];
  const current = recording?.tabId === tabId ? recording : null;
  const time = new Date();
  const host = hostOf(tab.url) || 'file';

  if (current) await chrome.tabs.sendMessage(tabId, { type: 'panel-hide' }, { frameId: 0 }).catch(() => {});

  let screenshot: Uint8Array | undefined;
  if (settings.screenshot) {
    try {
      const base64 = await takeCovered(tabId, settings.mask, current, async () => (current && !current.stopped && !current.limited
        ? current.screenshot()
        : captureTab(tab, { format: 'png' })));
      screenshot = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    } catch (e) { notes.push(`${t('noteScreenshot')}: ${String(e)}`); }
  }

  const preview = screenshot && await lightCopy(screenshot);

  let page: PageData | null = null;
  try {
    const [injected] = await chrome.scripting.executeScript({
      target: { tabId }, func: collectPage,
      args: [{ html: settings.html, styles: settings.styles, storage: settings.storage, text: dictionary() }],
    });
    page = (injected?.result as PageData | undefined) ?? null;
    if (!page) throw new Error(t('errNoPageData'));
    page.environment[t('envZoom')] = `${Math.round((await chrome.tabs.getZoom(tabId)) * 100)}%`;
    const os = await chrome.runtime.getPlatformInfo();
    page.environment[t('envOs')] = `${os.os} ${os.arch}`;
    if (settings.storage) await readCookies(tab.url!, page);
  } catch (e) { notes.push(`${t('notePage')}: ${String(e)}`); }

  await journalsReady;
  const saved = journals.get(tabId);
  const journal = saved?.host === hostOf(tab.url) ? saved : emptyJournal(host);
  if (current) {
    await current.stop();
    notes.push(...current.notes);
  } else if (!(await isEnabled(tab.url))) {
    if (settings.console) notes.push(t('noteConsoleOff'));
    if (settings.steps) notes.push(t('noteStepsOff'));
    if (settings.network) notes.push(t('noteNetworkOff'));
  }

  // Файлы самого расширения, не из сети.
  const own = async (name: string) => (await fetch(chrome.runtime.getURL(name))).text();
  const icon = new Uint8Array(await (await fetch(chrome.runtime.getURL('icons/128.png'))).arrayBuffer());
  const viewer = { script: await own('viewer.js'), style: await own('viewer.css'), logo: icon };
  // Лог с чужих доменов всегда неполон, поэтому запрос страницы без пары добавляем за любое время.
  const seen = addPageRequests(journal.network, journal.requests, [{ from: 0 }], t('harPage'));
  const light = mergeResources(seen, page?.resources ?? []);
  const version = chrome.runtime.getManifest().version;
  const files = buildReport({
    settings, description, time, version, host, page, screenshot, preview, notes, viewer,
    shots: current?.shots ?? (saved?.host === hostOf(tab.url) && tabShots.get(tabId)?.host === saved.host ? tabShots.get(tabId)!.shots : []),
    console: current ? fillConsoleGaps(current.journal.console, journal.console, current.gaps) : journal.console,
    network: current ? addPageRequests(fillNetworkGaps(current.entries, light, current.gaps), current.pageRequests, current.gaps) : light,
    steps: (current ?? { journal }).journal.steps,
    fullNetwork: Boolean(current),
  });
  // PNG уже сжат, повторное сжатие только тратит время.
  const zip = zipSync(Object.fromEntries(Object.entries(files).map(
    ([name, body]) => [name, typeof body === 'string' ? strToU8(body) : [body, { level: 0 as const }]])));
  await download(zip, reportName(settings.mask && maskHost(host) !== host ? 'internal' : host, time));
  if (current && recording === current) {
    dropRecording();
    await hideRecording(tabId);
  }
}

/** Полный снимок лежит в архиве отдельно, а в report.html хватает WebP: на страницах с текстом он вдвое легче PNG, а JPEG тяжелее. */
async function lightCopy(png: Uint8Array): Promise<Uint8Array | undefined> {
  try {
    const bitmap = await createImageBitmap(new Blob([png as BlobPart], { type: 'image/png' }));
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    canvas.getContext('2d')!.drawImage(bitmap, 0, 0);
    bitmap.close();
    const webp = new Uint8Array(await (await canvas.convertToBlob({ type: 'image/webp', quality: 0.8 })).arrayBuffer());
    return webp.length < png.length ? webp : undefined;
  } catch { return undefined; }
}

let preparing = 0;
async function download(zip: Uint8Array, filename: string) {
  preparing++;
  const key = `https://report.invalid/${crypto.randomUUID()}`;
  const cache = await caches.open('report');
  try {
    await cache.put(key, new Response(zip as BodyInit, { headers: { 'content-type': 'application/zip' } }));
    if (!(await chrome.offscreen.hasDocument())) {
      await chrome.offscreen.createDocument({
        url: 'offscreen.html', reasons: [chrome.offscreen.Reason.BLOBS], justification: 'Create a download link for the archive',
      });
    }
    const { url, error } = await chrome.runtime.sendMessage({ type: 'make-blob-url', key });
    if (error) throw new Error(error);
    await chrome.downloads.download({ url, filename });
  } finally {
    await cache.delete(key);
    preparing--;
  }
}

chrome.downloads.onChanged.addListener(async (delta) => {
  if (!delta.state || delta.state.current === 'in_progress') return;
  const active = await chrome.downloads.search({ state: 'in_progress' });
  if (preparing || active.some((d) => d.byExtensionId === chrome.runtime.id)) return;
  if (await chrome.offscreen.hasDocument()) await chrome.offscreen.closeDocument().catch(() => {});
});

const busy = new Set<number>();

/** Главное действие: отчёт, либо старт полной записи, если она выбрана. */
async function run(tab: Tab, description: string): Promise<'downloaded' | 'recording'> {
  const tabId = tab.id;
  if (tabId === undefined || !isSupported(tab.url)) throw new Error(t('errUnsupported'));
  if (!(await hasConsent())) throw new Error(t('errConsent'));
  if (busy.has(tabId)) throw new Error(t('errBusy'));
  busy.add(tabId);
  try {
    const { fullHar } = await getSettings();
    // Начатую запись всегда можно завершить и скачать.
    if (recording?.tabId !== tabId && !(await canUse(fullHar ? 'fullHar' : 'report'))) throw new Error(t('errLocked'));
    if (fullHar && recording?.tabId !== tabId) {
      await startRecording(tab);
      return 'recording';
    }
    await badge(tabId, '…');
    await createReport(tab, description);
    await chrome.storage.session.remove('draft');
    await badge(tabId, 'OK');
    setTimeout(() => void badge(tabId, ''), 3000);
    return 'downloaded';
  } catch (e) {
    if (recording?.tabId === tabId) await chrome.tabs.sendMessage(tabId, { type: 'panel-show' }, { frameId: 0 }).catch(() => {});
    await badge(tabId, 'ERR');
    throw e;
  } finally {
    busy.delete(tabId);
  }
}

async function quickRun(tab: Tab | undefined) {
  if (!tab) return;
  if (!(await hasConsent())) {
    await chrome.action.openPopup().catch(() => badge(tab.id!, '!'));
    return;
  }
  const { draft } = await chrome.storage.session.get('draft');
  await run(tab, typeof draft === 'string' ? draft : '').catch((e) => console.error(e));
}
chrome.commands.onCommand.addListener((command, tab) => { if (command === 'quick-report') void quickRun(tab); });
chrome.contextMenus.onClicked.addListener((_info, tab) => void quickRun(tab));

// ---------- Сообщения ----------

async function isEnabled(url: string | undefined): Promise<boolean> {
  if (!/^https?:/.test(url ?? '')) return false;
  return chrome.permissions.contains({ origins: [`*://${new URL(url!).hostname}/*`] });
}

async function getState(tab: Tab): Promise<PopupState> {
  await journalsReady;
  const host = hostOf(tab.url);
  const journal = journals.get(tab.id!);
  const own = journal?.host === host ? journal : undefined;
  if (!recording && (await chrome.action.getBadgeText({ tabId: tab.id! })).startsWith('REC')) await badge(tab.id!, '');
  return {
    supported: isSupported(tab.url), host, enabled: await isEnabled(tab.url),
    stepsCount: own?.steps.length ?? 0,
    consoleCount: own?.console.reduce((n, e) => n + e.count, 0) ?? 0,
    networkCount: own?.network.length ?? 0,
    recording: !recording ? 'none' : recording.tabId !== tab.id ? 'other' : recording.stopped ? 'stopped' : 'here',
  };
}

async function handlePopup(message: { type: string; tabId: number; description?: string }) {
  switch (message.type) {
    case 'state': return getState(await chrome.tabs.get(message.tabId));
    case 'run': return run(await chrome.tabs.get(message.tabId), message.description ?? '');
    case 'cancel': return cancelRecording();
    default: throw new Error('Unknown command');
  }
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id) return;
  if (message?.type === 'console') {
    const entry = parseConsoleEvent(message.entry);
    const { tab } = sender;
    if (entry && tab?.id !== undefined) {
      if (['error', 'exception', 'rejection'].includes(entry.kind)) shootSoon(tab.id);
      void journalsReady.then(() => { addConsole(journalFor(tab.id!, hostOf(tab.url)), entry); saveJournal(tab.id!); });
    }
    return;
  }
  if (message?.type === 'request') {
    const entry = parsePageRequest(message.entry);
    const { tab } = sender;
    if (!entry || tab?.id === undefined) return;
    if (tab.id === recording?.tabId) recording.addPageRequest(entry);
    if (!isFailed(entry)) return;
    shootSoon(tab.id);
    const small = parsePageRequest(message.entry, LIMITS.failedBody)!;
    void Promise.all([journalsReady, consentReady]).then(() => {
      if (!consented) return;
      addFailedRequest(journalFor(tab.id!, hostOf(tab.url)), small);
      saveJournal(tab.id!);
    });
    return;
  }
  if (message?.type === 'step') {
    const entry = parseStep(message.entry);
    const { tab } = sender;
    if (!entry || tab?.id === undefined) return;
    if (tab.id === recording?.tabId) recording.addStep(entry);
    void Promise.all([journalsReady, consentReady]).then(() => {
      if (!consented) return;
      addStep(journalFor(tab.id!, hostOf(tab.url)).steps, entry, LIMITS.steps);
      saveJournal(tab.id!);
    });
    return;
  }
  if (typeof message?.type === 'string' && message.type.startsWith('panel-')) {
    const { tab } = sender;
    if (!recording || !tab || tab.id !== recording.tabId || sender.frameId !== 0) { reply(null); return; }
    switch (message.type) {
      case 'panel-state': reply(recording.panelState); return;
      case 'panel-move': {
        const { x, y } = message.position ?? {};
        if (Number.isFinite(x) && Number.isFinite(y)) recording.position = { x, y };
        return;
      }
      case 'panel-stop': void quickRun(tab).then(() => reply(true)); return true;
      case 'panel-cancel': void cancelRecording().then(() => reply(true)); return true;
    }
    return;
  }
  // Команды принимаются только со страниц расширения, не из content script.
  if (message?.type === 'make-blob-url' || !sender.url?.startsWith(chrome.runtime.getURL(''))) return;
  handlePopup(message).then((result) => reply({ result }), (e) => reply({ error: e instanceof Error ? e.message : String(e) }));
  return true;
});
