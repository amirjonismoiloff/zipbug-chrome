// В service worker нет URL.createObjectURL, поэтому ссылку на архив создаёт этот документ.
chrome.runtime.onMessage.addListener((message, _sender, reply) => {
  if (message?.type !== 'make-blob-url') return;
  (async () => {
    const cache = await caches.open('report');
    const response = await cache.match(message.key);
    if (!response) throw new Error('Archive not found');
    reply({ url: URL.createObjectURL(await response.blob()) });
  })().catch((e) => reply({ error: String(e) }));
  return true;
});
