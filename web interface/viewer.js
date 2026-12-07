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
let modelAzimuth = 0;
let modelAltitude = 0;
const rotationDamping = 8;

window.setModelPosition = (azimuth, altitude) => {
  if (!Number.isFinite(azimuth) || !Number.isFinite(altitude)) return;
  modelAzimuth = azimuth;
  modelAltitude = altitude;
};

function updateModelPosition(delta) {
  if (turretPart) {
    const currentAzimuth = turretPart.rotation.y;
    const targetAzimuth = THREE.MathUtils.degToRad(modelAzimuth);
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

function playFireAnimation() {
  if (!action) return false;
  action.reset();
  action.play();
  return true;
}

window.playFireAnimation = playFireAnimation;

import laserModelUrl from './enme_laser.glb?url';

const modelMaterial = new THREE.MeshStandardMaterial({
  color: 0x7b858a,
  roughness: 0.62,
  metalness: 0.22,
});

new GLTFLoader().load(laserModelUrl, (gltf) => {
  const model = gltf.scene;
  scene.add(model);

  model.traverse((child) => {
    console.log('Object name:', child.name);
    if (!child.isMesh) return;

    child.material = modelMaterial;
    outlinePass.selectedObjects.push(child);
  });

  turretPart = model.getObjectByName('Turret');
  laserPart = model.getObjectByName('Laser');
  window.setModelPosition(modelAzimuth, modelAltitude);

  if (gltf.animations.length > 0) {
    console.log('Available animations:', gltf.animations.map(a => a.name));

    mixer = new THREE.AnimationMixer(model);
    action = mixer.clipAction(gltf.animations[0]);
    action.setLoop(THREE.LoopOnce);
    action.clampWhenFinished = true;
    mixer.addEventListener('finished', (event) => {
      if (event.action !== action) return;
      action.stop();
      window.setModelPosition(modelAzimuth, modelAltitude);
    });
  }

  const box = new THREE.Box3().setFromObject(model);
  const center = box.getCenter(new THREE.Vector3());
  const size = box.getSize(new THREE.Vector3()).length();
  model.position.sub(center);

  const floorGrid = new THREE.GridHelper(size * 4, 30, 0x5c686b, 0x3c474a);
  floorGrid.position.y = box.min.y - center.y - 0.015;
  scene.add(floorGrid);

  const horizontalDistance = size * 1.05;
  const orbitOffset = horizontalDistance / Math.sqrt(2);
  camera.position.set(orbitOffset, size * 0.35, orbitOffset);
  controls.target.set(0, 0, 0);
  controls.update();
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
