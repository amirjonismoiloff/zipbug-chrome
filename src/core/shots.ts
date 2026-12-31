import type { Shot } from './types';

export const SHOT_LIMITS = {
  /** Даём странице время показать сообщение об ошибке. */
  delay: 300,
  /** Chrome разрешает не больше двух снимков в секунду. */
  every: 1000,
  recorded: 20,
  perTab: 5,
  /** Фоновые снимки всех вкладок, символов base64: storage.session вмещает 10 МБ вместе с журналами. */
  total: 1_500_000,
};

/** Если с прошлого раза на экране ничего не изменилось, второй такой же снимок не нужен. */
export function addShot(shots: Shot[], time: number, data: string, limit: number): void {
  const last = shots.at(-1);
  if (last?.data === data) {
    if (last.times.length < 100) last.times.push(time);
    return;
  }
  shots.push({ times: [time], data });
  if (shots.length > limit) shots.shift();
}

/** Освобождает место за счёт самых старых снимков. Возвращает изменившиеся вкладки. */
export function fitShots(tabs: Map<number, { shots: Shot[] }>, max = SHOT_LIMITS.total): number[] {
  const all = [...tabs].flatMap(([id, { shots }]) => shots.map((shot) => ({ id, shots, shot })))
    .sort((a, b) => a.shot.times[0] - b.shot.times[0]);
  let total = all.reduce((n, e) => n + e.shot.data.length, 0);
  const changed = new Set<number>();
  for (const { id, shots, shot } of all) {
    if (total <= max) break;
    total -= shot.data.length;
    shots.splice(shots.indexOf(shot), 1);
    changed.add(id);
  }
  return [...changed];
}
