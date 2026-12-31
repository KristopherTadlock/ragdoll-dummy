# Ragdoll Dummy — Design Document

Status: approved by Michael 2026-12-28; implementation in progress
Working title: Ragdoll Dummy (name not chosen)
Distribution: public open-source GitHub repo → GitHub Pages PWA (playable) + GitHub Release zip (versioned artifact)

## 1. Concept

A first-person 3D physics toy. The player is a disembodied camera in an empty
flat space with one wooden artist's mannequin. The dummy is a passive ragdoll:
a fully jointed skeleton with realistic segment masses and anatomical joint
limits, no motors, no balance, no animation. The player grabs any limb with
the mouse or a finger, lifts the dummy off the ground by that limb, drags it
around, and lets go. It falls, tumbles, and settles like a real jointed
wooden dummy would.

That single interaction — grab, lift, drop — is the whole game in v1. The
quality bar is entirely in how the body moves: weight, joint limits, and
contact behavior have to read as a real skeleton, not a bundle of loose
capsules.

### In scope (v1)

- One dummy, one empty flat ground plane, no props, no goals, no scoring.
- First-person camera with pan (look) and WASD movement on desktop;
  touch look + virtual thumbstick on iPad.
- Grab any body segment with mouse (desktop) or finger (iPad), lift, drag,
  throw, release.
- Anatomically limited joints and realistic per-segment mass (Section 5).
- Reset button/key to respawn the dummy standing.
- Runs from one URL on desktop and iPad; installable PWA, offline after
  first load. No App Store, no account, no backend.

### Out of scope (v1, possible later)

- Fingers, toes, clavicles, multi-vertebra spine (Section 5.4).
- Active ragdoll / pose motors, getting up, walking.
- Multiple dummies, props, weapons, environments.
- Sound (wood clatter on impact is the obvious first addition).
- Multiplayer, saved poses, pose sharing.

## 2. Distribution (decided)

- **Public, open-source GitHub repository.** License: MIT proposed for code;
  any future assets licensed separately and noted in the repo. To confirm.
- **Playable form: GitHub Pages.** Push to `main` → GitHub Actions builds,
  tests, and deploys the static site. One URL runs identically on desktop
  and iPad Safari; on iPad, Add to Home Screen installs it as a PWA.
- **Versioned form: GitHub Release.** Tagging `vX.Y.Z` runs the same build
  and attaches the identical `dist/` as a `.zip` plus a SHA-256 checksum.
  The zip is the archive/rollback artifact (and a future itch.io upload);
  it is not how the iPad runs the game, since iPadOS cannot serve a
  downloaded folder to Safari.
- Build must use relative asset paths (`base: './'`) so the same artifact
  works at a Pages project subpath, from the release zip behind any static
  server, and offline from the service-worker cache.
- Service worker caches the app shell and assets for offline play, with a
  version stamp in the build so a new deploy replaces the cache cleanly
  (stale-cache bugs are a named risk, Section 10).
- No backend, no analytics, no accounts. Settings (quality, sensitivity)
  persist in `localStorage` only.

## 3. Technology choice

### 3.1 Recommendation: Three.js + Jolt Physics (WASM), TypeScript, Vite

- **Three.js** renders (WebGL2 baseline; WebGPU is not required and not
  used in v1). The scene is one dummy and a plane, so rendering is trivial;
  what matters is bundle size and control over input/camera, where a
  code-first stack beats an editor engine.
- **Jolt Physics** via its official JavaScript/WASM build (`jolt-physics`)
  simulates. This is the load-bearing choice, and the reason is joint
  limits: Jolt has `SwingTwistConstraint` and `SixDOFConstraint` with
  pyramid swing limits, which express anatomical ranges (asymmetric
  flexion/extension, twist limits) natively, plus hinge constraints with
  limits, linear-cast CCD for fast limbs, and first-class ragdoll support
  (`Skeleton`, `RagdollSettings`, `Ragdoll`). It is MIT-licensed.
- **TypeScript + Vite** for the app and build; **Vitest** for unit/headless
  physics tests; **Playwright** for browser smoke tests.

### 3.2 Alternatives considered

- **Rapier** (`@dimforge/rapier3d-compat`): excellent engine, easier API,
  but its JavaScript spherical joint exposes no angular limits or motors,
  so shoulder/hip/neck cone limits would be hand-rolled torque impulses
  every substep. That is exactly the part of this game that must feel
  right, so Rapier is the fallback, not the default.
