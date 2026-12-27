// Renders the PWA's PNG icons from public/favicon.svg (spec §5.10).
// Run after changing the mark: `node scripts/pwa-icons.mjs` (needs
// `npx playwright install chromium`). The PNGs are committed; the build
// doesn't run this.
//
//   icon-192.png, icon-512.png   the mark as drawn (rounded square)
//   icon-maskable-512.png        full-bleed square, mark inside the 80% safe zone
//   apple-touch-icon.png (180)   full-bleed square; iOS rounds the corners itself

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const PUBLIC = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');
const svg = readFileSync(join(PUBLIC, 'favicon.svg'), 'utf8');
const BG = '#e8f0f9'; // the mark's own tile colour (brand-50)

// The mark's drawing without its tile, for the full-bleed variants.
const glyph = svg.replace(/<rect\s+width="64"\s+height="64"[^>]*\/>/, '');
if (glyph === svg) throw new Error('pwa-icons: favicon.svg tile <rect> not found');

const square = (scale) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <rect width="64" height="64" fill="${BG}"/>
  <g transform="translate(32 32) scale(${scale}) translate(-32 -32)">${glyph.replace(/^[\s\S]*?<svg[^>]*>|<\/svg>\s*$/g, '')}</g>
</svg>`;

const icons = [
  { file: 'icon-192.png', size: 192, markup: svg },
  { file: 'icon-512.png', size: 512, markup: svg },
  { file: 'icon-maskable-512.png', size: 512, markup: square(0.72) },
  { file: 'apple-touch-icon.png', size: 180, markup: square(0.9) },
];

const browser = await chromium.launch();
try {
  for (const { file, size, markup } of icons) {
    const page = await browser.newPage({ viewport: { width: size, height: size } });
    // Size the outer <svg> only (its own width/height, if any, go).
    const sized = markup.replace(/<svg\b[^>]*>/, tag => tag.replace(/\s(width|height)="[^"]*"/g, '').replace(/<svg\b/, `<svg width="${size}" height="${size}"`));
    await page.setContent(`<html><body style="margin:0;background:transparent">${sized}</body></html>`);
    await page.screenshot({ path: join(PUBLIC, file), omitBackground: true, clip: { x: 0, y: 0, width: size, height: size } });
    await page.close();
    console.log(`wrote public/${file}`);
  }
} finally {
  await browser.close();
}
