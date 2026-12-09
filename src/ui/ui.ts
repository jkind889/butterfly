import type { Ctx, PresetName } from '../core/types';

interface Actions {
  setPreset(name: PresetName): void;
  setPaused(paused: boolean): void;
}

/** DOM chrome: preset switch, pause, hint, keyboard shortcuts. Kept deliberately small — the set is the page. */
export function initUI(ctx: Ctx, actions: Actions) {
  const chrome = document.getElementById('chrome')!;
  const hint = document.getElementById('hint')!;
  const pause = document.getElementById('pause') as HTMLButtonElement;
  const presetButtons = [...document.querySelectorAll<HTMLButtonElement>('.presets button')];

  const syncPreset = () => presetButtons.forEach((b) => b.setAttribute('aria-checked', String(b.dataset.preset === ctx.preset)));
  presetButtons.forEach((b) => b.addEventListener('click', () => { actions.setPreset(b.dataset.preset as PresetName); syncPreset(); }));
  syncPreset();

  const togglePause = () => {
    actions.setPaused(!ctx.clock.paused);
    pause.setAttribute('aria-pressed', String(ctx.clock.paused));
    pause.setAttribute('aria-label', ctx.clock.paused ? 'Resume motion' : 'Pause motion');
  };
  pause.addEventListener('click', togglePause);

  // the hint leaves once the visitor has touched the water a couple of times
  let touches = 0;
  ctx.canvas.addEventListener('pointerdown', () => { if (++touches >= 2) hint.classList.add('done'); });
  setTimeout(() => hint.classList.add('done'), 14000);

  window.addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const tag = (e.target as HTMLElement)?.tagName;
    if (e.key === ' ' && tag !== 'BUTTON') { e.preventDefault(); togglePause(); }
    else if (e.key === '1') { actions.setPreset('lilac'); syncPreset(); }
    else if (e.key === '2') { actions.setPreset('coral'); syncPreset(); }
    else if (e.key.toLowerCase() === 'h') chrome.classList.toggle('hidden');
    else if (e.key.toLowerCase() === 'k') {
      const a = Math.random() * Math.PI * 2;
      ctx.bus.emit('kick', { x: (Math.random() - 0.5) * 7, z: 2 + Math.random() * 7, dx: Math.cos(a), dz: Math.sin(a), speed: 8, power: 1 });
    }
  });
  if (new URLSearchParams(location.search).has('clean')) chrome.classList.add('hidden');
}
