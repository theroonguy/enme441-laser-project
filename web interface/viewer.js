import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { SSAOPass } from 'three/addons/postprocessing/SSAOPass.js';
import { OutlinePass } from 'three/addons/postprocessing/OutlinePass.js';

const CM_TO_METERS = 0.01;
const FIELD_RADIUS_CM = 154;
const MODEL_SCALE = 0.118;
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x30383b);

let mixer = null;
let action = null;

const camera = new THREE.PerspectiveCamera(45, window.innerWidth / window.innerHeight, 0.01, 1000);
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 0.95;
const pmremGenerator = new THREE.PMREMGenerator(renderer);
scene.environment = pmremGenerator.fromScene(new RoomEnvironment(), 0.04).texture;

const viewer = document.getElementById('laserViewport');
renderer.setSize(viewer.clientWidth, viewer.clientHeight);
viewer.appendChild(renderer.domElement);

const composer = new EffectComposer(renderer);
composer.addPass(new RenderPass(scene, camera));

const ssaoPass = new SSAOPass(scene, camera, viewer.clientWidth, viewer.clientHeight, 16);
ssaoPass.kernelRadius = 6;
ssaoPass.maxDistance = 0.12;
composer.addPass(ssaoPass);

const outlinePass = new OutlinePass(
  new THREE.Vector2(viewer.clientWidth, viewer.clientHeight),
  scene,
  camera,
);
outlinePass.edgeStrength = 4;
outlinePass.edgeThickness = 1.5;
outlinePass.edgeGlow = 0;
outlinePass.visibleEdgeColor.set(0xe9f1f3);
outlinePass.hiddenEdgeColor.set(0x56636a);
composer.addPass(outlinePass);

function resizeViewer() {
  const { width, height } = viewer.getBoundingClientRect();
  camera.aspect = width / height;
  camera.updateProjectionMatrix();
  renderer.setSize(width, height);
  composer.setSize(width, height);
}

window.addEventListener('resize', resizeViewer);
resizeViewer();

const controls = new OrbitControls(camera, renderer.domElement);
scene.add(new THREE.HemisphereLight(0xcbd8e2, 0x393633, 0.85));

const keyLight = new THREE.DirectionalLight(0xffedcf, 2.2);
keyLight.position.set(4, 7, 5);
scene.add(keyLight);

const fillLight = new THREE.DirectionalLight(0xb7d2e0, 0.75);
fillLight.position.set(-4, 2, -5);
scene.add(fillLight);

let turretPart = null;
let laserPart = null;
let laserLight = null;
let laserLightVisible = false;
let firingAnimationActive = false;
let modelAzimuth = 0;
let modelAltitude = 0;
let laserBeamBaseZ = null;
let currentLaserTarget = null;
const rotationDamping = 8;
const targetGroup = new THREE.Group();
targetGroup.visible = false;
scene.add(targetGroup);
const targetMeshes = [];
const targetRaycaster = new THREE.Raycaster();
const targetPointer = new THREE.Vector2();

let modelRoot = null;
let modelSize = 1;
let modelFloorY = 0;
let floorGrid = null;
let runViewActive = false;
let closeCameraState = null;
let turretCameraAttached = false;
let turretCameraState = null;
let hoveredTargetLabel = null;
let currentTargets = [];
let currentOrigin = { r: 0, theta: 0 };

function updateHoveredTargetLabel(event) {
  const bounds = renderer.domElement.getBoundingClientRect();
  if (bounds.width === 0 || bounds.height === 0) return;

  targetPointer.set(
    ((event.clientX - bounds.left) / bounds.width) * 2 - 1,
    -((event.clientY - bounds.top) / bounds.height) * 2 + 1,
  );
  targetRaycaster.setFromCamera(targetPointer, camera);
  const hit = targetRaycaster.intersectObjects(targetMeshes, false)[0]?.object;
  const nextLabel = hit?.userData.labelSprite || null;
  if (nextLabel === hoveredTargetLabel) return;
  if (hoveredTargetLabel) hoveredTargetLabel.visible = false;
  hoveredTargetLabel = nextLabel;
  if (hoveredTargetLabel) hoveredTargetLabel.visible = true;
}

