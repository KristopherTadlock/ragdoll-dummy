# Ragdoll Dummy

A first-person 3D physics toy for desktop and iPad. You are a camera in an
empty flat space with one wooden artist's mannequin: a passive ragdoll with
a fully jointed skeleton, realistic per-segment mass (70 kg total), and
anatomical joint limits. Grab a limb, lift the dummy off the ground by it,
drag it around, let go, and watch it fall. Behind the dummy stands a brick
wall: walk up to it and a sledgehammer appears in your hands — swing at the
wall and it cracks, deteriorates, and breaks apart brick by brick.

**Play:** https://kristophertadlock.github.io/ragdoll-dummy/

On iPad, open the link in Safari and use **Add to Home Screen** — it
installs as a PWA and works offline after the first load. No App Store, no
account, no backend. The same build is attached to each
[GitHub Release](https://github.com/KristopherTadlock/ragdoll-dummy/releases)
as a zip if you want to serve it yourself.

## Controls

### Desktop (mouse + keyboard)

| Input | Action |
| --- | --- |
| Click | Capture the mouse (pointer lock) |
| Mouse | Pan camera (look around) |
| Hold left-click on a limb | Grab it; look up to lift, release to drop or throw |
| Click the brick wall (near it) | Swing the sledgehammer; repeated hits break the wall apart |
| Mouse wheel while grabbing | Push/pull the dummy |
| W A S D | Move |
| Q / E (or Ctrl / Space) | Move down / up |
| Shift | Move faster |
| R | Reset the dummy and rebuild the wall |
| Esc | Release the mouse |

### iPad (touch)

| Input | Action |
| --- | --- |
| One finger on a limb | Grab and drag it |
| One finger on empty space | Pan camera |
| Tap the brick wall (near it) | Swing the sledgehammer (dragging from the wall still pans) |
| Second finger vertical drag while grabbing | Adjust grab depth |
| Pinch (not grabbing) | Dolly camera |
| Virtual thumbstick (lower left) | Move |
| Reset button | Respawn the dummy and rebuild the wall |

Add `?debug` to the URL for FPS, physics step time, body/joint counts, and
collider wireframes.

## How it works

- **Three.js** renders (WebGL2); **Jolt Physics** (WASM, single-threaded,
  no SharedArrayBuffer) simulates. Jolt's SixDOF constraints with pyramid
  swing limits express the anatomical joint ranges directly.
- The skeleton is one data table (`src/skeleton.ts`): 15 bodies, 14 joints,
  segment masses from the Dempster/Winter biomechanics table, joint limits
  from normal adult range-of-motion values. Physics bodies, colliders, and
  the wooden meshes are all built from that table.
- Grabbing ties the exact point you clicked to a moving anchor with a
  springy constraint — the limb is never teleported or made kinematic,
  so lifting by one wrist dangles the full 70 kg from that arm.
- Fixed 120 Hz physics timestep with render interpolation; CCD
  (linear-cast) on every dummy body so thrown limbs don't tunnel.
- The wall is ~160 individual brick bodies (`src/physics/wall.ts`), mortared
  (static) until hammer damage frees them; a support-score cascade drops
  bricks left over a hole. Hammer thud and dust are synthesized/procedural —
  still no audio or texture assets.

See [docs/DESIGN.md](docs/DESIGN.md) for the full design.

## Development

Requires Node `^22.12.0 || ^24.0.0 || >=26.0.0` (see `engines` in `package.json`).
Playing requires a modern browser with WebGL2 + WebAssembly (Safari 16.4+
on iPad).

```sh
npm install
npm run dev        # Vite dev server
npm test           # Vitest: skeleton unit tests + headless Jolt physics tests
npm run typecheck  # tsc --noEmit
npm run build      # typecheck + production build into dist/
npm run preview    # serve the production build
```

One-time setup: enable GitHub Pages with source "GitHub Actions"
(Settings → Pages) before the first deploy; the workflow token cannot
create the Pages site itself. After that, pushing to `main` runs CI and
deploys to GitHub Pages. Tagging `vX.Y.Z`
publishes a GitHub Release with the same build as a zip plus a SHA-256
checksum.

## License

MIT — see [LICENSE](LICENSE).
