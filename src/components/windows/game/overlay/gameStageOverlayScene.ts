import * as THREE from "three";
import { RoundedBoxGeometry } from "three/examples/jsm/geometries/RoundedBoxGeometry.js";
import {
  clampDieValue,
  getDicePipLayout,
  getDieDisplayRotation,
  getOverlayDieBoxFaceValues,
  getOverlayDieScaleForScreenSlot,
  getOverlayDieShadowState,
  getOverlayDieVisualSpec,
  sampleDiceRollMotion
} from "./gameStageOverlayDice.ts";
import {
  createOverlayDieMaterialSet,
  type OverlayDieMaterialSet,
  type OverlayDieMaterialTheme
} from "./gameStageOverlayDieMaterials.ts";
import type {
  GameStageOverlayAnchor,
  GameStageOverlayAnchorUpdateCommand,
  GameStageOverlayRollResolveCommand,
  GameStageOverlayRollStartCommand,
  GameStageOverlayStageExitCommand
} from "./gameStageOverlayTypes.ts";

export interface GameStageOverlaySceneHandle {
  enterIdle(): void;
  clear(): void;
  stageEnter(command: { leftAnchor?: GameStageOverlayAnchor; rightAnchor?: GameStageOverlayAnchor }): void;
  updateAnchors(command: GameStageOverlayAnchorUpdateCommand): void;
  stageExit(command: GameStageOverlayStageExitCommand): void;
  startRoll(command: GameStageOverlayRollStartCommand): void;
  resolveRoll(command: GameStageOverlayRollResolveCommand): void;
  dispose(): void;
}

type OverlayDieVisual = {
  root: THREE.Group;
  shadow: THREE.Sprite;
  shadowMaterial: THREE.SpriteMaterial;
  pipGroup: THREE.Group;
  pipMaterial: THREE.MeshStandardMaterial;
  pipRecessMaterial: THREE.MeshStandardMaterial;
  baseX: number;
  baseY: number;
  baseZ: number;
  scale: number;
  value: number;
  materials: OverlayDieMaterialSet;
};

type OverlayDiePose = {
  position: THREE.Vector3;
  quaternion: THREE.Quaternion;
  scale: number;
};

const ROLL_ANIMATION_MS = 1000;
const ROLL_RESOLVE_SETTLE_MS = 220;
const STAGE_TRANSITION_MS = 760;
const FINAL_EXIT_MS = 920;

export function getOverlayRendererPixelRatio(devicePixelRatio: number | undefined): number {
  const ratio = Number(devicePixelRatio);
  if (!Number.isFinite(ratio) || ratio <= 0) {
    return 1;
  }
  return Math.min(ratio, 3);
}

