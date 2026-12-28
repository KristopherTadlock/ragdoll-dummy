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

    this.resize();
  }

  resize(): void {
    const width = window.innerWidth;
    const height = window.innerHeight;
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(width, height);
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

  update(dummy: Dummy, alpha: number): void {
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
