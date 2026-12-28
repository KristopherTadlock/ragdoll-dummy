/**
 * Bootstrap and main loop: fixed 120 Hz physics with render
 * interpolation, adaptive quality, HUD wiring, PWA registration.
 */

import './style.css';
import { createWorld, loadJolt } from './physics/jolt';
import { Dummy } from './physics/dummy';
import { GameScene } from './render/scene';
import { Controls } from './input/controls';
import { applyServiceWorkerUpdate, registerServiceWorker } from './pwa/register';
import { vec } from './math';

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
  const scene = new GameScene(element('app'));
  scene.setQuality(0);
  scene.setDebugWireframes(debug);

  const help = element('help');
  const helpToggle = element<HTMLButtonElement>('help-toggle');
  const debugOverlay = element('debug');
  debugOverlay.hidden = !debug;

  const controls = new Controls(scene.renderer.domElement, {
    pick: (x, y) => scene.pick(x, y),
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
    onReset: () => dummy.reset(),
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
  window.addEventListener('orientationchange', () => scene.resize());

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
    scene.camera.position.set(
      controls.position.x,
      controls.position.y,
      controls.position.z,
    );
    scene.camera.rotation.order = 'YXZ';
    scene.camera.rotation.y = controls.yaw;
    scene.camera.rotation.x = controls.pitch;

    accumulator += frameSeconds;
    physicsMs = 0;
    while (accumulator >= PHYSICS_DT) {
      physicsMs += dummy.step(PHYSICS_DT);
      accumulator -= PHYSICS_DT;
    }
    scene.update(dummy, accumulator / PHYSICS_DT);
    scene.render();

    if (debug) {
      debugTimer += frameSeconds;
      if (debugTimer > 0.25) {
        debugTimer = 0;
        const grabbed = dummy.grabbedSegment;
        debugOverlay.textContent = [
          `fps ${fps}  frame ${frameTimeEma.toFixed(1)} ms  quality ${qualityLevel}`,
          `physics ${physicsMs.toFixed(2)} ms/frame @120 Hz`,
          `bodies ${dummy.segments.length}  joints ${dummy.jointCount}`,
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
