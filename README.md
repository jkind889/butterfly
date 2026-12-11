# Imago

An interactive, real-time reconstruction of the set from LOONA's "Butterfly" music video — the lilac rotunda with
its ring canopy and open oculus, standing among basalt in a flooded stage. The page is the set: no performers, no
choreography, no audio. You can kick the water.

Three.js (WebGL 2), TypeScript, Vite. Everything is procedural; there are no downloaded models or textures.

## Run

```sh
npm install
npm run dev        # http://127.0.0.1:5180
npm run build      # static site in dist/ (relative paths; host anywhere)
```

Needs WebGL 2 with float render targets. `?q=low|mid|high` forces a quality tier, `?preset=coral` starts in the
afterglow light, `?fixed` turns off adaptive resolution.

## Using it

| Input | What happens |
| --- | --- |
| Move the pointer across the water | A hand trailing through it: wake, and a curl of spray once you move fast |
| Press and drag, or flick | A kick: a sheet of water thrown along the gesture, landing in a line of splashes |
| Click / tap without moving | A stomp: crown and ring wave |
| Hold before releasing | Winds up a harder hit |
| Scroll / pinch | Dolly in toward the rotunda (the opening frame is the widest view) |
| Right-drag / two fingers | Look around |
| `1` `2` | Daylight / afterglow |
| `K` | Random full-strength kick |
| `Space` · `H` | Pause · hide the interface |

## As a Mac wallpaper

`wallpaper/` wraps the built site in a small native app that draws it behind the desktop icons, in place of the
wallpaper. Needs the Xcode command line tools.

```sh
npm run wallpaper              # builds wallpaper/build/Imago.app
npm run wallpaper -- --install # …and copies it to /Applications
```

Open Imago and the scene replaces the wallpaper on the main display; quit it and the normal wallpaper is back. Wherever
bare desktop is under the pointer, moving trails through the water, a click stomps and a press-drag kicks. The wave icon
in the menu bar has the light (or follow Light / Dark Mode), detail, frame rate, pause, open at login and quit.

It stops drawing when the desktop is completely covered, the display sleeps or the screen is locked, and runs at 30 fps
when idle or on battery (60 fps while you are playing with it on mains power). It is still a 3D scene drawn continuously,
so it uses more power than a still image.

## How it works

- **Set** (`src/set`) — the rotunda's three stepped tiers with real window openings, the stepped ring canopy, the
  curved arcade with gold reveals, pier, column, stage and columnar basalt, all generated in code from
  `src/core/layout.ts` (about 160k triangles in 6 draw calls).
- **Light** (`src/light`) — sky dome, one shadow-casting sun, two presets blended over 2.5 s, volumetric shafts
  raymarched through the sun's shadow map, bloom, tone mapping and grade. `enhanceMaterial` (`src/core/materialFx.ts`)
  adds light bounced off the simulated water, and a wet band at the waterline, to every solid surface.
- **Water** (`src/water`) — shallow-water equations on a staggered GPU grid over the real floor depths (a 7 cm film
  on the stage, about 0.9 m in the pool), with solid boundaries, foam advection and a dispersive ripple layer; the
  surface combines a planar reflection, refraction of the floor, caustics and sun glitter. It runs at real gravity:
  a wave crosses the stage film at about 1 m/s and the pool at about 2.7 m/s. Reflection on the film is capped so
  the stone floor stays visible beneath it.
- **Splash** (`src/splash`) — up to 65k GPU particles thrown as coherent sheets that tear into beads and mist,
  colliding with the water, floor and solids; rendered as a smoothed screen-space fluid surface. Everything that
  lands hands its volume and momentum back to the water simulation.
- **Cloth** (`src/cloth`) — a position-based cloth pinned to rings on a wall-mounted rail, driven by wind and by the
  air from nearby kicks, with its hem dragging in the water.

`CLAUDE.md` documents the module contracts, frame flow and the screenshot harness (`scripts/shot.mjs`).

## Honest limits

This is a real-time approximation, not a volumetric fluid solver: the water is a height field plus particles, and
the two are coupled by hand-tuned gains. Proportions are estimated from a single wide still of the video, not
surveyed. The stage is under a thin film of water throughout (following the behind-the-scenes footage) where the finished
video shows a dry pale floor. Measured cost is about 9.7 ms per frame at 1600×900 on an Apple M3 at high quality and about
7.3 ms at low quality.

Fonts: Cormorant Garamond and Manrope, both under the SIL Open Font License (`public/fonts`).
