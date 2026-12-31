import { build } from 'esbuild';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { deflateSync, crc32 } from 'node:zlib';

const e2e = process.argv.includes('--e2e');
// Сборка с доступом только к одному сайту: проверяет запросы к чужому домену.
const narrow = process.argv.includes('--narrow');
const out = narrow ? 'dist-e2e-narrow' : e2e ? 'dist-e2e' : 'dist';

/** Прямоугольник, у которого левые и правые углы скруглены отдельно. */
function roundRect(u, v, x0, y0, x1, y1, left, right) {
  if (u < x0 || u > x1 || v < y0 || v > y1) return false;
  const r = u < (x0 + x1) / 2 ? left : right;
  const dx = Math.max(x0 + r - u, u - (x1 - r), 0), dy = Math.max(y0 + r - v, v - (y1 - r), 0);
  return dx * dx + dy * dy <= r * r;
}

function letterB(u, v) {
  const outer = roundRect(u, v, 0.27, 0.17, 0.71, 0.54, 0, 0.18) || roundRect(u, v, 0.27, 0.46, 0.76, 0.83, 0, 0.185);
  const holes = roundRect(u, v, 0.41, 0.29, 0.58, 0.435, 0, 0.07) || roundRect(u, v, 0.41, 0.555, 0.62, 0.71, 0, 0.075);
  return outer && !holes;
}

function png(size) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body) >>> 0);
    return Buffer.concat([len, body, crc]);
  };
  const pad = size === 128 ? 16 / 128 : 0; // поля, которых требует Chrome Web Store
  const S = 8; // сглаживание: 8×8 проб на пиксель
  const rows = [];
  for (let y = 0; y < size; y++) {
    const row = Buffer.alloc(1 + size * 4);
    for (let x = 0; x < size; x++) {
      let inside = 0, letter = 0;
      for (let i = 0; i < S * S; i++) {
        const fit = (n) => (n / size - pad) / (1 - 2 * pad);
        const u = fit(x + ((i % S) + 0.5) / S), v = fit(y + (Math.floor(i / S) + 0.5) / S);
        if (!roundRect(u, v, 0, 0, 1, 1, 0.22, 0.22)) continue;
        inside++;
        if (letterB(u, v)) letter++;
      }
      if (!inside) continue;
      const mix = letter / inside;
      const color = [179, 38, 30].map((c) => Math.round(c + (255 - c) * mix));
      row.set([...color, Math.round((inside / (S * S)) * 255)], 1 + x * 4);
    }
    rows.push(row);
  }
  const head = Buffer.alloc(13);
  head.writeUInt32BE(size, 0); head.writeUInt32BE(size, 4); head.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', head), chunk('IDAT', deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0)),
  ]);
}

rmSync(out, { recursive: true, force: true });
mkdirSync(`${out}/icons`, { recursive: true });
cpSync('public', out, { recursive: true });
for (const size of [16, 48, 128]) writeFileSync(`${out}/icons/${size}.png`, png(size));

if (e2e || narrow) {
  // В автотесте некому нажать «Разрешить», поэтому доступ к сайтам выдаётся сразу.
  const manifest = JSON.parse(readFileSync(`${out}/manifest.json`, 'utf8'));
  delete manifest.optional_host_permissions;
  manifest.host_permissions = narrow ? ['*://127.0.0.1/*'] : ['<all_urls>'];
  // Щёлкнуть по значку в автотесте нельзя, поэтому адрес вкладки без доступа к сайту даёт право tabs.
  if (narrow) manifest.permissions.push('tabs');
  writeFileSync(`${out}/manifest.json`, JSON.stringify(manifest, null, 2));
}

await build({
  entryPoints: ['background', 'recorder', 'requests', 'steps', 'bridge', 'offscreen', 'popup', 'panel', 'cover', 'viewer'].map((n) => `src/${n}.ts`),
  outdir: out, bundle: true, format: 'iife', target: 'chrome125', charset: 'utf8',
});
console.log(`Готово: ${out}/`);
