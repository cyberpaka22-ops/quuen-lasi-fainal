import * as THREE from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';

export function mountMonochromeScene(canvas, options = {}) {
  if (!canvas) return () => {};

  const offsetX = typeof options.offsetX === 'number' ? options.offsetX : 0;

  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      alpha: false,
      powerPreference: 'high-performance'
    });
  } catch {
    return () => {};
  }

  const gl = renderer.getContext();
  const dbg = gl.getExtension('WEBGL_debug_renderer_info');
  const gpuName = dbg ? String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) || '') : '';
  const isSoftwareGl = /SwiftShader|llvmpipe|Software Rasterizer/i.test(gpuName);

  if (isSoftwareGl) {
    renderer.dispose();
    renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: false,
      alpha: false,
      powerPreference: 'low-power'
    });
  }

  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, isSoftwareGl ? 1 : 2));
  renderer.setSize(window.innerWidth, window.innerHeight, false);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.15;

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x050505);
  scene.fog = new THREE.FogExp2(0x050505, 0.045);

  const pmrem = new THREE.PMREMGenerator(renderer);
  const envTex = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  scene.environment = envTex;
  scene.environmentIntensity = 0.65;

  const camera = new THREE.PerspectiveCamera(42, window.innerWidth / window.innerHeight, 0.1, 100);
  camera.position.set(0, 0.35, 9.2);

  // Neutral monochrome 3-point lighting
  const keyLight = new THREE.DirectionalLight(0xffffff, 2.4);
  keyLight.position.set(5, 7, 6);
  scene.add(keyLight);

  const fillLight = new THREE.DirectionalLight(0xd4d4d8, 0.9);
  fillLight.position.set(-6, -3, 4);
  scene.add(fillLight);

  const rimLight = new THREE.DirectionalLight(0xffffff, 1.4);
  rimLight.position.set(0, 4, -7);
  scene.add(rimLight);

  // Composite architectural centerpiece
  const coreGroup = new THREE.Group();
  coreGroup.position.set(offsetX, 0, 0);
  scene.add(coreGroup);

  const innerGeo = new THREE.IcosahedronGeometry(1.38, 1);
  const innerMat = new THREE.MeshStandardMaterial({
    color: 0x0f0f11,
    metalness: 0.92,
    roughness: 0.18,
    flatShading: true
  });
  const innerCore = new THREE.Mesh(innerGeo, innerMat);
  coreGroup.add(innerCore);

  const wireGeo = new THREE.IcosahedronGeometry(1.76, 1);
  const wireMat = new THREE.MeshBasicMaterial({
    color: 0xffffff,
    wireframe: true,
    transparent: true,
    opacity: 0.22
  });
  const wireCage = new THREE.Mesh(wireGeo, wireMat);
  coreGroup.add(wireCage);

  const ringMatSilver = new THREE.MeshStandardMaterial({
    color: 0xe4e4e7,
    metalness: 0.88,
    roughness: 0.25
  });
  const ringMatGraphite = new THREE.MeshStandardMaterial({
    color: 0x3f3f46,
    metalness: 0.85,
    roughness: 0.35
  });

  const ring1Geo = new THREE.TorusGeometry(2.35, 0.024, 16, 96);
  const ring1 = new THREE.Mesh(ring1Geo, ringMatSilver);
  ring1.rotation.set(Math.PI * 0.36, Math.PI * 0.12, 0);
  coreGroup.add(ring1);

  const ring2Geo = new THREE.TorusGeometry(2.85, 0.018, 16, 96);
  const ring2 = new THREE.Mesh(ring2Geo, ringMatGraphite);
  ring2.rotation.set(-Math.PI * 0.28, Math.PI * 0.4, 0.2);
  coreGroup.add(ring2);

  const ring3Geo = new THREE.TorusGeometry(3.35, 0.014, 12, 96);
  const ring3 = new THREE.Mesh(ring3Geo, ringMatSilver);
  ring3.rotation.set(Math.PI * 0.48, -Math.PI * 0.25, 0);
  coreGroup.add(ring3);

  // Monochrome instanced orbital nodes
  const NODE_COUNT = isSoftwareGl ? 36 : 72;
  const nodeGeo = new THREE.OctahedronGeometry(0.055, 0);
  const nodeMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    metalness: 0.5,
    roughness: 0.3
  });
  const nodesMesh = new THREE.InstancedMesh(nodeGeo, nodeMat, NODE_COUNT);
  const dummy = new THREE.Object3D();
  const goldenRatio = (1 + Math.sqrt(5)) / 2;

  for (let i = 0; i < NODE_COUNT; i++) {
    const t = i / NODE_COUNT;
    const inclination = Math.acos(1 - 2 * t);
    const azimuth = 2 * Math.PI * goldenRatio * i;
    const radius = 3.8 + (i % 3) * 0.45;
    dummy.position.set(
      radius * Math.sin(inclination) * Math.cos(azimuth),
      radius * Math.sin(inclination) * Math.sin(azimuth),
      radius * Math.cos(inclination)
    );
    const scale = 0.65 + (i % 4) * 0.25;
    dummy.scale.setScalar(scale);
    dummy.updateMatrix();
    nodesMesh.setMatrixAt(i, dummy.matrix);
  }
  nodesMesh.instanceMatrix.needsUpdate = true;
  nodesMesh.computeBoundingSphere();
  coreGroup.add(nodesMesh);

  let pointerX = 0;
  let pointerY = 0;
  const onPointerMove = (e) => {
    pointerX = (e.clientX / window.innerWidth) * 2 - 1;
    pointerY = -(e.clientY / window.innerHeight) * 2 + 1;
  };
  window.addEventListener('pointermove', onPointerMove, { passive: true });

  const onResize = () => {
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight, false);
  };
  window.addEventListener('resize', onResize, { passive: true });

  let rafId = 0;
  let timerId = 0;
  let disposed = false;
  let prevTime = performance.now();

  const afterDraw = (fn) => {
    if (isSoftwareGl) {
      timerId = window.setTimeout(() => {
        rafId = requestAnimationFrame(fn);
      }, 33);
    } else {
      rafId = requestAnimationFrame(fn);
    }
  };

  const renderFrame = (now) => {
    if (disposed) return;
    const dt = Math.min((now - prevTime) * 0.001, 0.1);
    prevTime = now;

    innerCore.rotation.y += dt * 0.22;
    innerCore.rotation.x += dt * 0.08;
    wireCage.rotation.y -= dt * 0.14;
    ring1.rotation.z += dt * 0.18;
    ring2.rotation.z -= dt * 0.12;
    ring3.rotation.x += dt * 0.09;
    nodesMesh.rotation.y += dt * 0.06;

    const targetCamX = pointerX * 0.55;
    const targetCamY = 0.35 + pointerY * 0.35;
    camera.position.x = THREE.MathUtils.damp(camera.position.x, targetCamX, 4, dt);
    camera.position.y = THREE.MathUtils.damp(camera.position.y, targetCamY, 4, dt);
    camera.lookAt(offsetX * 0.35, 0, 0);

    renderer.render(scene, camera);
    afterDraw(renderFrame);
  };

  rafId = requestAnimationFrame(renderFrame);

  return function dispose() {
    disposed = true;
    cancelAnimationFrame(rafId);
    clearTimeout(timerId);
    window.removeEventListener('pointermove', onPointerMove);
    window.removeEventListener('resize', onResize);
    innerGeo.dispose();
    innerMat.dispose();
    wireGeo.dispose();
    wireMat.dispose();
    ring1Geo.dispose();
    ring2Geo.dispose();
    ring3Geo.dispose();
    ringMatSilver.dispose();
    ringMatGraphite.dispose();
    nodeGeo.dispose();
    nodeMat.dispose();
    envTex.dispose();
    pmrem.dispose();
    renderer.dispose();
  };
}
