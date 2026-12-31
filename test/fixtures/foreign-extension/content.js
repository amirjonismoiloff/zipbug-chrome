// Ведёт себя как менеджер паролей: при фокусе на поле вставляет в страницу свой iframe, при уходе убирает.
let host;
document.addEventListener('focusin', (event) => {
  if (event.target.id !== 'foreign') return;
  host = document.createElement('foreign-menu');
  const frame = document.createElement('iframe');
  frame.src = chrome.runtime.getURL('menu.html');
  host.attachShadow({ mode: 'closed' }).append(frame);
  document.body.append(host);
});
document.addEventListener('focusout', () => host?.remove());
