import { getLanguage, t, type TextKey } from './core/i18n';
import { CONSENT_VERSION, DEFAULT_SETTINGS, type PopupState, type Settings } from './core/types';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const boxes = [...document.querySelectorAll<HTMLInputElement>('[data-key]')];
const main = $<HTMLButtonElement>('main');
const description = $<HTMLTextAreaElement>('description');
const enabled = $<HTMLInputElement>('enabled');

let tab: chrome.tabs.Tab;
let settings: Settings = DEFAULT_SETTINGS;
let state: PopupState;

document.documentElement.lang = getLanguage();
for (const el of document.querySelectorAll<HTMLElement>('[data-i18n]')) el.textContent = t(el.dataset.i18n as TextKey);
description.placeholder = t(description.dataset.i18nPlaceholder as TextKey);

async function ask<T>(message: Record<string, unknown>): Promise<T> {
  const answer = await chrome.runtime.sendMessage({ ...message, tabId: tab.id });
  if (answer?.error) throw new Error(answer.error);
  return answer?.result as T;
}

function fail(e: unknown) {
  $('status').textContent = e instanceof Error ? e.message : String(e);
}

function render() {
  const active = state.recording === 'here' || state.recording === 'stopped';
  $('host').textContent = state.host || t('thisPage');
  enabled.checked = state.enabled;
  enabled.disabled = !state.supported || !state.host;
  for (const box of boxes) box.checked = settings[box.dataset.key as keyof Settings];
  $<HTMLFieldSetElement>('options').disabled = active;
  // Без запросов в отчёте отбирать нечего.
  const api = boxes.find((b) => b.dataset.key === 'apiOnly')!;
  api.disabled = !settings.network && !settings.fullHar;
  $('apiHint').hidden = api.disabled || !api.checked;
  // Содержимое записывает только полный HAR, а «Только запросы к API» и так убирает файлы сайта.
  const assets = boxes.find((b) => b.dataset.key === 'assets')!;
  assets.disabled = !settings.fullHar || settings.apiOnly;
  $('assetsHint').hidden = assets.disabled || !assets.checked;
  $('consoleCount').textContent = state.consoleCount ? `(${state.consoleCount})` : '';
  $('stepsCount').textContent = state.stepsCount ? `(${state.stepsCount})` : '';
  $('networkCount').textContent = state.networkCount ? `(${state.networkCount})` : '';

  const hint = $('hint');
  hint.textContent = !state.supported ? t('errUnsupported')
    : state.recording === 'here' ? t('hintRecording')
    : state.recording === 'stopped' ? t('hintStopped')
    : state.recording === 'other' ? t('hintOther')
    : settings.fullHar ? t('hintFullHar')
    : !state.enabled ? t('hintDisabled')
    : '';
  hint.hidden = !hint.textContent;

  const privacy = $('privacy');
  privacy.textContent = settings.mask
    ? t('privacyMasked')
    : t('privacyRaw');
  privacy.classList.toggle('warn', !settings.mask);

  main.textContent = active ? t('stopDownload') : settings.fullHar ? t('startRecording') : t('downloadZip');
  main.disabled = !state.supported || (state.recording === 'other' && settings.fullHar);
  $('cancel').hidden = !active;
}

async function refresh() {
  state = await ask<PopupState>({ type: 'state' });
  render();
}

for (const box of boxes) {
  box.addEventListener('change', () => {
    settings = { ...settings, [box.dataset.key as keyof Settings]: box.checked };
    void chrome.storage.local.set({ settings });
    render();
  });
}

description.addEventListener('input', () => void chrome.storage.session.set({ draft: description.value }));

enabled.addEventListener('change', async () => {
  const access = { origins: [`*://${state.host}/*`] };
  try {
    // Окно может закрыться из-за запроса Chrome: background сам узнает о новом разрешении.
    const changed = enabled.checked
      ? await chrome.permissions.request(access)
      : await chrome.permissions.remove(access);
    $('reload').hidden = !(changed && enabled.checked);
  } catch (e) { fail(e); }
  await refresh().catch(fail);
});

$('setShortcut').addEventListener('click', () => void chrome.tabs.create({ url: 'chrome://extensions/shortcuts' }));

$('accept').addEventListener('click', async () => {
  await chrome.storage.local.set({ consent: new Date().toISOString(), consentVersion: CONSENT_VERSION });
  $('notice').hidden = true;
  $('app').hidden = false;
});

$('reload').addEventListener('click', async () => {
  await chrome.tabs.reload(tab.id!);
  window.close();
});

$('cancel').addEventListener('click', () => void ask({ type: 'cancel' }).then(refresh).catch(fail));

main.addEventListener('click', async () => {
  main.disabled = true;
  $('status').textContent = t('collecting');
  try {
    const result = await ask<'downloaded' | 'recording'>({ type: 'run', description: description.value });
    if (result === 'recording') return window.close();
    description.value = '';
    $('status').textContent = t('saved');
  } catch (e) { fail(e); }
  await refresh().catch(fail);
});

void (async () => {
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const saved = await chrome.storage.local.get('settings');
  settings = { ...DEFAULT_SETTINGS, ...(saved.settings as Partial<Settings> | undefined) };
  const { draft } = await chrome.storage.session.get('draft');
  if (typeof draft === 'string') description.value = draft;
  // Chrome может не назначить клавиши, если они заняты, и ничего об этом не сообщает.
  const keys = (await chrome.commands.getAll()).find((c) => c.name === 'quick-report')?.shortcut;
  $('shortcut').textContent = keys ? t('shortcut', { keys }) : '';
  $('shortcut').hidden = !keys;
  $('setShortcut').hidden = Boolean(keys);
  const { consent, consentVersion } = await chrome.storage.local.get(['consent', 'consentVersion']);
  const accepted = Boolean(consent) && Number(consentVersion) >= CONSENT_VERSION;
  $('notice').hidden = accepted;
  $('app').hidden = !accepted;
  await refresh();
})().catch(fail);
