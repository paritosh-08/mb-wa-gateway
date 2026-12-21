import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const templateUrl = new URL('../src/admin.html', import.meta.url);
const result = await Bun.build({
  entrypoints: [fileURLToPath(new URL('../src/admin-ui.ts', import.meta.url))],
  target: 'browser',
  format: 'iife',
  minify: true,
});
const [bundle] = result.outputs;
if (!bundle) throw new Error('Admin script bundle missing');
const marker = '<!-- ADMIN_SCRIPT -->';
const template = await readFile(templateUrl, 'utf8');
if (!template.includes(marker)) throw new Error('Admin page script marker missing');
const script = (await bundle.text()).replace(/<\/script/gi, '<\\/script');
const output = new URL('../dist/', import.meta.url);
await mkdir(output, { recursive: true });
await writeFile(new URL('admin.html', output), template.replace(marker, () => `<script>${script}</script>`));
