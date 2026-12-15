import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { SSAOPass } from 'three/addons/postprocessing/SSAOPass.js';
import { OutlinePass } from 'three/addons/postprocessing/OutlinePass.js';

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x30383b);

let mixer = null;
let action = null;

const camera = new THREE.PerspectiveCamera(45, window.innerWidth / window.innerHeight, 0.01, 1000);
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 0.85;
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
const rotationDamping = 8;

window.setLaserVisible = (visible) => {
  laserLightVisible = Boolean(visible);
  if (laserLight) laserLight.visible = laserLightVisible;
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
      -THREE.MathUtils.degToRad(modelAltitude),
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
  scene.add(model);

  laserLight = model.getObjectByName('Light');
  if (!laserLight) {
    console.error('The GLB model is missing its Light object.');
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
  const size = box.getSize(new THREE.Vector3()).length();

  const floorGrid = new THREE.GridHelper(size * 4, 30, 0x5c686b, 0x3c474a);
  floorGrid.position.set(center.x, box.min.y - 0.015, center.z);
  scene.add(floorGrid);

  const horizontalDistance = size * 0.82;
  const orbitOffset = horizontalDistance / Math.sqrt(2);
  camera.position.set(
    center.x + orbitOffset,
    center.y + horizontalDistance / 3,
    center.z + orbitOffset,
  );
  controls.target.copy(center);
  controls.update();
  centerCameraOnMeshes(framingMeshes);
});

const clock = new THREE.Clock();

function animate() {
  requestAnimationFrame(animate);
  const delta = clock.getDelta();

  if (mixer) mixer.update(delta);
  updateModelPosition(delta);

  controls.update();
  composer.render();
}

animate();
