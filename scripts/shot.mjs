#!/usr/bin/env node
// Screenshot / automation harness. Starts its own Vite server (unless --url is given), opens the scene
// in headless Chrome with the GPU enabled, optionally drives it, and writes PNGs you can open and look at.
//
//   node scripts/shot.mjs --out .shots/hero.png
//   node scripts/shot.mjs --preset coral --clean --out .shots/coral.png
//   node scripts/shot.mjs --cam "3,1.4,14, 0,1.2,4, 40" --out .shots/close.png          (pos xyz, target xyz, fov)
//   node scripts/shot.mjs --kick "0,6,0.2,-1,8,1" --advance 0.45 --out .shots/kick.png  (x,z,dx,dz,speed,power)
//   node scripts/shot.mjs --kick "0,6,0,-1,8,1" --frames 6 --every 0.12 --out .shots/seq.png   → seq-0.png … seq-5.png
//   node scripts/shot.mjs --eval "__imago.dolly(1)" --wait 1500 --out .shots/near.png
//   node scripts/shot.mjs --drag "700,640,900,600,160" --out .shots/drag.png            (x0,y0,x1,y1,ms real pointer swipe)
//
// Flags: --w 1600 --h 900 --dpr 1 --q low|mid|high --off splash,cloth --wait <ms before capture, default 1200>
//        --advance <sim seconds to fast-forward before capture> --clean (hide the HTML chrome) --mobile (390x844 touch)
//        --bench (adds msPerFrame: full update+render cost with a forced GPU sync; 60 fps needs < 16.6, aim for < 11)
// Prints JSON: { files, fps, failed, errors }. Exit code 1 if the page threw.
import { chromium } from '@playwright/test';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(`--${name}`); return i >= 0 ? (args[i + 1]?.startsWith('--') || args[i + 1] === undefined ? true : args[i + 1]) : def; };
const nums = (s) => String(s).split(',').map((v) => Number(v.trim()));

const mobile = !!opt('mobile', false);
const width = Number(opt('w', mobile ? 390 : 1600));
const height = Number(opt('h', mobile ? 844 : 900));
const out = resolve(root, String(opt('out', '.shots/shot.png')));
mkdirSync(dirname(out), { recursive: true });

let server = null;
let base = opt('url', null);
if (!base) {
  const { createServer } = await import('vite');
  server = await createServer({ root, logLevel: 'error', server: { host: '127.0.0.1', port: 5300 + Math.floor(Math.random() * 600), strictPort: false, hmr: false } });
  await server.listen();
  base = server.resolvedUrls.local[0];
}
const q = new URLSearchParams();
for (const k of ['preset', 'q', 'off', 'dpr']) { const v = opt(k, null); if (v && v !== true) q.set(k, v); }
if (opt('clean', false)) q.set('clean', '1');
const url = base + (q.size ? `?${q}` : '');

const errors = [];
let code = 0;
const browser = await chromium.launch({
  channel: existsSync('/Applications/Google Chrome.app') ? 'chrome' : undefined,
  headless: true,
  args: ['--enable-gpu', '--ignore-gpu-blocklist', '--use-angle=metal', '--enable-unsafe-webgpu'],
});
try {
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: Number(opt('dpr', 1)), hasTouch: mobile, isMobile: mobile });
  page.on('pageerror', (e) => errors.push(String(e.message)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(url);
  await page.waitForFunction(() => window.__imago?.ready, null, { timeout: 60000 });
  // never capture the loading veil; --clean also removes the HTML chrome outright
  await page.addStyleTag({ content: `#veil{display:none!important}${opt('clean', false) ? '#chrome{display:none!important}' : ''}` });
  await page.waitForTimeout(Number(opt('wait', 1200)));

  const cam = opt('cam', null);
  if (cam) { const c = nums(cam); await page.evaluate((c) => window.__imago.cam(c.slice(0, 3), c.slice(3, 6), c[6]), c); }
  const pre = opt('eval', null);
  if (pre) await page.evaluate(pre);
  const kick = opt('kick', null);
  if (kick) { const k = nums(kick); await page.evaluate((k) => window.__imago.kick({ x: k[0], z: k[1], dx: k[2], dz: k[3], speed: k[4] ?? 8, power: k[5] ?? 1 }), k); }
  const drag = opt('drag', null);
  if (drag) {
    const [x0, y0, x1, y1, ms = 150] = nums(drag);
    await page.mouse.move(x0, y0);
    await page.mouse.down();
    const steps = Math.max(2, Math.round(ms / 16));
    for (let i = 1; i <= steps; i++) { await page.mouse.move(x0 + ((x1 - x0) * i) / steps, y0 + ((y1 - y0) * i) / steps); await page.waitForTimeout(16); }
    await page.mouse.up();
  }
  const advance = Number(opt('advance', 0));
  if (advance > 0) await page.evaluate((s) => window.__imago.advance(s), advance);
  if (cam || pre || advance > 0) await page.waitForTimeout(120);

  const frames = Number(opt('frames', 1));
  const every = Number(opt('every', 0.1));
  const files = [];
  for (let i = 0; i < frames; i++) {
    if (i > 0) await page.evaluate((s) => { window.__imago.setPaused(true); window.__imago.advance(s); }, every);
    else if (frames > 1) await page.evaluate(() => { window.__imago.setPaused(true); window.__imago.render(); });
    const file = frames > 1 ? out.replace(/\.png$/, `-${i}.png`) : out;
    await page.screenshot({ path: file });
    files.push(file);
  }
  const info = await page.evaluate(() => ({ fps: Math.round(window.__imago.fps), failed: window.__imago.failed, modules: window.__imago.modules, renderer: (() => { const gl = window.__imago.ctx.renderer.getContext(); const e = gl.getExtension('WEBGL_debug_renderer_info'); return e ? gl.getParameter(e.UNMASKED_RENDERER_WEBGL) : 'unknown'; })() }));
  if (opt('bench', false)) info.msPerFrame = await page.evaluate(() => window.__imago.bench(90));
  if (errors.length) code = 1;
  console.log(JSON.stringify({ files, ...info, errors }, null, 2));
} catch (err) {
  code = 1;
  console.log(JSON.stringify({ error: String(err), errors }, null, 2));
} finally {
  await browser.close();
  await server?.close();
}
process.exit(code);