function shouldReduceOverlayMotion(): boolean {
  return typeof window !== "undefined"
    && typeof window.matchMedia === "function"
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function ensureRendererSize(renderer: THREE.WebGLRenderer, camera: THREE.PerspectiveCamera, mountEl: HTMLElement): void {
  const width = Math.max(mountEl.clientWidth || 0, 1);
  const height = Math.max(mountEl.clientHeight || 0, 1);
  renderer.setSize(width, height, true);
  camera.aspect = width / height;
  camera.updateProjectionMatrix();
}

function createDieVisual(
  appearance: OverlayDieMaterialTheme,
  resources: { dieGeometry: THREE.BufferGeometry; pipRecessGeometry: THREE.BufferGeometry; pipFloorGeometry: THREE.BufferGeometry; shadowTexture: THREE.Texture },
  position: { x: number; y: number; z: number }
): OverlayDieVisual {
  const { dieGeometry, pipRecessGeometry, pipFloorGeometry, shadowTexture } = resources;
  const root = new THREE.Group();
  const materials = createOverlayDieMaterialSet(appearance);
  const body = new THREE.Mesh(dieGeometry, materials.materials);
  root.add(body);
  const pipMaterial = new THREE.MeshStandardMaterial({
    color: appearance.pipColor,
    roughness: 0.82,
    metalness: 0.02,
    polygonOffset: true,
    polygonOffsetFactor: -3,
    polygonOffsetUnits: -3
  });
  const pipRecessMaterial = new THREE.MeshStandardMaterial({
    color: new THREE.Color(appearance.shadowColor),
    roughness: 0.9,
    metalness: 0,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1
  });
  const pipGroup = createDiePipGroup(
    pipRecessGeometry,
    pipFloorGeometry,
    pipRecessMaterial,
    pipMaterial,
    getOverlayDieVisualSpec()
  );
  root.add(pipGroup);
  const shadowMaterial = new THREE.SpriteMaterial({
    map: shadowTexture,
    color: 0x000000,
    opacity: 0.58,
    transparent: true,
    depthWrite: false,
    depthTest: true
  });
  const shadow = new THREE.Sprite(shadowMaterial);

  return {
    root,
    shadow,
    shadowMaterial,
    pipGroup,
    pipMaterial,
    pipRecessMaterial,
    baseX: position.x,
    baseY: position.y,
    baseZ: position.z,
    scale: 1,
    value: 3,
    materials
  };
}

function createDiePipGroup(
  pipRecessGeometry: THREE.BufferGeometry,
  pipFloorGeometry: THREE.BufferGeometry,
  pipRecessMaterial: THREE.Material,
  pipMaterial: THREE.Material,
  visualSpec: ReturnType<typeof getOverlayDieVisualSpec>
): THREE.Group {
  const group = new THREE.Group();
  const halfSize = visualSpec.dieSize / 2;
  const recessOffset = halfSize + 0.005;
  const floorOffset = halfSize + 0.008;
  const pipSpread = Math.max(0.1, halfSize - visualSpec.facePadding - visualSpec.pipRadius) * 0.72;
  const maxPipOffset = 0.34;
  const faceValues = getOverlayDieBoxFaceValues();
  const faces = [
    {
      value: faceValues[0] ?? 2,
      normal: new THREE.Vector3(1, 0, 0),
      tangentX: new THREE.Vector3(0, 0, -1),
      tangentY: new THREE.Vector3(0, 1, 0),
      rotation: new THREE.Euler(0, Math.PI / 2, 0)
    },
    {
      value: faceValues[1] ?? 5,
      normal: new THREE.Vector3(-1, 0, 0),
      tangentX: new THREE.Vector3(0, 0, 1),
      tangentY: new THREE.Vector3(0, 1, 0),
      rotation: new THREE.Euler(0, -Math.PI / 2, 0)
    },
    {
      value: faceValues[2] ?? 3,
      normal: new THREE.Vector3(0, 1, 0),
      tangentX: new THREE.Vector3(1, 0, 0),
      tangentY: new THREE.Vector3(0, 0, -1),
      rotation: new THREE.Euler(-Math.PI / 2, 0, 0)
    },
    {
      value: faceValues[3] ?? 4,
      normal: new THREE.Vector3(0, -1, 0),
      tangentX: new THREE.Vector3(1, 0, 0),
      tangentY: new THREE.Vector3(0, 0, 1),
      rotation: new THREE.Euler(Math.PI / 2, 0, 0)
    },
    {
      value: faceValues[4] ?? 1,
      normal: new THREE.Vector3(0, 0, 1),
      tangentX: new THREE.Vector3(1, 0, 0),
      tangentY: new THREE.Vector3(0, 1, 0),
      rotation: new THREE.Euler(0, 0, 0)
    },
    {
      value: faceValues[5] ?? 6,
      normal: new THREE.Vector3(0, 0, -1),
      tangentX: new THREE.Vector3(-1, 0, 0),
      tangentY: new THREE.Vector3(0, 1, 0),
      rotation: new THREE.Euler(0, Math.PI, 0)
    }
  ];

  for (const face of faces) {
    for (const point of getDicePipLayout(face.value)) {
      const offsetX = (point.x / maxPipOffset) * pipSpread;
      const offsetY = (point.y / maxPipOffset) * pipSpread;
      const recessPosition = face.normal.clone().multiplyScalar(recessOffset)
        .add(face.tangentX.clone().multiplyScalar(offsetX))
        .add(face.tangentY.clone().multiplyScalar(offsetY));
      const floorPosition = face.normal.clone().multiplyScalar(floorOffset)
        .add(face.tangentX.clone().multiplyScalar(offsetX))
        .add(face.tangentY.clone().multiplyScalar(offsetY));
      const recessMesh = new THREE.Mesh(pipRecessGeometry, pipRecessMaterial);
      recessMesh.position.copy(recessPosition);
      recessMesh.rotation.copy(face.rotation);
      recessMesh.renderOrder = 1;
      const floorMesh = new THREE.Mesh(pipFloorGeometry, pipMaterial);
      floorMesh.position.copy(floorPosition);
      floorMesh.rotation.copy(face.rotation);
      floorMesh.renderOrder = 2;
      group.add(recessMesh, floorMesh);
    }
  }

  return group;
}

function createDieShadowTexture(): THREE.CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = 256;
  canvas.height = 128;
  const ctx = canvas.getContext("2d");
  if (ctx) {
    const gradient = ctx.createRadialGradient(128, 64, 8, 128, 64, 118);
    gradient.addColorStop(0, "rgba(0, 0, 0, 0.95)");
    gradient.addColorStop(0.38, "rgba(0, 0, 0, 0.58)");
    gradient.addColorStop(0.72, "rgba(0, 0, 0, 0.18)");
    gradient.addColorStop(1, "rgba(0, 0, 0, 0)");
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.needsUpdate = true;
  return texture;
}

function applyDieShadow(die: OverlayDieVisual): void {
  const shadow = getOverlayDieShadowState({
    baseY: die.baseY,
    currentY: die.root.position.y,
    scale: die.scale
  });
  die.shadow.position.set(die.root.position.x, die.baseY + shadow.offsetY, die.root.position.z - 0.18);
  die.shadow.scale.set(shadow.scaleX, shadow.scaleY, 1);
  die.shadowMaterial.opacity = shadow.opacity;
  die.shadow.visible = die.root.visible;
}

function getIdlePose(die: OverlayDieVisual, winnerSide: "left" | "right" | null, side: "left" | "right"): OverlayDiePose {
  const winner = winnerSide === side;
  const displayRotation = getDieDisplayRotation(die.value);
  const euler = new THREE.Euler(displayRotation.x, displayRotation.y, displayRotation.z);

  return {
    position: new THREE.Vector3(
      die.baseX,
      die.baseY + (winner ? 0.05 : 0),
      die.baseZ + (winner ? 0.24 : 0)
    ),
    quaternion: new THREE.Quaternion().setFromEuler(euler),
    scale: die.scale * (winner ? 1.06 : 1)
  };
}

function applyIdlePose(die: OverlayDieVisual, winnerSide: "left" | "right" | null, side: "left" | "right"): void {
  const pose = getIdlePose(die, winnerSide, side);
  die.root.position.copy(pose.position);
  die.root.quaternion.copy(pose.quaternion);
  die.root.scale.setScalar(pose.scale);
}

function applyRollingPose(die: OverlayDieVisual, progress: number, side: "left" | "right"): void {
  const motion = sampleDiceRollMotion(progress, { scale: die.scale });
  const direction = side === "left" ? -1 : 1;
  die.root.position.set(
    die.baseX + motion.driftX * direction,
    die.baseY + motion.height,
    die.baseZ + motion.driftZ * direction
  );
  die.root.scale.setScalar(die.scale);
  die.root.rotation.set(
    motion.rotation.x,
    motion.rotation.y * direction,
    motion.rotation.z * direction
  );
}

function projectAnchorToWorld(
  anchor: GameStageOverlayAnchor,
  camera: THREE.PerspectiveCamera,
  planeZ = 0
): { x: number; y: number } {
  const ndcX = anchor.x * 2 - 1;
  const ndcY = 1 - anchor.y * 2;
  const origin = camera.position.clone();
  const samplePoint = new THREE.Vector3(ndcX, ndcY, 0.5).unproject(camera);
  const direction = samplePoint.sub(origin).normalize();
  const distance = (planeZ - origin.z) / direction.z;
  const worldPoint = origin.add(direction.multiplyScalar(distance));
  return {
    x: worldPoint.x,
    y: worldPoint.y
  };
}

function createSceneResources(mountEl: HTMLElement) {
  const visualSpec = getOverlayDieVisualSpec();
  const renderer = new THREE.WebGLRenderer({
    alpha: true,
    antialias: true,
    powerPreference: "high-performance"
  });
  renderer.setPixelRatio(getOverlayRendererPixelRatio(globalThis.devicePixelRatio));
  mountEl.appendChild(renderer.domElement);
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(28, 1, 0.1, 100);
  camera.position.set(0, 1.95, 9.5);
  camera.lookAt(0, 0.15, 0);
  const ambientLight = new THREE.AmbientLight(0xffffff, 1.25);
  const keyLight = new THREE.DirectionalLight(0xfff1ca, 2.1);
  keyLight.position.set(-3.2, 4.6, 5.4);
  const fillLight = new THREE.DirectionalLight(0xbcd4ff, 0.55);
  fillLight.position.set(2.1, 1.8, 4.1);
  const rimLight = new THREE.DirectionalLight(0xffd46e, 1.1);
  rimLight.position.set(2.8, -0.4, 3.4);
  scene.add(ambientLight, keyLight, fillLight, rimLight);
  const dieGeometry = new RoundedBoxGeometry(
    visualSpec.dieSize,
    visualSpec.dieSize,
    visualSpec.dieSize,
    4,
    visualSpec.dieSize * 0.12
  );
  const pipRecessGeometry = new THREE.CircleGeometry(visualSpec.pipRadius * 1.24, 56);
  const pipFloorGeometry = new THREE.CircleGeometry(visualSpec.pipRadius * 0.72, 56);
  const shadowTexture = createDieShadowTexture();
  const leftVisual = createDieVisual(
    {
      faceColor: 0x121111,
      pipColor: 0xd4af37,
      shadowColor: "#070707",
      highlightColor: "#1f1b13"
    },
    { dieGeometry, pipRecessGeometry, pipFloorGeometry, shadowTexture },
    { x: -1.16, y: 0.34, z: 0.08 }
  );
  const rightVisual = createDieVisual(
    {
      faceColor: 0xf1eadc,
      pipColor: 0x171513,
      shadowColor: "#cfc3ac",
      highlightColor: "#fff8ec"
    },
    { dieGeometry, pipRecessGeometry, pipFloorGeometry, shadowTexture },
    { x: 1.16, y: 0.34, z: -0.08 }
  );
  scene.add(leftVisual.shadow, rightVisual.shadow, leftVisual.root, rightVisual.root);
  return { mountEl, visualSpec, renderer, scene, camera, keyLight, rimLight, dieGeometry, pipRecessGeometry, pipFloorGeometry, shadowTexture, leftVisual, rightVisual };
}

class GameStageOverlayScene implements GameStageOverlaySceneHandle {
  private resources: ReturnType<typeof createSceneResources>;
  private animationFrameId: number | null = null;
  private resultTimeoutId: ReturnType<typeof globalThis.setTimeout> | null = null;
  private rollingStartedAt = 0;
  private resolveStartedAt = 0;
  private stageTransitionStartedAt = 0;
  private finalExitStartedAt = 0;
  private resolveStartPose: { left: OverlayDiePose; right: OverlayDiePose } | null = null;
  private winnerSide: "left" | "right" | null = null;
  private currentLeftAnchor: GameStageOverlayAnchor | undefined;
  private currentRightAnchor: GameStageOverlayAnchor | undefined;
  private diceVisible = false;
  private reducedMotion: boolean;

  constructor(mountEl: HTMLElement) {
    this.resources = createSceneResources(mountEl);
    this.reducedMotion = shouldReduceOverlayMotion();
    this.resources.leftVisual.value = 3;
    this.resources.rightVisual.value = 4;
    this.clearScene();
  }

  private applyAnchorToDie = (
    die: OverlayDieVisual,
    anchor: GameStageOverlayAnchor | undefined,
    fallback: { x: number; y: number; z: number }
  ): void => {
    if (!anchor) {
      die.baseX = fallback.x;
      die.baseY = fallback.y;
      die.baseZ = fallback.z;
      die.scale = 1;
      return;
    }

    const worldPoint = projectAnchorToWorld(anchor, this.resources.camera);
    die.baseX = worldPoint.x;
    die.baseY = worldPoint.y;
    die.baseZ = 0;
    die.scale = getOverlayDieScaleForScreenSlot({
      slotSizePx: anchor.size * Math.max(this.resources.mountEl.clientWidth || 0, 1),
      viewportHeightPx: Math.max(this.resources.mountEl.clientHeight || 0, 1),
      cameraDistance: Math.abs(this.resources.camera.position.z),
      cameraFovDegrees: this.resources.camera.fov,
      dieSize: this.resources.visualSpec.dieSize,
      fillRatio: 0.82
    });
  };

  private applyCurrentAnchors = (): void => {
    this.applyAnchorToDie(this.resources.leftVisual, this.currentLeftAnchor, { x: -1.16, y: 0.34, z: 0.08 });
    this.applyAnchorToDie(this.resources.rightVisual, this.currentRightAnchor, { x: 1.16, y: 0.34, z: -0.08 });
  };

  private prepareSceneFrame = (): void => {
    this.reducedMotion = shouldReduceOverlayMotion();
    ensureRendererSize(this.resources.renderer, this.resources.camera, this.resources.mountEl);
    this.applyCurrentAnchors();
  };

  private renderScene = (): void => {
    this.resources.leftVisual.root.visible = this.diceVisible;
    this.resources.rightVisual.root.visible = this.diceVisible;
    applyDieShadow(this.resources.leftVisual);
    applyDieShadow(this.resources.rightVisual);
    this.resources.renderer.render(this.resources.scene, this.resources.camera);
  };

  private stopAnimation = (): void => {
    if (this.animationFrameId != null) {
      cancelAnimationFrame(this.animationFrameId);
      this.animationFrameId = null;
    }
  };

  private stopResultTimeout = (): void => {
    if (this.resultTimeoutId != null) {
      clearTimeout(this.resultTimeoutId);
      this.resultTimeoutId = null;
    }
  };

  private resetLighting = (): void => {
    this.resources.keyLight.intensity = 2.1;
    this.resources.rimLight.intensity = 1.1;
  };

  private clearScene = (): void => {
    this.stopAnimation();
    this.stopResultTimeout();
    this.diceVisible = false;
    this.winnerSide = null;
    this.resetLighting();
    this.prepareSceneFrame();
    this.renderScene();
  };

  private renderIdleState = (): void => {
    this.diceVisible = true;
    this.prepareSceneFrame();
    applyIdlePose(this.resources.leftVisual, this.winnerSide, "left");
    applyIdlePose(this.resources.rightVisual, this.winnerSide, "right");
    this.resources.keyLight.intensity = 2.1;
    this.resources.rimLight.intensity = 1.1;
    this.renderScene();
  };

  private animateRoll = (now: number): void => {
    const elapsedMs = now - this.rollingStartedAt;
    const progress = Math.min(1, Math.max(0, elapsedMs / ROLL_ANIMATION_MS));

    this.prepareSceneFrame();
    applyRollingPose(this.resources.leftVisual, progress, "left");
    applyRollingPose(this.resources.rightVisual, progress, "right");
    this.resources.keyLight.intensity = 2.2 + Math.sin(progress * Math.PI) * 0.55;
    this.resources.rimLight.intensity = 1.1 + Math.sin(progress * Math.PI) * 0.38;
    this.renderScene();
    this.animationFrameId = requestAnimationFrame(this.animateRoll);
  };

  private animateResolveSettle = (now: number): void => {
    if (!this.resolveStartPose) {
      this.renderIdleState();
      return;
    }

    this.prepareSceneFrame();
    const progress = Math.min(1, Math.max(0, (now - this.resolveStartedAt) / ROLL_RESOLVE_SETTLE_MS));
    const eased = 1 - (1 - progress) ** 3;
    const leftTarget = getIdlePose(this.resources.leftVisual, this.winnerSide, "left");
    const rightTarget = getIdlePose(this.resources.rightVisual, this.winnerSide, "right");

    this.resources.leftVisual.root.position.copy(this.resolveStartPose.left.position).lerp(leftTarget.position, eased);
    this.resources.leftVisual.root.quaternion.copy(this.resolveStartPose.left.quaternion).slerp(leftTarget.quaternion, eased);
    this.resources.leftVisual.root.scale.setScalar(this.resolveStartPose.left.scale + (leftTarget.scale - this.resolveStartPose.left.scale) * eased);
    this.resources.rightVisual.root.position.copy(this.resolveStartPose.right.position).lerp(rightTarget.position, eased);
    this.resources.rightVisual.root.quaternion.copy(this.resolveStartPose.right.quaternion).slerp(rightTarget.quaternion, eased);
    this.resources.rightVisual.root.scale.setScalar(this.resolveStartPose.right.scale + (rightTarget.scale - this.resolveStartPose.right.scale) * eased);

    this.resources.keyLight.intensity = 2.1;
    this.resources.rimLight.intensity = 1.1;
    this.renderScene();

    if (progress >= 1) {
      this.resolveStartPose = null;
      this.renderIdleState();
      return;
    }

    this.animationFrameId = requestAnimationFrame(this.animateResolveSettle);
  };

  private animateFinalExit = (now: number): void => {
    const progress = Math.min(1, (now - this.finalExitStartedAt) / FINAL_EXIT_MS);
    const winnerDirection = this.winnerSide === "left" ? -1 : 1;

    this.prepareSceneFrame();
    applyIdlePose(this.resources.leftVisual, this.winnerSide, "left");
    applyIdlePose(this.resources.rightVisual, this.winnerSide, "right");

    this.resources.leftVisual.root.rotation.x += progress * Math.PI * 2.8;
    this.resources.leftVisual.root.rotation.y += progress * Math.PI * 1.8;
    this.resources.rightVisual.root.rotation.x += progress * Math.PI * 2.8;
    this.resources.rightVisual.root.rotation.y += progress * Math.PI * 1.8;

    if (this.winnerSide === "left") {
      this.resources.leftVisual.root.position.x += winnerDirection * progress * 3.1;
      this.resources.leftVisual.root.position.y += progress * 1.45;
      this.resources.leftVisual.root.position.z -= progress * 1.2;
      this.resources.leftVisual.root.scale.setScalar(this.resources.leftVisual.scale * (1 + progress * 0.18));
      this.resources.rightVisual.root.position.x -= winnerDirection * progress * 1.6;
      this.resources.rightVisual.root.position.y -= progress * 0.42;
    } else {
      this.resources.rightVisual.root.position.x += winnerDirection * progress * 3.1;
      this.resources.rightVisual.root.position.y += progress * 1.45;
      this.resources.rightVisual.root.position.z -= progress * 1.2;
      this.resources.rightVisual.root.scale.setScalar(this.resources.rightVisual.scale * (1 + progress * 0.18));
      this.resources.leftVisual.root.position.x -= winnerDirection * progress * 1.6;
      this.resources.leftVisual.root.position.y -= progress * 0.42;
    }

    this.resources.keyLight.intensity = 2.2 + progress * 0.55;
    this.resources.rimLight.intensity = 1.2 + progress * 0.42;
    this.renderScene();

    if (progress >= 1) {
      this.clearScene();
      return;
    }

    this.animationFrameId = requestAnimationFrame(this.animateFinalExit);
  };

  private animateStageTransition = (now: number, entering: boolean): void => {
    const progress = Math.min(1, (now - this.stageTransitionStartedAt) / STAGE_TRANSITION_MS);
    const offset = entering ? (1 - (1 - progress) ** 3) : progress ** 3;
    const transition = entering ? 1 - offset : offset;

    this.prepareSceneFrame();
    applyIdlePose(this.resources.leftVisual, null, "left");
    applyIdlePose(this.resources.rightVisual, null, "right");

    this.resources.leftVisual.root.position.x += transition * -2.4;
    this.resources.leftVisual.root.position.y += transition * 0.72;
    this.resources.leftVisual.root.position.z -= transition * 1.15;
    this.resources.rightVisual.root.position.x += transition * 2.4;
    this.resources.rightVisual.root.position.y += transition * 0.72;
    this.resources.rightVisual.root.position.z -= transition * 1.15;

    this.resources.leftVisual.root.rotation.x += transition * Math.PI * 1.6;
    this.resources.leftVisual.root.rotation.y += transition * Math.PI * 0.8;
    this.resources.rightVisual.root.rotation.x += transition * Math.PI * 1.6;
    this.resources.rightVisual.root.rotation.y -= transition * Math.PI * 0.8;

    const scale = 1 - transition * 0.18;
    this.resources.leftVisual.root.scale.setScalar(this.resources.leftVisual.scale * scale);
    this.resources.rightVisual.root.scale.setScalar(this.resources.rightVisual.scale * scale);

    this.renderScene();

    if (progress >= 1) {
      if (entering) {
        this.renderIdleState();
      } else {
        this.clearScene();
      }
      return;
    }

    this.animationFrameId = requestAnimationFrame(entering ? this.animateStageEnter : this.animateStageExit);
  };

  private animateStageEnter = (now: number): void => {
    this.animateStageTransition(now, true);
  };

  private animateStageExit = (now: number): void => {
    this.animateStageTransition(now, false);
  };

  enterIdle = (): void => {
    this.stopAnimation();
    this.stopResultTimeout();
    if (this.diceVisible) {
      this.renderIdleState();
      return;
    }
    this.prepareSceneFrame();
    this.renderScene();
  };

  clear = (): void => {
    this.clearScene();
  };

  stageEnter = (command: { leftAnchor?: GameStageOverlayAnchor; rightAnchor?: GameStageOverlayAnchor }): void => {
    this.stopAnimation();
    this.stopResultTimeout();
    this.winnerSide = null;
    this.currentLeftAnchor = command.leftAnchor ?? this.currentLeftAnchor;
    this.currentRightAnchor = command.rightAnchor ?? this.currentRightAnchor;
    this.resources.leftVisual.value = 1;
    this.resources.rightVisual.value = 1;
    this.diceVisible = true;
    this.stageTransitionStartedAt = performance.now();
    this.animationFrameId = requestAnimationFrame(this.animateStageEnter);
  };

  updateAnchors = (command: GameStageOverlayAnchorUpdateCommand): void => {
    this.currentLeftAnchor = command.leftAnchor ?? this.currentLeftAnchor;
    this.currentRightAnchor = command.rightAnchor ?? this.currentRightAnchor;
    if (this.diceVisible) {
      this.renderIdleState();
      return;
    }
    this.prepareSceneFrame();
    this.renderScene();
  };

  stageExit = (command: GameStageOverlayStageExitCommand): void => {
    if (!this.diceVisible) {
      this.clearScene();
      return;
    }
    this.stopAnimation();
    this.stopResultTimeout();
    this.currentLeftAnchor = command.leftAnchor ?? this.currentLeftAnchor;
    this.currentRightAnchor = command.rightAnchor ?? this.currentRightAnchor;
    if (command.style === "champion" && command.winnerSide) {
      this.winnerSide = command.winnerSide;
      this.finalExitStartedAt = performance.now();
      this.animationFrameId = requestAnimationFrame(this.animateFinalExit);
      return;
    }

    this.winnerSide = null;
    this.stageTransitionStartedAt = performance.now();
    this.animationFrameId = requestAnimationFrame(this.animateStageExit);
  };

  startRoll = (command: GameStageOverlayRollStartCommand): void => {
    this.stopAnimation();
    this.stopResultTimeout();
    this.diceVisible = true;
    this.winnerSide = null;
    this.currentLeftAnchor = command.leftAnchor;
    this.currentRightAnchor = command.rightAnchor;
    this.rollingStartedAt = performance.now();
    this.reducedMotion = shouldReduceOverlayMotion();
    if (this.reducedMotion) {
      this.renderIdleState();
      return;
    }
    this.animationFrameId = requestAnimationFrame(this.animateRoll);
  };

  resolveRoll = (command: GameStageOverlayRollResolveCommand): void => {
    this.stopAnimation();
    this.stopResultTimeout();
    this.diceVisible = true;
    this.resolveStartPose = {
      left: {
        position: this.resources.leftVisual.root.position.clone(),
        quaternion: this.resources.leftVisual.root.quaternion.clone(),
        scale: this.resources.leftVisual.root.scale.x
      },
      right: {
        position: this.resources.rightVisual.root.position.clone(),
        quaternion: this.resources.rightVisual.root.quaternion.clone(),
        scale: this.resources.rightVisual.root.scale.x
      }
    };
    this.currentLeftAnchor = command.leftAnchor ?? this.currentLeftAnchor;
    this.currentRightAnchor = command.rightAnchor ?? this.currentRightAnchor;
    this.resources.leftVisual.value = clampDieValue(command.leftValue);
    this.resources.rightVisual.value = clampDieValue(command.rightValue);
    this.winnerSide = command.winnerSide;
    this.reducedMotion = shouldReduceOverlayMotion();
    if (this.reducedMotion) {
      this.resolveStartPose = null;
      this.renderIdleState();
      return;
    }
    this.resolveStartedAt = performance.now();
    this.animationFrameId = requestAnimationFrame(this.animateResolveSettle);
  };

  dispose = (): void => {
    this.clearScene();
    if (this.resources.renderer.domElement.parentElement === this.resources.mountEl) {
      this.resources.mountEl.removeChild(this.resources.renderer.domElement);
    }
    this.resources.dieGeometry.dispose();
    this.resources.pipRecessGeometry.dispose();
    this.resources.pipFloorGeometry.dispose();
    this.resources.shadowTexture.dispose();
    this.resources.leftVisual.shadowMaterial.dispose();
    this.resources.rightVisual.shadowMaterial.dispose();
    this.resources.leftVisual.pipMaterial.dispose();
    this.resources.rightVisual.pipMaterial.dispose();
    this.resources.leftVisual.pipRecessMaterial.dispose();
    this.resources.rightVisual.pipRecessMaterial.dispose();
    for (const texture of this.resources.leftVisual.materials.textures) {
      texture.dispose();
    }
    for (const material of this.resources.leftVisual.materials.materials) {
      material.dispose();
    }
    for (const texture of this.resources.rightVisual.materials.textures) {
      texture.dispose();
    }
    for (const material of this.resources.rightVisual.materials.materials) {
      material.dispose();
    }
    this.resources.renderer.dispose();
  };
}

export function createGameStageOverlayScene(mountEl: HTMLElement): GameStageOverlaySceneHandle {
  return new GameStageOverlayScene(mountEl);
}
