# Imago

An interactive, real-time reconstruction of the set from LOONA's "Butterfly" music video: a lilac rotunda with a huge
ring canopy and open oculus, standing among dark rocks in shallow water. The page *is* the set — no performers, no
choreography, no audio. Three.js (WebGL 2) + TypeScript + Vite. Everything is procedural; no downloaded models.

## What "good" means here

The person this is for has rejected timid work three times. Their notes, in their words and order:

1. "Mimic the set … particularly the water floor **down to the physics**, and the **ruins-like feeling** of the set, as
   well as the **lighting** of the YouTube video. Keep everything as faithful to the reference as possible."
2. "Push this a lot further … water ripples **more exaggerated**, lighting **more dramatic and more reflected on the
   water**." (They felt the wide reference still had been disregarded.)
3. "Why are you just creating ripples when the whole point was to make the physics more exaggerated? Think of
   **kicking water, splashing water with your hands** — it's not like dropping a dime in a pool." Also: a curtain was
   floating, attached to nothing.
4. "The ruins should be the **focal point** of the site" (no zooming out past the composition), and the fabric must
   **move**, not sit there as a static asset.

So: fidelity to the reference frame first, then drama. Conservative, tasteful-but-flat output is the failure mode.
When in doubt, push the effect until it is obviously there in a screenshot at the hero camera, then pull back 15%.

## References (git-ignored, in `.reference/`) — open them, don't work from memory

- `set-wide-lilac.png` — **the** frame. The hero camera must read as this shot: canopy ring + oculus, two stepped
  galleries of windows, blind arcade with thin gold arch trim below, curved arcade with gold reveals on the left,
  square pier front-left, fat smooth column front-right, dark blue-grey fractured rock on both flanks, sheer white
  curtain on the left, pale glossy floor, saturated clear blue sky, hard sun from the upper left throwing window-shaped
  patches on the right interior wall and long stripes across the floor.
- `youtube-board-3/6/9/12.jpg` — storyboard grids from the video. They show the interior up close, the white drapes,
  and the second lighting state: coral/peach sky, pink-magenta walls, glowing orange floor, heavy warm haze.
- `tiktok.jpg`, `tiktok-motion.webp` — behind-the-scenes monitor: the stage is flooded ankle-deep; feet kick up
  sheets and beads of water; the surface is a broken mirror of teal, violet and gold light.

## Layout of the code

```
src/core/      shared spine — contracts everyone builds against
  layout.ts      where everything is (metres), bathymetry, solid footprints, hero camera
  types.ts       Ctx, Module, SharedUniforms, WaterAPI, SplashAPI, Effect, layers
  pipeline.ts    frame flow + FullscreenPass + makeTarget
  glsl.ts        NOISE_GLSL, FLOOR_GLSL, WATER_GLSL, DEPTH_GLSL, FULLSCREEN_VERT
  shadow.ts      sunShadow() for custom shaders
  materialFx.ts  enhanceMaterial(): hook that makes world materials react to the water/atmosphere
  rig.ts         camera (hero frame is the widest view; scroll dollies in; pointer parallax)
src/light/     sky, sun, presets, shadows, volumetric light, bloom, grade
src/set/       architecture + rocks
src/water/     simulated shallow water + surface shading
src/splash/    airborne water (particles, fluid rendering) + pointer interaction
src/cloth/     simulated curtains
src/ui/        HTML chrome
scripts/shot.mjs   screenshot + automation harness
```

Each `src/<module>/index.ts` default-exports a factory returning a `Module` (`init`, `update`, `prePass`, `resize`).
`main.ts` loads them in order light → set → water → splash → cloth; a module that throws is disabled, not fatal.

### Frame flow (pipeline.ts)

1. `module.prePass()` — offscreen work (planar reflection, sims that render).
2. World pass: `LAYER_WORLD` → `pipeline.opaque` (linear HDR + depth), exposed as `ctx.u.sceneColor` / `sceneDepth`.
3. Copy into `pipeline.main`, then the water pass (`LAYER_WATER`) draws on top (it may sample `sceneColor`/`sceneDepth`).
4. Post effects by ascending `order`: 100 splash composite · 200 volumetric light · 300 bloom · 1000 `output`.
   Effects read `input`, write `output` (null = canvas). `pipeline.main.depthTexture` is depth including water.

Render targets are linear HDR half-float. The renderer does no tone mapping; the `output` effect does.

### Conventions

- Metres, +Y up, rotunda at the origin, open front toward +Z. Polar angle `a` is measured from −Z toward +X
  (`layout.polar`). Stage top is y = 0; water rests at `WATER_LEVEL`.
- Shared uniforms (`ctx.u.*`) are single objects shared by reference. Put them straight into a material's `uniforms`.
  Owners write, everyone else reads. Colours are linear and already include intensity.
- Lights must `layers.enableAll()`.
- Quality tiers come from `ctx.quality` (`?q=low|mid|high`). Scale grid sizes and sample counts from it.
- `ctx.reducedMotion`: keep the scene alive but calm (no camera drift, gentler ambient motion).
- No new npm dependencies without a strong reason; `three/examples/jsm/*` is fine.
- three.js is r187. Its internals change between releases — read `node_modules/three/src` rather than trusting memory
  (shadow-map encoding, render-target options, shader chunk names).

## Looking at your work

You cannot judge this project from code. Render it and look.

```sh
node scripts/shot.mjs --clean --out .shots/hero.png                      # hero frame
node scripts/shot.mjs --clean --preset coral --out .shots/coral.png
node scripts/shot.mjs --clean --cam "3,1.4,14, 0,1.2,4, 40" --out .shots/close.png
node scripts/shot.mjs --clean --kick "0,6,0.2,-1,8,1" --frames 6 --every 0.12 --out .shots/kick.png
node scripts/shot.mjs --bench --out .shots/x.png                         # adds msPerFrame
npm run typecheck
```

The harness starts its own server, runs headless Chrome on the real GPU, and prints JSON (`errors`, `failed`, `fps`).
Open the PNGs and compare against `.reference/` side by side. `--off a,b` disables modules to isolate yours.
`window.__imago` (see `main.ts`) exposes `kick`, `cam`, `dolly`, `advance`, `bench`, `setPreset`, `ctx`.

Budget: the whole frame must stay under ~11 ms on an Apple M3 at 1600×900, `q=high` (`--bench`), and be usable on a
phone at `q=low`.

## Wallpaper app (`wallpaper/`)

`wallpaper/build.sh` (`npm run wallpaper`, `-- --install` to copy to /Applications) builds `dist/` and wraps it in
`Imago.app`: one Swift file (`wallpaper/Sources/main.swift`), compiled with `swiftc`, no Xcode project.

- A borderless window at desktop level (below the Finder's icon window) hosts a WKWebView that loads
  `imago://app/index.html?wallpaper&q=…&dpr=…&preset=…&fps=…` from `Resources/site` through a URL scheme handler.
- The window ignores mouse events. The app polls the global pointer at 60 Hz and, when the topmost window under it is at
  a desktop layer, forwards it with `__imago.pointer(type, x, y, buttons)` (synthetic pointer events on the canvas).
- The page side is in `src/main.ts`: `?wallpaper` hides the interface; `__imago.setFps(n)` caps the frame rate;
  `__imago.setActive(false)` stops drawing. Keep these three working when changing the main loop.
- Debugging from a shell: `Imago.app/Contents/MacOS/Imago --force --snapshot out.png --after 8 --gesture --exit` prints
  stats and a hit-test map; `--offline <prefix>` steps the page by hand and reads the canvas back (works with the
  screen locked, when a web view draws nothing).