function clearHoveredTargetLabel() {
  if (hoveredTargetLabel) hoveredTargetLabel.visible = false;
  hoveredTargetLabel = null;
}

renderer.domElement.addEventListener('pointermove', updateHoveredTargetLabel);
renderer.domElement.addEventListener('pointerdown', updateHoveredTargetLabel);
renderer.domElement.addEventListener('pointerleave', clearHoveredTargetLabel);

window.setLaserVisible = (visible) => {
  laserLightVisible = Boolean(visible);
  if (laserLight) {
    if (laserLightVisible) updateLaserBeamLength();
    laserLight.visible = laserLightVisible;
  }
};

window.setFiringAnimation = (firing) => {
  const active = Boolean(firing);
  if (active === firingAnimationActive) return;
  firingAnimationActive = active;
  if (!action) return;

  if (active) {
    action.reset();
    action.setLoop(THREE.LoopRepeat, Infinity);
    action.play();
  } else {
    action.stop();
    action.setLoop(THREE.LoopOnce, 1);
  }
};

window.setModelPosition = (azimuth, altitude) => {
  if (!Number.isFinite(azimuth) || !Number.isFinite(altitude)) return;
  modelAzimuth = azimuth;
  modelAltitude = altitude;
};

window.setTurretCameraAttached = (attached) => {
  const shouldAttach = Boolean(attached);
  if (shouldAttach === turretCameraAttached) return;

  turretCameraAttached = shouldAttach;
  if (shouldAttach) {
    if (!turretPart) return; // Attachment will be initialized after the model loads.
    turretCameraState = captureCameraState();
    controls.enabled = false;
  } else {
    controls.enabled = true;
    if (turretCameraState) {
      camera.position.copy(turretCameraState.position);
      controls.target.copy(turretCameraState.target);
      camera.far = turretCameraState.far;
      camera.updateProjectionMatrix();
      controls.update();
    }
    turretCameraState = null;
  }
};

function updateTurretCamera() {
  if (!turretCameraAttached || !turretPart) return;

  turretPart.updateWorldMatrix(true, false);
  // Local -Z is behind the turret; the camera looks forward along local +Z.
  camera.position.copy(turretPart.localToWorld(new THREE.Vector3(0, 1.5, -4.5)));
  const lookTarget = turretPart.localToWorld(new THREE.Vector3(0, 0.18, 1));
  camera.up.set(0, 1, 0);
  camera.lookAt(lookTarget);
}

function updateLaserBeamLength() {
  if (!laserLight || !laserPart || laserBeamBaseZ === null) return;

  modelRoot?.updateMatrixWorld(true);
  targetGroup.updateMatrixWorld(true);
  const beamStart = new THREE.Vector3(
    laserLight.position.x,
    laserLight.position.y,
    laserBeamBaseZ,
  ).applyMatrix4(laserPart.matrixWorld);
  const target = targetMeshes.find(
    (marker) => marker.userData.targetName === currentLaserTarget,
  );
  let length = 0;

  if (target) {
    length = beamStart.distanceTo(target.getWorldPosition(new THREE.Vector3()));
  } else if (targetMeshes.length > 0) {
    for (const marker of targetMeshes) {
      length = Math.max(
        length,
        beamStart.distanceTo(marker.getWorldPosition(new THREE.Vector3())),
      );
    }
  } else {
    length = FIELD_RADIUS_CM * 2 * CM_TO_METERS;
  }

  length = Math.max(length + 0.05, 0.05);
  const parentScale = laserPart.getWorldScale(new THREE.Vector3()).z;
  if (!Number.isFinite(parentScale) || parentScale <= 0) return;
  const halfLength = length / (2 * parentScale);
  laserLight.scale.y = halfLength;
  laserLight.position.z = laserBeamBaseZ + halfLength;
}

