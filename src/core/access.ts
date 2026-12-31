/** Возможности, доступ к которым когда-нибудь может зависеть от подписки. Скрытие секретов сюда не входит: оно всегда бесплатно. */
export type Feature = 'report' | 'fullHar';

/**
 * Единственное место, где решается, доступна ли возможность. Сейчас доступно всё.
 * Функция асинхронная, чтобы позже добавить проверку подписки, не меняя вызовы.
 */
export async function canUse(_feature: Feature): Promise<boolean> {
  return true;
}

export interface Install { installedAt: string; firstVersion: string }

/** Первая установка записывается один раз и при обновлениях не меняется. */
export function firstInstall(saved: Install | undefined, consent: string | undefined, version: string, now: Date): Install {
  if (saved) return saved;
  // Расширение могло стоять ещё до появления этой записи: тогда ближе всего к правде дата согласия.
  const known = consent && !Number.isNaN(Date.parse(consent)) ? consent : now.toISOString();
  return { installedAt: known, firstVersion: version };
}
