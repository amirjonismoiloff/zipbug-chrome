import { buildHar, isApi, isAsset, isFailed } from './har';
import { t } from './i18n';
import { buildHtml, type Viewer } from './html';
import { HIDDEN, maskDeep, maskText } from './mask';
import { maskStepNames } from './names';
import type { ConsoleEntry, NetEntry, PageData, Settings, Shot, StepEntry } from './types';

export interface ReportInput {
  settings: Settings;
  description: string;
  time: Date;
  version: string;
  host: string;
  page: PageData | null;
  screenshot?: Uint8Array;
  /** Лёгкая копия снимка (WebP) для report.html. */
  preview?: Uint8Array;
  /** Снимки в момент ошибок. */
  shots: Shot[];
  console: ConsoleEntry[];
  network: NetEntry[];
  steps: StepEntry[];
  /** Сеть записана через отладчик, а не лёгким логом. */
  fullNetwork: boolean;
  notes: string[];
  viewer: Viewer;
}

export type ReportFiles = Record<string, Uint8Array | string>;

const pad = (n: number) => String(n).padStart(2, '0');

export function reportName(host: string, at: Date): string {
  const safe = host.replace(/[^a-z0-9.-]/gi, '_').replace(/^\.+/, '').slice(0, 80) || 'page';
  const date = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
  return `zipbug_${safe}_${date}_${pad(at.getHours())}-${pad(at.getMinutes())}-${pad(at.getSeconds())}.zip`;
}

/** Упавшие запросы остаются всегда: причиной ошибки бывает и незагруженный скрипт. */
function keepApi(input: ReportInput): ReportInput {
  const network = input.network.filter((e) => isApi(e) || isFailed(e));
  const n = input.network.length - network.length;
  return n ? { ...input, network, notes: [...input.notes, t('noteApiOnly', { n })] } : input;
}

function dropAssetBodies(input: ReportInput): ReportInput {
  const n = input.network.filter(isAsset).length;
  if (!n) return input;
  const network = input.network.map((e) => (isAsset(e) ? { ...e, body: undefined, bodyBase64: undefined, omitted: true } : e));
  return { ...input, network, notes: [...input.notes, t('noteAssets', { n })] };
}

export function buildReport(source: ReportInput): ReportFiles {
  const { settings: s, page } = source;
  const named = s.mask ? { ...source, steps: maskStepNames(source.steps, source.network) } : source;
  const chosen = s.apiOnly && (s.network || s.fullHar) ? keepApi(named) : named;
  const input = s.assets || !chosen.fullNetwork ? chosen : dropAssetBodies(chosen);
  const deep = <T>(v: T): T => (s.mask ? maskDeep(v) : v);
  const text = (v: string) => (s.mask ? maskText(v) : v);
  const json = (v: unknown) => JSON.stringify(deep(v), null, 2);
  const files: ReportFiles = {};

  if (s.screenshot && input.screenshot) files['screenshot.png'] = input.screenshot;
  if (s.screenshot) {
    input.shots.forEach(({ data }, i) => { files[`screenshot-error-${i + 1}.jpg`] = Uint8Array.from(atob(data), (c) => c.charCodeAt(0)); });
  }
  if (s.environment && page) files['environment.json'] = json(page.environment);
  if (s.console) {
    files['console.json'] = json(input.console.map((e) => ({ ...e, time: new Date(e.time).toISOString() })));
  }
  if (s.steps) {
    const steps = [...input.steps].sort((a, b) => a.time - b.time);
    files['steps.json'] = json(steps.map((e) => ({ ...e, time: new Date(e.time).toISOString() })));
  }
  if (s.network || s.fullHar) {
    // Запросы идут по домену, а IP сервера нужен только при разборе сетевых проблем.
    const network = s.mask ? input.network.map((e) => ({ ...e, ip: undefined })) : input.network;
    files['network.har'] = json(buildHar(network, input.fullNetwork, input.version));
  }
  if (s.html && page?.html !== undefined) files['page.html'] = text(page.html);
  if (s.styles && page?.styles) files['styles.json'] = json(page.styles);
  if (s.styles && page?.css !== undefined) files['styles.css'] = text(page.css);
  if (s.storage && page?.storage) {
    const { localStorage: local, sessionStorage: session, cookies } = page.storage;
    const hide = (o: Record<string, string>) =>
      s.mask ? Object.fromEntries(Object.keys(o).map((k) => [k, HIDDEN])) : o;
    files['storage.json'] = JSON.stringify({
      localStorage: hide(local),
      sessionStorage: hide(session),
      cookies: s.mask ? cookies.map((c) => ({ ...c, value: HIDDEN })) : cookies,
    }, null, 2);
  }

  // Первым в архиве: с него начинают.
  return { 'report.html': buildHtml(input, Object.keys(files), input.viewer), ...files };
}