window.setLaserTarget = (label) => {
  currentLaserTarget = typeof label === 'string' ? label : null;
  updateLaserBeamLength();
};

function updateModelPosition(delta) {
  if (turretPart) {
    const currentAzimuth = turretPart.rotation.y;
    const targetAzimuth = -THREE.MathUtils.degToRad(modelAzimuth);
    const azimuthDifference = THREE.MathUtils.euclideanModulo(
      targetAzimuth - currentAzimuth + Math.PI,
      Math.PI * 2,
    ) - Math.PI;
    turretPart.rotation.y = THREE.MathUtils.damp(
      currentAzimuth,
      currentAzimuth + azimuthDifference,
      rotationDamping,
      delta,
    );
  }

  if (laserPart) {
    laserPart.rotation.x = THREE.MathUtils.damp(
      laserPart.rotation.x,
      THREE.MathUtils.degToRad(modelAltitude),
      rotationDamping,
      delta,
    );
  }
}

function centerCameraOnMeshes(meshes) {
  camera.updateMatrixWorld(true);

  const screenBounds = new THREE.Box2();
  const vertex = new THREE.Vector3();
  const projectedVertex = new THREE.Vector3();
  const screenPoint = new THREE.Vector2();

  for (const mesh of meshes) {
    const positions = mesh.geometry.getAttribute('position');
    for (let i = 0; i < positions.count; i += 1) {
      vertex.fromBufferAttribute(positions, i).applyMatrix4(mesh.matrixWorld);
      projectedVertex.copy(vertex).project(camera);
      screenPoint.set(projectedVertex.x, projectedVertex.y);
      screenBounds.expandByPoint(screenPoint);
    }
  }

  const screenCenter = screenBounds.getCenter(new THREE.Vector2());
  const distance = camera.position.distanceTo(controls.target);
  const halfFovTangent = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
  const correction = new THREE.Vector3()
    .addScaledVector(
      new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 0).normalize(),
      screenCenter.x * distance * camera.aspect * halfFovTangent,
    )
    .addScaledVector(
      new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 1).normalize(),
      screenCenter.y * distance * halfFovTangent,
    );

  camera.position.add(correction);
  controls.target.add(correction);
  controls.update();
}

function captureCameraState() {
  return {
    position: camera.position.clone(),
    target: controls.target.clone(),
    far: camera.far,
  };
}

function frameRunView() {
  if (!modelRoot || !runViewActive) return;

  targetGroup.visible = true;
  modelRoot.updateMatrixWorld(true);
  targetGroup.updateMatrixWorld(true);
  const bounds = new THREE.Box3().setFromObject(modelRoot);
  if (targetGroup.children.length > 0) bounds.expandByObject(targetGroup);
  if (bounds.isEmpty()) return;

  const sphere = bounds.getBoundingSphere(new THREE.Sphere());
  const direction = new THREE.Vector3(0.35, 1, -0.35).normalize();

  const verticalHalfFov = THREE.MathUtils.degToRad(camera.fov / 2);
  const horizontalHalfFov = Math.atan(Math.tan(verticalHalfFov) * camera.aspect);
  const limitingHalfFov = Math.min(verticalHalfFov, horizontalHalfFov);
  const distance = sphere.radius / 1.5 / Math.sin(limitingHalfFov) * 1.05;

  controls.target.copy(sphere.center);
  camera.position.copy(sphere.center).addScaledVector(direction, distance);
  camera.far = Math.max(1000, distance * 4);
  camera.updateProjectionMatrix();
  controls.update();
}

function disposeTargetMarkers() {
  clearHoveredTargetLabel();
  targetMeshes.length = 0;
  for (const marker of targetGroup.children) {
    marker.traverse((object) => {
      object.geometry?.dispose();
      const materials = Array.isArray(object.material)
        ? object.material
        : object.material ? [object.material] : [];
      for (const material of materials) {
        material.map?.dispose();
        material.dispose();
      }
    });
  }
  targetGroup.clear();
}

