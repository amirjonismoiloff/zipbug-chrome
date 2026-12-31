import { t } from './i18n';
import { STEP_AREAS, STEP_TARGETS, type ConsoleEntry, type Journal, type NetEntry, type StepEntry } from './types';

export const LIMITS = {
  console: 200,
  network: 300,
  steps: 200,
  recordedSteps: 1000,
  /** Фоновая запись упавших запросов: их число, одно тело и все тела вкладки. */
  failedRequests: 50,
  failedBody: 64_000,
  failedBodies: 2_000_000,
  string: 10_000,
  journalBytes: 8_000_000,
  recordedRequests: 5000,
  body: 1_000_000,
  /** HTML страницы бывает больше обычного ответа, а таких запросов мало. */
  page: 3_000_000,
  bodiesTotal: 50_000_000,
};

const KINDS = ['error', 'warn', 'exception', 'rejection', 'resource', 'csp', 'browser'];

export function clip(text: string, max = LIMITS.string): string {
  return text.length > max ? `${text.slice(0, max)}… ${t('clipped', { n: text.length })}` : text;
}

export function emptyJournal(host: string): Journal {
  return { host, console: [], network: [], steps: [], requests: [] };
}

/** Страница может подделать событие, поэтому доверяем только проверенным полям. */
export function parseConsoleEvent(raw: unknown): ConsoleEntry | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.kind !== 'string' || !KINDS.includes(r.kind) || typeof r.message !== 'string') return null;
  const text = (v: unknown) => (typeof v === 'string' && v ? clip(v) : undefined);
  return {
    time: typeof r.time === 'number' && Number.isFinite(r.time) && Math.abs(r.time) < 8e15 ? r.time : Date.now(),
    kind: r.kind as ConsoleEntry['kind'],
    message: clip(r.message),
    stack: text(r.stack),
    source: text(r.source),
    page: text(r.page),
    count: 1,
  };
}

export function addConsole(journal: Journal, entry: ConsoleEntry): void {
  const last = journal.console.at(-1);
  if (last && last.kind === entry.kind && last.message === entry.message && last.stack === entry.stack) {
    last.count++;
    return;
  }
  journal.console.push(entry);
  if (journal.console.length > LIMITS.console) journal.console.shift();
}

export function addNetwork(journal: Journal, entry: NetEntry): void {
  journal.network.push(entry);
  if (journal.network.length > LIMITS.network) journal.network.shift();
}

const STEP_KINDS = ['navigate', 'click', 'input', 'choose', 'submit'];

export function parseStep(raw: unknown): StepEntry | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const { kind, time, name, target, area, place, selector, page } = raw as Record<string, unknown>;
  if (typeof kind !== 'string' || !STEP_KINDS.includes(kind)) return null;
  if (typeof time !== 'number' || !Number.isFinite(time) || Math.abs(time) > 8e15) return null;
  const text = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : '');
  return {
    kind: kind as StepEntry['kind'], time, name: text(name, 80),
    target: STEP_TARGETS.find((v) => v === target), area: STEP_AREAS.find((v) => v === area), place: text(place, 80) || undefined,
    selector: text(selector, 300), page: text(page, 2000),
  };
}

/** Одно действие может прийти от двух скриптов сразу: время события у них совпадает. */
export function addStep(steps: StepEntry[], entry: StepEntry, limit: number): void {
  if (steps.some((s) => s.kind === entry.kind && Math.abs(s.time - entry.time) < 0.5)) return;
  steps.push(entry);
  if (steps.length > limit) steps.shift();
}

const bodySize = (e: NetEntry) => (e.body?.length ?? 0) + (e.postData?.length ?? 0);

/** При нехватке места пропадают самые старые тела, сами записи остаются. */
export function addFailedRequest(journal: Journal, entry: NetEntry): void {
  const { requests } = journal;
  requests.push(entry);
  if (requests.length > LIMITS.failedRequests) requests.shift();
  let total = requests.reduce((n, e) => n + bodySize(e), 0);
  for (const e of requests) {
    if (total <= LIMITS.failedBodies) break;
    total -= bodySize(e);
    delete e.body;
    delete e.postData;
  }
}

export function journalSize(journal: Journal): number {
  return new TextEncoder().encode(JSON.stringify(journal)).length;
}

/**
 * Отбрасывает старую половину самых больших журналов, пока всё не уместится в лимит.
 * Размеры передаются готовыми, чтобы не пересчитывать неизменившиеся вкладки. Возвращает урезанные вкладки.
 */
export function fitJournals(
  journals: Map<number, Journal>, sizes: Map<number, number>, maxBytes = LIMITS.journalBytes,
): Set<number> {
  const trimmed = new Set<number>();
  let total = [...sizes.values()].reduce((a, b) => a + b, 0);
  while (total > maxBytes) {
    const [id, size] = [...sizes].reduce((a, b) => (b[1] > a[1] ? b : a));
    const journal = journals.get(id);
    if (!journal) break;
    const lists = [journal.console, journal.network, journal.requests, journal.steps];
    if (!lists.some((list) => list.length)) break;
    for (const list of lists) list.splice(0, Math.ceil(list.length / 2));
    const next = journalSize(journal);
    sizes.set(id, next);
    trimmed.add(id);
    total += next - size;
  }
  return trimmed;
}
