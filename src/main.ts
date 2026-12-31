/**
 * Bootstrap and main loop: fixed 120 Hz physics with render
 * interpolation, adaptive quality, HUD wiring, PWA registration.
 */

import './style.css';
import { createWorld, loadJolt } from './physics/jolt';
import { Dummy } from './physics/dummy';
import {
  BrickWall,
  HAMMER_EQUIP_RANGE,
  HAMMER_SWING_RANGE,
  distanceToWallFace,
} from './physics/wall';
import { GameScene, SWING_DURATION, SWING_IMPACT_TIME } from './render/scene';
import { Controls } from './input/controls';
import { playThud, primeThudAudio } from './audio/thud';
import { applyServiceWorkerUpdate, registerServiceWorker } from './pwa/register';
import { type Vec3, vec, vLen, vSub } from './math';

const PHYSICS_DT = 1 / 120;
const MAX_FRAME_TIME = 0.1;

function element<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (!found) throw new Error(`Missing element #${id}`);
  return found as T;
}

async function main(): Promise<void> {
  const loading = element('loading');
  element('version').textContent = `v${__BUILD_VERSION__}`;
  const debug = new URLSearchParams(window.location.search).has('debug');
  const hint = element('hint');

  const updateToast = element<HTMLButtonElement>('update-toast');
  registerServiceWorker(() => {
    updateToast.hidden = false;
  });
  updateToast.addEventListener('click', () => {
    void applyServiceWorkerUpdate();
  });
  const coarsePointer = window.matchMedia('(pointer: coarse)').matches;
  if (coarsePointer) {
    hint.textContent = 'Drag a limb to lift the dummy. Drag empty space to look around.';
  }
  const crosshair = element('crosshair');
  const lockPrompt = element('lock-prompt');
  lockPrompt.hidden = coarsePointer;

  const jolt = await loadJolt();
  const world = createWorld(jolt);
  const dummy = new Dummy(world);
  const wall = new BrickWall(world);
  const scene = new GameScene(element('app'));
  scene.attachWall(wall);
  scene.setQuality(0);
  scene.setDebugWireframes(debug);

  // Sledgehammer state: equipped near the wall, one swing per click/tap
  // with a cooldown, damage applied at the animation's impact moment.
  let swingCooldown = 0;
  let pendingImpact: { timer: number; point: Vec3; reAim: boolean } | null = null;
  let cameraShake = 0;
  let wallHintShown = false;
  let equippedState = false; // hysteresis so the hammer doesn't flicker at range edge

  const help = element('help');
  const helpToggle = element<HTMLButtonElement>('help-toggle');
  const debugOverlay = element('debug');
  debugOverlay.hidden = !debug;

  const hammerEquipped = (): boolean => {
    const distance = distanceToWallFace(controls.position);
    equippedState = equippedState
      ? distance <= HAMMER_EQUIP_RANGE + 0.35
      : distance <= HAMMER_EQUIP_RANGE;
    return equippedState;
  };

  const controls = new Controls(scene.renderer.domElement, {
    pick: (x, y) => scene.pick(x, y),
    pickWall: (x, y) => scene.pickWall(x, y),
    hammerEquipped,
    onSwing: (point, reAim) => {
      if (swingCooldown > 0 || pendingImpact) return false;
      if (!hammerEquipped()) return false;
      if (vLen(vSub(point, controls.position)) > HAMMER_SWING_RANGE) return false;
      primeThudAudio(); // inside the click/tap gesture: unlocks audio
      swingCooldown = SWING_DURATION + 0.12;
      pendingImpact = { timer: SWING_IMPACT_TIME, point, reAim };
      scene.startHammerSwing();
      return true;
    },
    rayThrough: (x, y) => scene.rayThrough(x, y),
    cameraBasis: () => scene.cameraBasis(),
    onGrab: (segmentId, point) => {
      dummy.grab(segmentId, point);
      scene.setHighlight(segmentId);
    },
    onGrabTarget: (target) => dummy.setGrabTarget(target),
    onReleaseGrab: () => {
      dummy.releaseGrab();
      scene.setHighlight(null);
    },
    onHover: (segmentId) => {
      if (!controls.grabbing) scene.setHighlight(segmentId);
    },
    onReset: () => {
      dummy.reset();
      wall.reset();
      controls.resetCamera();
      pendingImpact = null;
    },
    onEscape: () => {
      help.hidden = true;
      helpToggle.setAttribute('aria-expanded', 'false');
    },
    onFirstInteraction: () => hint.classList.add('faded'),
    onPointerLockChange: (locked) => {
      crosshair.hidden = !locked;
      lockPrompt.hidden = locked || coarsePointer;
      if (locked) hint.classList.add('faded');
    },
  });
  window.setTimeout(() => hint.classList.add('faded'), 12000);

  element<HTMLButtonElement>('reset').addEventListener('click', () => {
    controls.releaseGrab();
    dummy.reset();
    wall.reset();
    controls.resetCamera();
    pendingImpact = null;
  });
  helpToggle.addEventListener('click', () => {
    help.hidden = !help.hidden;
    helpToggle.setAttribute('aria-expanded', String(!help.hidden));
  });
  const sensitivity = element<HTMLInputElement>('sensitivity');
  sensitivity.value = String(controls.sensitivity);
  sensitivity.addEventListener('input', () => {
    controls.setSensitivity(Number(sensitivity.value));
  });

  setupThumbstick(controls, () => hint.classList.add('faded'));
  window.addEventListener('resize', () => scene.resize());
  // iOS Safari: URL-bar show/hide and rotation resize the visual
  // viewport without always firing window resize, and orientationchange
  // fires before dimensions settle — re-check after a beat too.
  window.visualViewport?.addEventListener('resize', () => scene.resize());
  window.addEventListener('orientationchange', () => {
    scene.resize();
    window.setTimeout(() => scene.resize(), 150);
    window.setTimeout(() => scene.resize(), 450);
  });
  // iOS ignores user-scalable=no for pinch; without this a two-finger
  // camera gesture can page-zoom and leave the canvas under-filled.
  document.addEventListener('gesturestart', (event) => event.preventDefault());

  loading.remove();

  let lastTime = performance.now();
  let accumulator = 0;
  let physicsMs = 0;
  let frameTimeEma = 16;
  let qualityLevel = 0;
  let qualityTimer = 0;
  let upgradeTimer = 0;
  let qualityCeiling = 0; // never re-upgrade past a level that already failed
  let debugTimer = 0;
  let fpsFrames = 0;
  let fpsTime = 0;
  let fps = 0;

  const frame = (now: number): void => {
    requestAnimationFrame(frame);
    const frameSeconds = Math.min((now - lastTime) / 1000, MAX_FRAME_TIME);
    lastTime = now;
    frameTimeEma = frameTimeEma * 0.95 + frameSeconds * 1000 * 0.05;
    fpsFrames++;
    fpsTime += frameSeconds;
    if (fpsTime >= 0.5) {
      fps = Math.round(fpsFrames / fpsTime);
      fpsFrames = 0;
      fpsTime = 0;
    }

    // Adaptive quality: step down if frames are consistently slow,
    // step back up if there is headroom.
    qualityTimer += frameSeconds;
    if (qualityTimer > 2) {
      qualityTimer = 0;
      if (frameTimeEma > 21 && qualityLevel < 2) {
        qualityLevel++;
        qualityCeiling = qualityLevel;
        scene.setQuality(qualityLevel);
        upgradeTimer = 0;
      }
    }
    // Upgrade needs sustained headroom; 16.7 ms is a healthy 60 Hz frame,
    // so the threshold sits just above it with a long timer as hysteresis.
    if (qualityLevel > qualityCeiling && frameTimeEma < 17.2) {
      upgradeTimer += frameSeconds;
      if (upgradeTimer > 6) {
        upgradeTimer = 0;
        qualityLevel--;
        scene.setQuality(qualityLevel);
      }
    } else {
      upgradeTimer = 0;
    }

    controls.update(frameSeconds);
    // Camera transform first: impact re-pick raycasts through it.
    scene.camera.position.set(
      controls.position.x,
      controls.position.y,
      controls.position.z,
    );
    scene.camera.rotation.order = 'YXZ';
    scene.camera.rotation.y = controls.yaw;
    scene.camera.rotation.x = controls.pitch;

    // Hammer equip + swing impact + near-wall hint. Hands busy holding
    // a limb: hammer lowers until the grab is released.
    const equipped = hammerEquipped();
    scene.updateHammer(equipped && !controls.grabbing, frameSeconds);
    if (swingCooldown > 0) swingCooldown -= frameSeconds;
    if (pendingImpact) {
      pendingImpact.timer -= frameSeconds;
      if (pendingImpact.timer <= 0) {
        const { reAim } = pendingImpact;
        let { point } = pendingImpact;
        pendingImpact = null;
        // Re-validate at impact: the player may have backed away or
        // turned during the windup. Desktop re-picks the crosshair.
        if (reAim) {
          const repick = scene.pickWall(0, 0);
          if (repick) point = repick.point;
          else point = vec(0, -999, 0); // whiff: turned off the wall
        }
        if (
          equipped &&
          vLen(vSub(point, controls.position)) <= HAMMER_SWING_RANGE
        ) {
          const direction = vSub(point, controls.position);
          const result = wall.hit(point, direction);
          scene.spawnDust(point, result.freed > 0 ? 64 : 40);
          cameraShake = result.freed > 0 ? 1 : 0.55;
          playThud(Math.min(1, 0.35 + result.freed * 0.22));
        }
      }
    }
    if (equipped && !wallHintShown) {
      wallHintShown = true;
      hint.textContent = coarsePointer
        ? 'Tap the wall to swing the sledgehammer.'
        : 'Click the wall to swing the sledgehammer.';
      hint.classList.remove('faded');
      window.setTimeout(() => hint.classList.add('faded'), 5000);
    }

    if (cameraShake > 0.01) {
      const s = cameraShake * 0.012;
      scene.camera.rotation.y += (Math.random() - 0.5) * 2 * s;
      scene.camera.rotation.x += (Math.random() - 0.5) * 2 * s;
      cameraShake *= Math.exp(-9 * frameSeconds);
    }

    accumulator += frameSeconds;
    physicsMs = 0;
    while (accumulator >= PHYSICS_DT) {
      wall.beginStep();
      physicsMs += dummy.step(PHYSICS_DT);
      wall.endStep();
      accumulator -= PHYSICS_DT;
    }
    scene.update(dummy, wall, accumulator / PHYSICS_DT, frameSeconds);
    scene.render();

    if (debug) {
      debugTimer += frameSeconds;
      if (debugTimer > 0.25) {
        debugTimer = 0;
        const grabbed = dummy.grabbedSegment;
        debugOverlay.textContent = [
          `fps ${fps}  frame ${frameTimeEma.toFixed(1)} ms  quality ${qualityLevel}`,
          `physics ${physicsMs.toFixed(2)} ms/frame @120 Hz`,
          `bodies ${dummy.segments.length}  joints ${dummy.jointCount}  bricks ${wall.intactCount}/${wall.brickCount} intact`,
          `grabbed ${grabbed ?? '-'}  stretch ${dummy.grabStretch.toFixed(3)} m`,
          `camera ${controls.position.x.toFixed(2)}, ${controls.position.y.toFixed(2)}, ${controls.position.z.toFixed(2)}`,
        ].join('\n');
      }
    }
  };
  requestAnimationFrame(frame);
}