- **Godot 4** (Jolt is its default 3D physics engine in current versions,
  and its web export is single-threaded WebGL2): viable, and better if we
  later want an editor-driven scene/asset pipeline. Costs: a much larger
  web download, GDScript, and less direct control over pointer/touch grab
  mechanics and the PWA shell. Revisit only if the concept grows beyond
  one dummy in an empty space.
- **cannon-es**: pure JS and simple, but no CCD and only circular cone
  limits; rejected for a game whose core is joint quality.

### 3.3 Phase-0 spike gate

Before committing, a throwaway spike must prove on the actual target:
Jolt WASM loads in iPad Safari from a Pages-style static host, a 15-body
jointed dummy falls and settles without jitter or explosion, and a
spring-grab can lift it by one wrist. If Jolt's JS bindings prove
unworkable (manual memory management is the known sharp edge), fall back
to Rapier with custom limit torques and re-review this document.

## 4. Scene and presentation

- Empty flat ground: a large plane with a subtle grid/checker fade so
  motion and height are readable, soft shadow under the dummy, gradient
  sky, light fog. Nothing else. "Empty" is the brief; the grid exists only
  so the eye can judge the fall.
- The dummy looks like a wooden artist's mannequin: turned-wood segments
  (tapered capsules/ellipsoids), visible ball joints at shoulders/hips,
  egg-shaped head with no face, procedural wood-grain texture generated at
  build or load time (no external asset downloads in v1). Visual meshes
  are built from the same segment definition table as the physics bodies
  (Section 5), so what you see is what collides.
- Lighting: one directional light with shadows, hemisphere fill, ACES tone
  mapping. Pixel ratio capped (≤2 desktop, ≤1.5–2 iPad, adaptive quality
  drop if frame time regresses).
- HUD: minimal. Controls hint that fades, a Reset button, and a grab
  highlight (segment tint + marker at the grab point + faint line to the
  target point while held). A `?debug` flag shows FPS, physics step time,
  body/joint counts, and collider wireframes.

## 5. The dummy: skeleton, mass, joints

### 5.1 Segment model

15 rigid bodies, 14 joints. Reference body: 1.75 m, 70 kg. Segment mass
fractions follow the standard Dempster/Winter biomechanics table (head and
neck 8.1%, trunk 49.7%, upper arm 2.8%, forearm 1.6%, hand 0.6%, thigh
10.0%, shank 4.65%, foot 1.45% per side); the trunk is split into pelvis
and chest so the spine can bend. Lengths are fractions of height from the
same tradition. These numbers live in one data table (`skeleton.ts`) that
drives physics bodies, colliders, visual meshes, and tests — there is no
second copy to drift.

| Segment | Count | Length (m) | Mass each (kg) | Collider |
| --- | ---: | ---: | ---: | --- |
| Head + neck | 1 | 0.30 | 5.7 | Sphere/ellipsoid |
| Chest (upper trunk) | 1 | 0.35 | 23.5 | Rounded box / tapered capsule |
| Pelvis (lower trunk) | 1 | 0.20 | 11.2 | Rounded box |
| Upper arm | 2 | 0.33 | 2.0 | Tapered capsule |
| Forearm | 2 | 0.26 | 1.1 | Tapered capsule |
| Hand | 2 | 0.19 | 0.4 | Rounded box |
| Thigh | 2 | 0.43 | 7.0 | Tapered capsule |
| Shank | 2 | 0.43 | 3.3 | Tapered capsule |
| Foot | 2 | 0.27 (long) | 1.0 | Rounded box |

Total: 70 kg. Centers of mass sit at the biomechanics-table fraction along
each segment (roughly 43–50% from the proximal joint), not at the
geometric center, and inertia comes from the collider shape and mass.
Masses are exact inputs to the physics bodies, never density-derived
surprises.

### 5.2 Joints and anatomical limits

Limits below are normal adult range-of-motion values, deliberately a few
degrees inside textbook maxima so the dummy reads as wooden-stiff rather
than hypermobile. They are tuning starting points, verified by the drop
tests in Section 9, not medical claims.

