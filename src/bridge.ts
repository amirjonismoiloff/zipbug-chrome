// Изолированный мир: передаёт события страницы в расширение.
(() => {
  const world = globalThis as { __zipbugBridge?: boolean };
  // При перерыве полной записи скрипт внедряется ещё раз: второй обработчик удвоил бы сообщения.
  if (world.__zipbugBridge) return;
  world.__zipbugBridge = true;

  const forward = (event: string, type: string, max: number) => document.addEventListener(event, (e) => {
    const detail = (e as CustomEvent).detail;
    if (typeof detail !== 'string' || detail.length > max) return;
    try {
      chrome.runtime.sendMessage({ type, entry: JSON.parse(detail) }).catch(() => {});
    } catch { /* плохой JSON или расширение перезагружено */ }
  });
  forward('__bug_report_event__', 'console', 100_000);
  // Два тела по миллиону символов, с запасом на экранирование.
  forward('__bug_report_request__', 'request', 10_000_000);
})();
