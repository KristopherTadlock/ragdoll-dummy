/**
 * Three.js presentation: wooden mannequin meshes built from the same
 * skeleton table as the physics bodies, ground, lighting, grab feedback.
 */

import * as THREE from 'three';
import { type Vec3, qSlerp, vLerp } from '../math';
import {
  JOINTS,
  SEGMENTS,
  type SegmentDef,
  type SegmentId,
  segmentById,
  segmentCom,
  segmentLength,
  segmentSpawnQuat,
  shapeOffsetLocal,
} from '../skeleton';
import { qConj, qRotate, vSub } from '../math';
import type { Dummy } from '../physics/dummy';
import {
  WALL,
  brickRandom,
  wallLayout,
  type BrickWall,
} from '../physics/wall';

function woodTexture(): THREE.Texture {
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#c89b62';
  ctx.fillRect(0, 0, size, size);
  // Procedural grain: long wavy streaks along V.
  for (let i = 0; i < 90; i++) {
    const x = Math.random() * size;
    const width = 1 + Math.random() * 3;
    const shade = 140 + Math.floor(Math.random() * 70);
    ctx.strokeStyle = `rgba(${shade}, ${Math.floor(shade * 0.68)}, ${Math.floor(shade * 0.38)}, 0.35)`;
    ctx.lineWidth = width;
    ctx.beginPath();
    ctx.moveTo(x, 0);
    for (let y = 0; y <= size; y += 16) {
      ctx.lineTo(x + Math.sin((y / size) * Math.PI * 2 + i) * 4, y);
    }
    ctx.stroke();
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 4;
  return texture;
}

/** Collider-shaped geometry for the ?debug overlay. */
function colliderGeometry(def: SegmentDef): THREE.BufferGeometry {
  switch (def.shape.kind) {
    case 'taperedCapsule': {
      const length = segmentLength(def);
      const radius = Math.max(def.shape.radiusProximal, def.shape.radiusDistal);
      return new THREE.CapsuleGeometry(radius, Math.max(0.01, length - 2 * radius), 4, 10);
    }
    case 'box': {
      const he = def.shape.halfExtents;
      return new THREE.BoxGeometry(he.x * 2, he.y * 2, he.z * 2);
    }
    case 'sphere':
      return new THREE.SphereGeometry(def.shape.radius, 12, 8);
  }
}

function segmentGeometry(def: SegmentDef): THREE.BufferGeometry {
  const length = segmentLength(def);
  switch (def.shape.kind) {
    case 'taperedCapsule': {
      const { radiusProximal: rp, radiusDistal: rd } = def.shape;
      const half = length / 2;
      // Turned-wood lathe profile, local +Y proximal -> distal.
      const profile: Array<[number, number]> = [
        [0.001, -half],
        [rp * 0.72, -half + 0.015],
        [rp, -half + length * 0.16],
        [(rp + rd) / 2, 0],
        [rd, half - length * 0.16],
        [rd * 0.72, half - 0.015],
        [0.001, half],
      ];
      return new THREE.LatheGeometry(
        profile.map(([r, y]) => new THREE.Vector2(r, y)),
        24,
      );
    }
    case 'box': {
      const he = def.shape.halfExtents;
      if (def.id === 'footL' || def.id === 'footR') {
        return new THREE.BoxGeometry(he.x * 2, he.y * 2, he.z * 2);
      }
      // Chest/pelvis/hand read better as flattened ellipsoids.
      const geo = new THREE.SphereGeometry(1, 28, 20);
      geo.scale(he.x, he.y, he.z);
      return geo;
    }
    case 'sphere': {
      const geo = new THREE.SphereGeometry(def.shape.radius, 28, 22);
      geo.scale(0.92, 1.12, 0.96); // egg-shaped head, no face
      return geo;
    }
  }
}

export interface PickResult {
  segmentId: SegmentId;
  point: Vec3;
}

export interface WallPickResult {
  brickIndex: number;
  point: Vec3;
}

/** Light neutral noise; per-brick material color supplies the brick tint
 * and darkens with damage. */
function brickTexture(): THREE.Texture {
  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#cfc4bb';
  ctx.fillRect(0, 0, size, size);
  for (let i = 0; i < 2600; i++) {
    const shade = 150 + Math.floor(Math.random() * 90);
    ctx.fillStyle = `rgba(${shade}, ${shade - 12}, ${shade - 26}, ${0.25 + Math.random() * 0.4})`;
    ctx.fillRect(Math.random() * size, Math.random() * size, 1 + Math.random() * 2.5, 1 + Math.random() * 2.5);
  }
  // A few pits and hairline cracks baked in; damage darkening does the rest.
  ctx.strokeStyle = 'rgba(90, 70, 60, 0.35)';
  for (let i = 0; i < 7; i++) {
    ctx.beginPath();
    let x = Math.random() * size;
    let y = Math.random() * size;
    ctx.moveTo(x, y);
    for (let s = 0; s < 5; s++) {
      x += (Math.random() - 0.5) * 26;
      y += (Math.random() - 0.5) * 26;
      ctx.lineTo(x, y);
    }
    ctx.stroke();
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 4;
  return texture;
}

const DUST_COUNT = 160;
const BRICK_DAMAGE_COLOR = new THREE.Color(0x2e2622);

/** Hammer swing timing, shared with main.ts impact scheduling. */
export const SWING_DURATION = 0.42;
export const SWING_IMPACT_FRACTION = 0.48;
export const SWING_IMPACT_TIME = SWING_DURATION * SWING_IMPACT_FRACTION;

/** Smooth piecewise interpolation through [t, value] keyframes. */
function keyframe(keys: Array<[number, number]>, t: number): number {
  for (let i = 1; i < keys.length; i++) {
    const [t1, v1] = keys[i]!;
    if (t <= t1) {
      const [t0, v0] = keys[i - 1]!;
      const k = (t - t0) / Math.max(1e-6, t1 - t0);
      const smooth = k * k * (3 - 2 * k);
      return v0 + (v1 - v0) * smooth;
    }
  }
  return keys[keys.length - 1]![1];
}

export class GameScene {
  readonly renderer: THREE.WebGLRenderer;
  readonly camera: THREE.PerspectiveCamera;
  private readonly scene = new THREE.Scene();
  private readonly segmentGroups = new Map<SegmentId, THREE.Group>();
  private readonly segmentMaterials = new Map<SegmentId, THREE.MeshStandardMaterial>();
  private readonly wireframes: THREE.Mesh[] = [];
  private readonly grabMarker: THREE.Mesh;
  private readonly grabLine: THREE.Line;
  private readonly raycaster = new THREE.Raycaster();
  private highlighted: SegmentId | null = null;
  private sun: THREE.DirectionalLight;
  private wall: BrickWall | null = null;
  private readonly brickMeshes: THREE.Mesh[] = [];
  private readonly brickMaterials: THREE.MeshStandardMaterial[] = [];
  private readonly brickBaseColors: THREE.Color[] = [];
  private readonly brickShownHealth: number[] = [];
  private readonly hammer = new THREE.Group();
  private hammerEquip = 0; // 0 hidden .. 1 fully raised
  private hammerSwing = -1; // seconds into the swing, -1 idle
  private hammerTime = 0;
  private readonly dust: THREE.Points;
  private readonly dustPositions = new Float32Array(DUST_COUNT * 3);
  private readonly dustVelocities = new Float32Array(DUST_COUNT * 3);
  private readonly dustLife = new Float32Array(DUST_COUNT);
  private dustCursor = 0;

  constructor(container: HTMLElement) {
    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    container.appendChild(this.renderer.domElement);

    this.camera = new THREE.PerspectiveCamera(62, 1, 0.05, 120);

    this.scene.background = new THREE.Color(0xbccfd8);
    this.scene.fog = new THREE.Fog(0xbccfd8, 18, 55);

    const hemisphere = new THREE.HemisphereLight(0xeaf2f8, 0x8a7a5f, 0.95);
    this.scene.add(hemisphere);
    this.sun = new THREE.DirectionalLight(0xfff1dd, 2.4);
    this.sun.position.set(4, 7, 3);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(2048, 2048);
    this.sun.shadow.camera.left = -4;
    this.sun.shadow.camera.right = 4;
    this.sun.shadow.camera.top = 4;
    this.sun.shadow.camera.bottom = -4;
    this.sun.shadow.camera.near = 1;
    this.sun.shadow.camera.far = 20;
    this.sun.shadow.bias = -0.0005;
    this.scene.add(this.sun);
    this.scene.add(this.sun.target);

    // Empty flat ground: plain disc + faint grid so height/motion read.
    const ground = new THREE.Mesh(
      new THREE.CircleGeometry(40, 48),
      new THREE.MeshStandardMaterial({ color: 0xa8ad9c, roughness: 1 }),
    );
    ground.rotation.x = -Math.PI / 2;
    ground.receiveShadow = true;
    this.scene.add(ground);
    const grid = new THREE.GridHelper(40, 40, 0x8b9182, 0x979d8d);
    grid.position.y = 0.002;
    const gridMaterial = grid.material as THREE.Material;
    gridMaterial.transparent = true;
    gridMaterial.opacity = 0.35;
    this.scene.add(grid);

    const texture = woodTexture();
    for (const def of SEGMENTS) {
      const material = new THREE.MeshStandardMaterial({
        map: texture,
        roughness: 0.72,
        metalness: 0,
      });
      this.segmentMaterials.set(def.id, material);
      const group = new THREE.Group();
      group.userData.segmentId = def.id;
      const mesh = new THREE.Mesh(segmentGeometry(def), material);
      const offset = shapeOffsetLocal(def);
      mesh.position.set(offset.x, offset.y, offset.z);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.userData.segmentId = def.id;
      group.add(mesh);

      const wire = new THREE.Mesh(
        colliderGeometry(def),
        new THREE.MeshBasicMaterial({ wireframe: true, color: 0x224466, transparent: true, opacity: 0.5 }),
      );
      wire.position.copy(mesh.position);
      wire.visible = false;
      wire.raycast = () => {}; // picking uses the solid mesh only
      group.add(wire);
      this.wireframes.push(wire);

      this.segmentGroups.set(def.id, group);
      this.scene.add(group);
    }

    // Visible ball joints at each joint, riding on the parent segment.
    const ballMaterial = new THREE.MeshStandardMaterial({
      map: texture,
      roughness: 0.65,
      color: 0xd8b083,
    });
    for (const joint of JOINTS) {
      const child = segmentById.get(joint.child)!;
      const radius =
        child.shape.kind === 'taperedCapsule'
          ? child.shape.radiusProximal * 1.02
          : child.shape.kind === 'sphere'
            ? 0.055
            : 0.05;
      const ball = new THREE.Mesh(new THREE.SphereGeometry(radius, 20, 14), ballMaterial);
      const parent = segmentById.get(joint.parent)!;
      const local = qRotate(
        qConj(segmentSpawnQuat(parent)),
        vSub(joint.position, segmentCom(parent)),
      );
      ball.position.set(local.x, local.y, local.z);
      ball.castShadow = true;
      ball.userData.segmentId = joint.child;
      this.segmentGroups.get(joint.parent)!.add(ball);
    }

    this.grabMarker = new THREE.Mesh(
      new THREE.SphereGeometry(0.02, 16, 12),
      new THREE.MeshBasicMaterial({ color: 0xff5533 }),
    );
    this.grabMarker.visible = false;
    this.scene.add(this.grabMarker);

    const lineGeometry = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(),
      new THREE.Vector3(),
    ]);
    this.grabLine = new THREE.Line(
      lineGeometry,
      new THREE.LineBasicMaterial({ color: 0xff5533, transparent: true, opacity: 0.65 }),
    );
    this.grabLine.visible = false;
    this.scene.add(this.grabLine);

    // Camera-attached viewmodel requires the camera in the scene graph.
    this.scene.add(this.camera);
    this.buildWallMeshes();
    this.buildHammer();
    this.dust = this.buildDust();

    this.resize();
  }

  private buildWallMeshes(): void {
    const texture = brickTexture();
    const fullGeometry = new THREE.BoxGeometry(WALL.brickWidth, WALL.brickHeight, WALL.depth);
    const halfGeometry = new THREE.BoxGeometry(
      WALL.brickWidth / 2 - 0.01, WALL.brickHeight, WALL.depth,
    );
    // No mortar backing slab: holes must open genuinely, and freed
    // bricks knocked away from the player must not clip through a
    // visual-only backing. The 2 cm mortar gaps read fine as shadow.
    for (const spawn of wallLayout()) {
      // Per-brick tint variation around a fired-clay red-brown.
      const base = new THREE.Color().setHSL(
        0.035 + brickRandom(spawn.index, 11) * 0.02,
        0.52 + brickRandom(spawn.index, 12) * 0.18,
        0.3 + brickRandom(spawn.index, 13) * 0.1,
      );
      const material = new THREE.MeshStandardMaterial({
        map: texture,
        color: base.clone(),
        roughness: 0.92,
        metalness: 0,
      });
      const mesh = new THREE.Mesh(spawn.half ? halfGeometry : fullGeometry, material);
      mesh.position.set(spawn.position.x, spawn.position.y, spawn.position.z);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.userData.brickIndex = spawn.index;
      this.scene.add(mesh);
      this.brickMeshes.push(mesh);
      this.brickMaterials.push(material);
      this.brickBaseColors.push(base);
      this.brickShownHealth.push(WALL.maxHealth);
    }
  }

  private buildHammer(): void {
    const wood = new THREE.MeshStandardMaterial({
      color: 0xa9743f,
      roughness: 0.8,
      metalness: 0,
    });
    const steel = new THREE.MeshStandardMaterial({
      color: 0x5a6068,
      roughness: 0.38,
      metalness: 0.85,
    });
    const darkSteel = new THREE.MeshStandardMaterial({
      color: 0x3c4148,
      roughness: 0.45,
      metalness: 0.85,
    });
    // Group origin at the grip; handle runs up (+Y) to the head.
    const handle = new THREE.Mesh(
      new THREE.CylinderGeometry(0.016, 0.021, 0.62, 12),
      wood,
    );
    handle.position.y = 0.26;
    this.hammer.add(handle);
    const grip = new THREE.Mesh(
      new THREE.CylinderGeometry(0.023, 0.023, 0.16, 12),
      new THREE.MeshStandardMaterial({ color: 0x2e2a26, roughness: 0.95 }),
    );
    grip.position.y = 0.02;
    this.hammer.add(grip);
    const head = new THREE.Mesh(new THREE.BoxGeometry(0.27, 0.095, 0.095), steel);
    head.position.y = 0.58;
    this.hammer.add(head);
    for (const side of [-1, 1]) {
      const face = new THREE.Mesh(
        new THREE.CylinderGeometry(0.052, 0.052, 0.03, 16),
        darkSteel,
      );
      face.rotation.z = Math.PI / 2;
      face.position.set(side * 0.145, 0.58, 0);
      this.hammer.add(face);
    }
    this.hammer.traverse((obj) => {
      obj.frustumCulled = false;
      const mesh = obj as THREE.Mesh;
      if (mesh.isMesh) {
        const material = mesh.material as THREE.MeshStandardMaterial;
        material.fog = false; // viewmodel must not wash out
      }
    });
    this.hammer.visible = false;
    this.camera.add(this.hammer);
  }

  private buildDust(): THREE.Points {
    this.dustPositions.fill(9999);
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(this.dustPositions, 3));
    const material = new THREE.PointsMaterial({
      color: 0xcbb59a,
      size: 0.045,
      transparent: true,
      opacity: 0.85,
      depthWrite: false,
    });
    const points = new THREE.Points(geometry, material);
    points.frustumCulled = false;
    this.scene.add(points);
    return points;
  }

  /** Attach the physics wall so picking/tints read live brick state. */
  attachWall(wall: BrickWall): void {
    this.wall = wall;
  }

  /** Burst of dust at a hammer impact point. */
  spawnDust(point: Vec3, count = 42): void {
    for (let n = 0; n < count; n++) {
      const i = this.dustCursor;
      this.dustCursor = (this.dustCursor + 1) % DUST_COUNT;
      this.dustPositions[i * 3] = point.x;
      this.dustPositions[i * 3 + 1] = point.y;
      this.dustPositions[i * 3 + 2] = point.z;
      const angle = Math.random() * Math.PI * 2;
      const speed = 0.4 + Math.random() * 1.5;
      this.dustVelocities[i * 3] = Math.cos(angle) * speed;
      this.dustVelocities[i * 3 + 1] = Math.random() * 1.1;
      this.dustVelocities[i * 3 + 2] = 0.5 + Math.random() * 1.2; // toward player
      this.dustLife[i] = 0.45 + Math.random() * 0.55;
    }
  }

  private updateDust(dt: number): void {
    let anyAlive = false;
    for (let i = 0; i < DUST_COUNT; i++) {
      if (this.dustLife[i]! <= 0) continue;
      anyAlive = true;
      this.dustLife[i] = this.dustLife[i]! - dt;
      if (this.dustLife[i]! <= 0) {
        this.dustPositions[i * 3 + 1] = 9999;
        continue;
      }
      // Lazy fall: dust, not gravel.
      this.dustVelocities[i * 3 + 1] = this.dustVelocities[i * 3 + 1]! - 2.2 * dt;
      const drag = Math.max(0, 1 - 2.4 * dt);
      this.dustVelocities[i * 3] = this.dustVelocities[i * 3]! * drag;
      this.dustVelocities[i * 3 + 2] = this.dustVelocities[i * 3 + 2]! * drag;
      this.dustPositions[i * 3] =
        this.dustPositions[i * 3]! + this.dustVelocities[i * 3]! * dt;
      this.dustPositions[i * 3 + 1] =
        this.dustPositions[i * 3 + 1]! + this.dustVelocities[i * 3 + 1]! * dt;
      this.dustPositions[i * 3 + 2] =
        this.dustPositions[i * 3 + 2]! + this.dustVelocities[i * 3 + 2]! * dt;
    }
    this.dust.visible = anyAlive;
    if (anyAlive) {
      this.dust.geometry.getAttribute('position').needsUpdate = true;
    }
  }

  /** Start the swing animation; impact lands at SWING_IMPACT_TIME. */
  startHammerSwing(): void {
    this.hammerSwing = 0;
  }

  get hammerSwinging(): boolean {
    return this.hammerSwing >= 0;
  }

  /**
   * Advance the hammer viewmodel: slides in when equipped, idle sway,
   * swing arc. Called once per rendered frame with frame dt.
   */
  updateHammer(equipped: boolean, dt: number): void {
    this.hammerTime += dt;
    const target = equipped ? 1 : 0;
    const rate = dt / 0.28; // ~0.28 s raise/lower
    this.hammerEquip += Math.max(-rate, Math.min(rate, target - this.hammerEquip));
    this.hammer.visible = this.hammerEquip > 0.01;
    if (!this.hammer.visible) {
      this.hammerSwing = -1;
      return;
    }
    const equip = this.hammerEquip;
    const eased = equip * equip * (3 - 2 * equip);
    const swayX = Math.sin(this.hammerTime * 1.7) * 0.006;
    const swayY = Math.sin(this.hammerTime * 2.3) * 0.005;
    // Rest pose: lower-right, head up, tilted toward center. Pull in
    // on narrow (portrait iPad) aspects so it is not cut off.
    let posX = Math.min(0.34, 0.36 * this.camera.aspect) + swayX;
    let posY = -0.42 + swayY - (1 - eased) * 0.55;
    let posZ = -0.72;
    let rotX = -0.42;
    let rotY = -0.18;
    let rotZ = 0.22;

    if (this.hammerSwing >= 0) {
      this.hammerSwing += dt;
      const t = this.hammerSwing / SWING_DURATION;
      if (t >= 1) {
        this.hammerSwing = -1;
      } else {
        // Windup back, strike through impact, recover. Keyframes on
        // rotX (pitch of the hammer): rest -> cocked back -> slammed
        // forward past rest -> rest.
        const keys: Array<[number, number]> = [
          [0, -0.42],
          [0.3, 0.75],
          [SWING_IMPACT_FRACTION, -1.55],
          [0.78, -0.95],
          [1, -0.42],
        ];
        rotX = keyframe(keys, t);
        const strike = Math.max(0, Math.min(1, (t - 0.3) / (SWING_IMPACT_FRACTION - 0.3)));
        posZ -= strike * 0.16 * (t < 0.78 ? 1 : 1 - (t - 0.78) / 0.22);
        posY += Math.sin(Math.min(1, t) * Math.PI) * 0.05;
        rotZ = 0.22 - strike * 0.12;
      }
    }

    this.hammer.position.set(posX, posY, posZ);
    this.hammer.rotation.set(rotX, rotY, rotZ);
  }

  resize(): void {
    // Layout viewport, not innerWidth/innerHeight: on iOS Safari those
    // change with the URL bar and can lag rotation, and setSize's
    // inline pixel style then left the canvas under-filling the frame
    // (first-play report, mobile). The canvas CSS is fixed inset-0
    // 100%x100%, so updateStyle=false lets CSS own the displayed size
    // and this only sizes the drawing buffer + aspect.
    const width = document.documentElement.clientWidth || window.innerWidth;
    const height = document.documentElement.clientHeight || window.innerHeight;
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(width, height, false);
  }

  /** Quality 0 = high, 1 = medium, 2 = low (pixel ratio + shadows). */
  setQuality(level: number): void {
    const dpr = window.devicePixelRatio || 1;
    const caps = [2, 1.5, 1.15];
    this.renderer.setPixelRatio(Math.min(dpr, caps[level] ?? 1));
    this.sun.castShadow = level < 2;
    this.resize();
  }

  setDebugWireframes(visible: boolean): void {
    for (const wire of this.wireframes) wire.visible = visible;
  }

  setHighlight(segmentId: SegmentId | null): void {
    if (this.highlighted === segmentId) return;
    if (this.highlighted) {
      this.segmentMaterials.get(this.highlighted)!.emissive.setHex(0x000000);
    }
    this.highlighted = segmentId;
    if (segmentId) {
      this.segmentMaterials.get(segmentId)!.emissive.setHex(0x663311);
    }
  }

  pick(ndcX: number, ndcY: number): PickResult | null {
    this.raycaster.setFromCamera(new THREE.Vector2(ndcX, ndcY), this.camera);
    const groups = [...this.segmentGroups.values()];
    const hits = this.raycaster.intersectObjects(groups, true);
    for (const hit of hits) {
      const segmentId = hit.object.userData.segmentId as SegmentId | undefined;
      if (segmentId) {
        return {
          segmentId,
          point: { x: hit.point.x, y: hit.point.y, z: hit.point.z },
        };
      }
    }
    return null;
  }

  /** Raycast intact wall bricks only; freed rubble is not a swing target. */
  pickWall(ndcX: number, ndcY: number): WallPickResult | null {
    if (!this.wall) return null;
    this.raycaster.setFromCamera(new THREE.Vector2(ndcX, ndcY), this.camera);
    const hits = this.raycaster.intersectObjects(this.brickMeshes, false);
    for (const hit of hits) {
      const brickIndex = hit.object.userData.brickIndex as number;
      if (this.wall.isIntact(brickIndex)) {
        return {
          brickIndex,
          point: { x: hit.point.x, y: hit.point.y, z: hit.point.z },
        };
      }
    }
    return null;
  }

  /** Camera forward/right/up in plain types, for input math. */
  cameraBasis(): { forward: Vec3; right: Vec3 } {
    const forward = new THREE.Vector3();
    this.camera.getWorldDirection(forward);
    const right = new THREE.Vector3().crossVectors(forward, this.camera.up).normalize();
    return {
      forward: { x: forward.x, y: forward.y, z: forward.z },
      right: { x: right.x, y: right.y, z: right.z },
    };
  }

  /** Ray through NDC coordinates, for drag-plane intersection. */
  rayThrough(ndcX: number, ndcY: number): { origin: Vec3; direction: Vec3 } {
    this.raycaster.setFromCamera(new THREE.Vector2(ndcX, ndcY), this.camera);
    const { origin, direction } = this.raycaster.ray;
    return {
      origin: { x: origin.x, y: origin.y, z: origin.z },
      direction: { x: direction.x, y: direction.y, z: direction.z },
    };
  }

  update(dummy: Dummy, wall: BrickWall, alpha: number, frameDt: number): void {
    this.updateDust(frameDt);
    // Brick meshes follow physics (interpolated); tint darkens with damage.
    for (const brick of wall.bricks) {
      const index = brick.spawn.index;
      const mesh = this.brickMeshes[index]!;
      const pos = vLerp(brick.prevPosition, brick.position, alpha);
      const rot = qSlerp(brick.prevRotation, brick.rotation, alpha);
      mesh.position.set(pos.x, pos.y, pos.z);
      mesh.quaternion.set(rot.x, rot.y, rot.z, rot.w);
      if (!brick.freed && brick.health < WALL.maxHealth) {
        // Deterioration you can see in silhouette, not just tint: a
        // damaged brick works loose, protruding and tilting as its
        // health drops, before it breaks free.
        const damage = 1 - brick.health / WALL.maxHealth;
        mesh.position.z += damage * 0.04;
        mesh.rotation.z += damage * 0.05 * (brickRandom(index, 21) - 0.5) * 2;
        mesh.rotation.x += damage * 0.04;
      }
      if (this.brickShownHealth[index] !== brick.health) {
        this.brickShownHealth[index] = brick.health;
        const damage = 1 - brick.health / WALL.maxHealth;
        this.brickMaterials[index]!.color
          .copy(this.brickBaseColors[index]!)
          .lerp(BRICK_DAMAGE_COLOR, damage * 0.72);
      }
    }
    // Keep the shadow camera centered on the dummy wherever it is dragged.
    const com = dummy.centerOfMass();
    this.sun.position.set(com.x + 4, 7, com.z + 3);
    this.sun.target.position.set(com.x, 0, com.z);
    for (const state of dummy.segments) {
      const group = this.segmentGroups.get(state.def.id)!;
      const pos = vLerp(state.prevPosition, state.position, alpha);
      const rot = qSlerp(state.prevRotation, state.rotation, alpha);
      group.position.set(pos.x, pos.y, pos.z);
      group.quaternion.set(rot.x, rot.y, rot.z, rot.w);
    }
    const grabPoint = dummy.grabPointWorld();
    const target = dummy.grabTarget;
    if (grabPoint && target) {
      this.grabMarker.visible = true;
      this.grabMarker.position.set(grabPoint.x, grabPoint.y, grabPoint.z);
      const positions = this.grabLine.geometry.getAttribute('position');
      positions.setXYZ(0, grabPoint.x, grabPoint.y, grabPoint.z);
      positions.setXYZ(1, target.x, target.y, target.z);
      positions.needsUpdate = true;
      this.grabLine.visible = true;
    } else {
      this.grabMarker.visible = false;
      this.grabLine.visible = false;
    }
  }

  render(): void {
    this.renderer.render(this.scene, this.camera);
  }
}