| Joint | Type | Limits (starting values) |
| --- | --- | --- |
| Neck (chest→head) | Swing-twist / SixDOF pyramid | Flex 40°, extend 40°, lateral 35°, twist ±60° |
| Lumbar spine (pelvis→chest) | Swing-twist / SixDOF pyramid | Flex 50°, extend 25°, lateral 25°, twist ±25° |
| Shoulder | Swing-twist / SixDOF pyramid | Flex 170°, extend 50°, abduct 170°, adduct 30°, twist ±80° |
| Elbow + forearm rotation | SixDOF (flexion + twist free, rest locked) | Flex 0–145°, pronation/supination ±75°, no hyperextension |
| Wrist | Swing-twist / SixDOF pyramid | Flex 70°, extend 60°, deviation ±25°, twist locked |
| Hip | Swing-twist / SixDOF pyramid | Flex 115°, extend 25°, abduct 40°, adduct 25°, twist ±40° |
| Knee | Hinge | Flex 0–135°, no hyperextension, no lateral bend |
| Ankle | Swing-twist / SixDOF pyramid | Dorsiflex 18°, plantarflex 45°, inversion/eversion ±20° |

Implementation notes:

- Asymmetric ranges (shoulder, hip, spine, neck) need pyramid swing
  limits or offset constraint frames; a symmetric cone centered on the
  rest pose will let knees/elbows-equivalent errors creep into the ball
  joints. Constraint frame axes are defined per joint in the skeleton
  table, in anatomical terms (flexion axis, twist axis), and unit-tested
  for sign errors — a flipped axis is the most likely bug in this project.
- Soft limits with damping at the stops, so limbs arrive at full extension
  with a wooden "clack" of deceleration rather than a hard solver snap.
- Small passive joint damping everywhere; no motors, no pose holding. The
  dummy is dead weight. That is the toy.
- Self-collision: adjacent segments never collide with each other;
  non-adjacent segments do (forearm vs thigh, hand vs chest, leg vs leg),
  via collision groups. If non-adjacent self-collision causes resting
  jitter that tuning cannot fix, the fallback is self-collision off except
  against chest/pelvis, and that change gets recorded here.

### 5.3 Spawn and reset

The dummy spawns standing in a relaxed A-pose, feet just above the ground,
and immediately collapses under its own weight — there is no balance
controller. Reset (R key / on-screen button) respawns it the same way.
Watching it crumple from standing is part of the fun and the first physics
test.

### 5.4 Deliberately simplified

Fingers/toes are part of the hand/foot bodies. Clavicles and scapulae are
part of the chest. The spine is one lumbar joint plus the neck. A
"fully rigged" v1 means every major joint a person uses to tumble, with
correct mass — not 206 bones. The skeleton table is data-driven so adding
segments later (neck split, clavicles, toes) is a table edit plus limit
tuning, not a rewrite.

## 6. Grabbing: the core interaction

- **Pick:** raycast from the pointer (mouse or touch) against the dummy's
  physics bodies. The first segment hit is grabbed at the exact hit point,
  not its center — grabbing a wrist and grabbing a forearm must feel
  different.
- **Hold:** the grab is a critically damped spring (PD controller) between
  the grab point on the body and a target point in space, applied as a
  force at that point every physics substep. The body is never teleported
  and never made kinematic; joints, weight, and collisions keep working
  while held, so lifting by one hand dangles the whole 70 kg from that
  arm. Force is capped (starting point ~2,500 N, about 3.5× body weight)
  so a fast drag stretches and swings the dummy instead of exploding the
  solver, and the target point is smoothed and speed-limited.
- **Drag plane:** the target moves in the vertical plane through the grab
  point facing the camera, so moving the pointer up lifts the dummy off
  the ground — the core verb. Mouse wheel (or a second finger's vertical
  drag on iPad) pushes/pulls the target along the camera axis for depth.
- **Release:** letting go preserves the body's velocity, including throw
  velocity from a fast drag. No velocity is added or removed at release.
- **Feedback:** grabbed segment highlights, a marker shows the grab point,
  and the spring line shows stretch, so the player can feel the force cap
  engage instead of wondering why the dummy lags.

## 7. Camera and controls

First-person camera at 1.7 m eye height. The design problem is that the
mouse must both pan the camera and grab limbs; the scheme below keeps
those from fighting. This is the main open UX decision (Section 11).

### Desktop (mouse + keyboard)

- **WASD** move relative to facing, **Q/E** or **Space/Ctrl** down/up,
  **Shift** faster. Movement is a free camera, no collision with the dummy.