function createTargetLabel(text, markerSize) {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 128;
  const context = canvas.getContext('2d');
  if (!context) return null;

  context.fillStyle = 'rgba(20, 27, 30, 0.88)';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.fillStyle = '#ffffff';
  context.font = 'bold 52px sans-serif';
  context.textAlign = 'center';
  context.textBaseline = 'middle';
  context.fillText(text, canvas.width / 2, canvas.height / 2, canvas.width - 24);

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({
    map: texture,
    transparent: true,
    depthTest: false,
  }));
  sprite.scale.set(markerSize * 14, markerSize * 4, 1);
  sprite.visible = false;
  return sprite;
}

function rebuildTargetMarkers() {
  disposeTargetMarkers();
  const originRadius = Number.isFinite(currentOrigin.r) && currentOrigin.r > 0
    ? currentOrigin.r
    : Math.max(1, ...currentTargets.map((target) => Number(target?.r) || 0));
  const originTheta = Number.isFinite(currentOrigin.theta) ? currentOrigin.theta : 0;
  let farthestMarker = 0;

  for (const target of currentTargets) {
    if (!target || !Number.isFinite(target.r) || !Number.isFinite(target.theta)) continue;

    const fieldX = target.r * Math.cos(target.theta);
    const fieldZ = target.r * Math.sin(target.theta);
    const originX = originRadius * Math.cos(originTheta);
    const originZ = originRadius * Math.sin(originTheta);
    const deltaX = fieldX - originX;
    const deltaZ = fieldZ - originZ;
    const x = (deltaX * Math.sin(originTheta) - deltaZ * Math.cos(originTheta)) * CM_TO_METERS;
    const z = (-deltaX * Math.cos(originTheta) - deltaZ * Math.sin(originTheta)) * CM_TO_METERS;
    const isGlobe = target.kind === 'globe';
    const markerSize = isGlobe ? 0.05 : 0.04;
    const color = isGlobe ? '#63d9ff' : '#ff765e';
    const height = isGlobe && Number.isFinite(target.z)
      ? target.z * CM_TO_METERS
      : markerSize;
    const y = modelFloorY + height + markerSize;

    const marker = new THREE.Mesh(
      new THREE.SphereGeometry(markerSize, 16, 12),
      new THREE.MeshStandardMaterial({
        color,
        emissive: color,
        emissiveIntensity: 0.35,
        roughness: 0.4,
      }),
    );
    marker.position.set(x, y, z);
    marker.userData.targetName = String(target.label || 'Target');
    targetMeshes.push(marker);
    targetGroup.add(marker);

    const label = createTargetLabel(String(target.label || 'Target'), markerSize);
    if (label) {
      label.position.set(x, y + markerSize * 2, z);
      marker.userData.labelSprite = label;
      targetGroup.add(label);
    }

    farthestMarker = Math.max(farthestMarker, Math.hypot(x, z, height));
  }

  if (floorGrid) {
    const gridScale = Math.max(1, farthestMarker / (modelSize * 2) * 1.15);
    floorGrid.scale.setScalar(runViewActive ? gridScale : 2);
    floorGrid.position.z = 1.52;
  }
  updateLaserBeamLength();
  targetGroup.visible = true;
  if (runViewActive) frameRunView();
}

window.setTargets = (targets, origin) => {
  currentTargets = Array.isArray(targets) ? targets : [];
  currentOrigin = origin && typeof origin === 'object'
    ? origin
    : { r: 0, theta: 0 };
  rebuildTargetMarkers();
};

window.setRunView = (active) => {
  const shouldBeActive = Boolean(active);
  if (shouldBeActive === runViewActive) return;

  runViewActive = shouldBeActive;
  if (runViewActive) {
    closeCameraState = captureCameraState();
    rebuildTargetMarkers();
    turretCameraAttached = true;
  } else {
    turretCameraAttached = false;
    targetGroup.visible = true;
    if (floorGrid) floorGrid.scale.setScalar(1);
    if (closeCameraState) {
      camera.position.copy(closeCameraState.position);
      controls.target.copy(closeCameraState.target);
      camera.far = closeCameraState.far;
      camera.updateProjectionMatrix();
      controls.update();
    }
    closeCameraState = null;
  }
};

