import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { zipSync } from 'fflate';

const files = {};
const walk = (dir) => {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path);
    else files[relative('dist', path).replaceAll('\\', '/')] = readFileSync(path);
  }
};
walk('dist');
const { version, host_permissions: wide } = JSON.parse(files['manifest.json']);
if (wide) throw new Error('В dist тестовая сборка с доступом ко всем сайтам');
mkdirSync('release', { recursive: true });
const out = `release/zipbug-${version}.zip`;
writeFileSync(out, zipSync(files, { level: 9 }));
console.log(`Готово: ${out}, файлов: ${Object.keys(files).length}`);