- **Click** captures the mouse (pointer lock); mouse movement pans the
  camera (yaw/pitch). **Esc** releases the mouse.
- **Hold left-click** grabs the limb under the crosshair; the grab target
  rides the crosshair ray, so looking up lifts the dummy, wheel pushes/
  pulls it, release drops/throws.
- **R** reset dummy.
- Revised 2026-12-28 after first play: the original right-drag-pan +
  cursor-grab scheme did not hold the mouse, so pointer lock became the
  primary desktop scheme (the Section 11 alternative).

### iPad (touch)

- **One finger on a limb** grabs and drags it (same spring, same plane).
- **One finger on empty space** drags to pan the camera.
- **Second finger vertical drag while grabbing** adjusts grab depth;
  **pinch** dollies the camera when not grabbing.
- **Virtual thumbstick** (lower-left) moves the camera; Reset is an
  on-screen button. Touch targets and HUD respect safe-area insets and
  both orientations.
- Multi-touch is tracked per pointer ID; a second grab is not supported
  in v1 (one hand on the dummy at a time, same as mouse).

## 8. Simulation and rendering loop

- Fixed physics timestep (60 Hz with 2 substeps as the starting point;
  120 Hz single-step is the alternative to benchmark in the spike),
  accumulator with a max-frame clamp so a backgrounded tab does not
  fast-forward the dummy through the floor. Render interpolation between
  physics states.
- Gravity −9.81 m/s². Ground friction high enough that feet plant and the
  body piles instead of skating; restitution near zero (wood on ground
  does not bounce). Linear/angular damping small and explicit, tuned so a
  dropped dummy settles in a few seconds and can sleep.
- CCD (Jolt linear-cast motion quality) on all dummy bodies: a thrown
  hand or foot must not tunnel through the ground plane.
- Solver iterations and constraint priorities tuned for stiff joint limits
  under load (lifting 70 kg by one wrist is the worst case) within the
  frame budget; the spike measures this on iPad, not just desktop.
- Performance targets (to verify, not promises): 60 fps on a recent iPad
  and desktop, physics under ~2 ms/frame, initial download under ~5 MB
  compressed, interactive within a few seconds on broadband.

## 9. Architecture and testing

### 9.1 Repo layout (proposed)

```text
ragdoll-dummy/
  docs/DESIGN.md          this document
  src/
    main.ts               bootstrap, loop
    skeleton.ts           segment/joint/mass/limit table (single source of truth)
    physics/              Jolt wrapper: world, bodies, constraints, grab spring
    render/               Three.js scene, dummy meshes, wood material, HUD
    input/                pointer/touch/keyboard, camera controller, grab controller
    pwa/                  manifest, service worker registration
  tests/                  unit + headless physics tests
  .github/workflows/      build/test/deploy Pages; release on tag
  index.html
```

The Jolt wrapper is the only module that touches the WASM bindings'
manual memory management; everything above it speaks in plain TypeScript
types. If the fallback to Rapier ever happens, it happens behind that
boundary.

### 9.2 Verification (per Michael's standing preference: verify, don't assert)

- **Unit:** skeleton table integrity — masses sum to total, lengths and
  joint frames are consistent, every joint's axes are orthonormal.
- **Headless physics (Node, same Jolt WASM):**
  - Drop test: dummy falls from standing, settles, no NaN, no body below
    ground, joint angles within limits (plus small solver tolerance),
    total energy decays.
  - Lift test: grab spring on one wrist raises the whole dummy clear of
    the ground and holds it; release drops it; joints stay in limits
    under load.
  - Throw test: fast drag + release produces no tunneling, no explosion.
- **Browser smoke (Playwright):** page loads, canvas renders, dummy
  present, simulated drag lifts a limb; desktop and iPad viewports.
- **Manual device checklist:** real iPad Safari — install to home screen,
  offline relaunch, touch grab/pan/thumbstick, rotation, performance.
  Emulator results do not substitute for this.
- CI runs unit + headless physics + build on every push; Pages deploys
  only from green `main`.

## 10. Risks and mitigations

- **Jolt JS binding ergonomics / memory leaks.** Mitigated by the wrapper
  boundary and the phase-0 spike gate with a named fallback (Rapier).
