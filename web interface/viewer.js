import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { OutlinePass } from 'three/addons/postprocessing/OutlinePass.js';

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x77838a);

let mixer = null;
let action = null;

const camera = new THREE.PerspectiveCamera(45, window.innerWidth / window.innerHeight, 0.01, 1000);
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
const pmremGenerator = new THREE.PMREMGenerator(renderer);
scene.environment = pmremGenerator.fromScene(new RoomEnvironment(), 0.04).texture;

const viewer = document.getElementById('laserViewport');
renderer.setSize(viewer.clientWidth, viewer.clientHeight);
viewer.appendChild(renderer.domElement);

const composer = new EffectComposer(renderer);
composer.addPass(new RenderPass(scene, camera));

const outlinePass = new OutlinePass(
  new THREE.Vector2(viewer.clientWidth, viewer.clientHeight),
  scene,
  camera,
);
outlinePass.edgeStrength = 4;
outlinePass.edgeThickness = 2;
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
scene.add(new THREE.HemisphereLight(0xffffff, 0x444444, 3));

let turretPart = null;
let laserPart = null;
let modelAzimuth = 0;
let modelAltitude = 0;

window.setModelPosition = (azimuth, altitude) => {
  if (!Number.isFinite(azimuth) || !Number.isFinite(altitude)) return;
  modelAzimuth = azimuth;
  modelAltitude = altitude;
  if (turretPart) {
    turretPart.rotation.y = THREE.MathUtils.degToRad(modelAzimuth);
  }
  if (laserPart) {
    laserPart.rotation.x = -THREE.MathUtils.degToRad(modelAltitude);
  }
};

function playFireAnimation() {
  if (!action) return false;
  action.reset();
  action.play();
  return true;
}

window.playFireAnimation = playFireAnimation;

import laserModelUrl from './enme_laser.glb?url';

const toonGradient = new THREE.DataTexture(
  new Uint8Array([
    45, 45, 45, 255,
    105, 105, 105, 255,
    175, 175, 175, 255,
    245, 245, 245, 255,
  ]),
  4,
  1,
  THREE.RGBAFormat,
);
toonGradient.magFilter = THREE.NearestFilter;
toonGradient.minFilter = THREE.NearestFilter;
toonGradient.generateMipmaps = false;
toonGradient.needsUpdate = true;

const partColors = {
  Base: 0x596873,
  Turret: 0xe29d25,
  Laser: 0xd9534f,
};

new GLTFLoader().load(laserModelUrl, (gltf) => {
  const model = gltf.scene;
  scene.add(model);

  model.traverse((child) => {
    console.log('Object name:', child.name);
    if (!child.isMesh) return;

    const partName = partColors[child.name] ? child.name : child.parent?.name;
    child.material = new THREE.MeshToonMaterial({
      color: partColors[partName] ?? 0x93a0a9,
      gradientMap: toonGradient,
    });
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

  camera.position.set(0, size * 0.5, size * 1.5);
  controls.target.set(0, 0, 0);
  controls.update();
});

const clock = new THREE.Clock();

function animate() {
  requestAnimationFrame(animate);
  const delta = clock.getDelta();

  if (mixer) mixer.update(delta);

  controls.update();
  composer.render();
}

animate();