function playFireAnimation() {
  if (!action) return false;
  action.reset();
  action.play();
  return true;
}

window.playFireAnimation = playFireAnimation;

// Works with Vite and with a plain static server (the '?url' import is Vite-only).
const laserModelUrl = new URL('./enme_laser.glb', import.meta.url).href;

const modelMaterial = new THREE.MeshStandardMaterial({
  color: 0x7b858a,
  roughness: 0.62,
  metalness: 0.22,
});

new GLTFLoader().load(laserModelUrl, (gltf) => {
  const model = gltf.scene;
  model.scale.setScalar(MODEL_SCALE);
  modelRoot = model;
  scene.add(model);

  laserLight = model.getObjectByName('Light');
  if (!laserLight) {
    console.error('The GLB model is missing its Light object.');
  } else {
    laserBeamBaseZ = laserLight.position.z - laserLight.scale.y;
  }

  const laserLightMeshes = new Set();
  laserLight?.traverse((child) => {
    if (child.isMesh) laserLightMeshes.add(child);
  });

  model.traverse((child) => {
    console.log('Object name:', child.name);
    if (!child.isMesh) return;

    if (!laserLightMeshes.has(child)) {
      child.material = modelMaterial;
      outlinePass.selectedObjects.push(child);
    }
  });
  window.setLaserVisible(laserLightVisible);

  turretPart = model.getObjectByName('Turret');
  laserPart = model.getObjectByName('Laser');
  window.setModelPosition(modelAzimuth, modelAltitude);

  if (gltf.animations.length > 0) {
    console.log('Available animations:', gltf.animations.map(a => a.name));

    mixer = new THREE.AnimationMixer(model);
    action = mixer.clipAction(gltf.animations[0]);
    action.setLoop(THREE.LoopOnce);
    action.clampWhenFinished = true;
    if (firingAnimationActive) {
      action.setLoop(THREE.LoopRepeat, Infinity);
      action.play();
    }
    mixer.addEventListener('finished', (event) => {
      if (event.action !== action) return;
      action.stop();
      window.setModelPosition(modelAzimuth, modelAltitude);
    });
  }

  const box = new THREE.Box3();
  const framingMeshes = [];
  model.updateMatrixWorld(true);
  model.traverse((child) => {
    if (child.isMesh && !laserLightMeshes.has(child)) {
      framingMeshes.push(child);
      box.expandByObject(child);
    }
  });
  const center = box.getCenter(new THREE.Vector3());
  modelSize = box.getSize(new THREE.Vector3()).length();
  modelFloorY = box.min.y - 0.015;

  floorGrid = new THREE.GridHelper(modelSize * 4, 30, 0x5c686b, 0x3c474a);
  floorGrid.position.set(center.x, modelFloorY, center.z);
  scene.add(floorGrid);

  const horizontalDistance = modelSize * 0.82;
  const orbitOffset = horizontalDistance / Math.sqrt(2);
  camera.position.set(
    center.x + orbitOffset,
    center.y + horizontalDistance / 3,
    center.z + orbitOffset,
  );
  controls.target.copy(center);
  controls.update();
  centerCameraOnMeshes(framingMeshes);
  if (turretCameraAttached) {
    turretCameraState = captureCameraState();
    controls.enabled = false;
  }
  if (runViewActive) closeCameraState = captureCameraState();
  rebuildTargetMarkers();
});

const clock = new THREE.Clock();

function animate() {
  requestAnimationFrame(animate);
  const delta = clock.getDelta();

  if (mixer) mixer.update(delta);
  updateModelPosition(delta);

  if (turretCameraAttached) updateTurretCamera();
  else controls.update();
  composer.render();
}

animate();
