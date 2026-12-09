import type { Quality } from './types';

/** `?q=low|mid|high` forces a tier. */
export function detectQuality(): Quality {
  const params = new URLSearchParams(location.search);
  const forced = params.get('q') as Quality['tier'] | null;
  const mobile = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && Math.min(screen.width, screen.height) < 900);
  const cores = navigator.hardwareConcurrency || 4;
  let tier: Quality['tier'] = mobile ? 'low' : cores >= 8 ? 'high' : 'mid';
  if (forced === 'low' || forced === 'mid' || forced === 'high') tier = forced;
  const dprCap = Number(params.get('dpr')) || (tier === 'high' ? 1.5 : tier === 'mid' ? 1.25 : 1.0);
  const table = {
    low: { simRes: 256, particleSide: 128, shadowRes: 1024, reflectionScale: 0.5, volumetrics: false },
    mid: { simRes: 512, particleSide: 192, shadowRes: 2048, reflectionScale: 0.5, volumetrics: true },
    high: { simRes: 768, particleSide: 256, shadowRes: 4096, reflectionScale: 0.75, volumetrics: true },
  }[tier];
  return { tier, mobile, dpr: Math.min(window.devicePixelRatio || 1, dprCap), ...table };
}