function setupThumbstick(controls: Controls, onFirstUse: () => void): void {
  const stick = element('thumbstick');
  const knob = element('thumbstick-knob');
  let activePointer: number | null = null;

  const update = (event: PointerEvent): void => {
    const rect = stick.getBoundingClientRect();
    const centerX = rect.left + rect.width / 2;
    const centerY = rect.top + rect.height / 2;
    let dx = (event.clientX - centerX) / (rect.width / 2);
    let dy = (event.clientY - centerY) / (rect.height / 2);
    const length = Math.hypot(dx, dy);
    if (length > 1) {
      dx /= length;
      dy /= length;
    }
    knob.style.transform = `translate(calc(-50% + ${dx * 34}px), calc(-50% + ${dy * 34}px))`;
    controls.stickVector = vec(dx, 0, -dy);
  };
  const end = (event: PointerEvent): void => {
    if (event.pointerId !== activePointer) return;
    activePointer = null;
    knob.style.transform = 'translate(-50%, -50%)';
    controls.stickVector = vec();
  };

  stick.addEventListener('pointerdown', (event) => {
    if (activePointer !== null) return;
    onFirstUse();
    activePointer = event.pointerId;
    stick.setPointerCapture(event.pointerId);
    update(event);
    event.preventDefault();
  });
  stick.addEventListener('pointermove', (event) => {
    if (event.pointerId === activePointer) update(event);
  });
  stick.addEventListener('pointerup', end);
  stick.addEventListener('pointercancel', end);
}

main().catch((error: unknown) => {
  console.error(error);
  const loading = document.getElementById('loading');
  if (loading) {
    loading.textContent =
      'Could not start the game. It needs WebGL2 and WebAssembly — ' +
      'try a current desktop browser or Safari on iPad.';
  }
});