- **Joint limit sign/axis errors** (elbow bending backward is the classic).
  Mitigated by anatomical axis definitions in one table, headless limit
  tests, and visual debug axes.
- **Grab instability** (spring too stiff → oscillation/explosion; too soft
  → cannot lift). Mitigated by PD tuning against the lift test, force cap,
  target smoothing; expose tuning constants in `?debug` during development.
- **Self-collision jitter** at rest. Mitigated by adjacent-pair filtering
  and the documented fallback in Section 5.2.
- **iPad Safari WASM/memory limits.** Small scene and bundle, capped pixel
  ratio, no threads/SharedArrayBuffer requirement (GitHub Pages cannot
  set COOP/COEP headers, so the build must not need them).
- **Stale PWA cache after deploy.** Version-stamped cache names, update
  prompt on new version, tested by deploying twice in the spike.

## 11. Open questions for Michael

1. **Camera scheme:** right-drag to pan + left-drag to grab (proposed), or
   pointer-lock FPS look with center-crosshair grab as the primary mode?
2. **Name and license:** working title "Ragdoll Dummy"; MIT license OK?
3. **Dummy specifics:** 1.75 m / 70 kg wooden mannequin as specified, or a
   different build (heavier, taller, different proportions)?
4. **Spawn:** standing-then-collapse on load/reset (proposed), or start
   already lying on the ground?
5. **Sound in v1** (procedural wood clatter on impacts), or strictly
   silent until the physics feels right?

## 12. Milestones

0. **Spike:** Jolt + Three.js page, 15-body dummy drops and settles,
   wrist-grab lifts it, deployed to a test Pages URL, checked on iPad.
   Go/no-go on Jolt vs Rapier fallback.
1. **Skeleton:** full segment/joint/mass table, anatomical limits,
   self-collision filtering, headless drop/lift tests green.
2. **Interaction:** camera + WASD, mouse grab/drag/throw, touch grab/pan/
   thumbstick, reset, HUD hints.
3. **Presentation:** wooden mannequin meshes/material, ground, lighting,
   shadows, grab feedback, quality scaling.
4. **Ship:** PWA manifest/service worker/offline, Actions CI + Pages
   deploy, first tagged Release zip, README with controls and a play link.

## 13. Brick wall + sledgehammer (added 2026-12-31, Michael's request)

A destructible brick wall stands behind the dummy (front face z ≈ -3.09,
4.8 m wide × 2.6 m tall, staggered courses with half bricks at the edges
of offset rows, ~162 bricks). Walking within 3 m of the wall face equips
a first-person sledgehammer viewmodel (slides in lower-right, idle sway);
leaving range lowers it.

- **Bricks** are individual Jolt bodies with matching meshes (procedural
  texture, per-brick tint). Intact bricks are asleep-dynamic — mortared, perfectly
  stable, zero solver cost — and the dummy collides with them. Freed
  bricks become Dynamic with an impulse away from the player.
- **Damage:** a hit damages intact bricks within 0.7 m of the impact
  point with distance falloff (70 at center → 0 at the rim, pure function
  `damageFalloff`). Two solid hits break the struck brick; neighbors
  darken/crack-tint as health drops, so the wall visibly deteriorates
  before it breaks. At zero health a brick breaks free.
- **Support cascade:** each brick has a support score (bottom course 1;
  otherwise width-fraction resting on intact bricks below × best
  supporter's score). Below 0.25 a brick comes loose and falls. Losing
  one of two staggered supports keeps ~0.47 (stays mortared), but
  arching/cantilevering over a wide hole decays ~half per course, so
  holes eat upward without one missing brick avalanching the wall.
- **Swing:** desktop click with the crosshair on the wall while equipped
  (a limb nearer than the wall still grabs — the dummy stays grabbable
  at the wall). iPad: a quick tap (≤350 ms, ≤14 px movement) on the wall
  swings; dragging from the wall pans like empty space, and a second
  finger still starts a pinch. One swing per click/tap, ~0.54 s cooldown,
  damage lands at the animation's impact moment (~0.2 s) after
  re-validating range/aim. Dust burst, small camera shake, synthesized
  WebAudio thud (no assets).
- **Reset** (R / button) rebuilds the wall pristine by teleporting the
  existing bodies back and restoring health — same body-reuse pattern as
  the dummy reset, no per-reset heap leak.
- World body/pair/contact caps raised (512 / 4096 / 4096) for the bricks.
