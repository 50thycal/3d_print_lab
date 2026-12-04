import {
  AmbientLight, BufferAttribute, BufferGeometry, Color, DirectionalLight,
  EdgesGeometry, GridHelper, Group, LineBasicMaterial, LineSegments, Mesh,
  MeshStandardMaterial, OrthographicCamera, Scene, Vector3, WebGLRenderer,
} from 'three';
import { overlayOffset } from './geometry.js';
import { defaultModelColor } from './model-color.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

export function createViewer(container) {
  const scene = new Scene();
  const background = new Color('#202a29');
  scene.background = background;
  const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 5000);
  camera.up.set(0, 0, 1);
  const renderer = new WebGLRenderer({ antialias: true, powerPreference: 'low-power' });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.domElement.setAttribute('aria-label', 'Interactive 3D preview');
  container.prepend(renderer.domElement);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.minZoom = 0.35;
  controls.maxZoom = 5;
  const world = new Group();
  scene.add(world);
  scene.add(new AmbientLight('#ecffe9', 1.6));
  const key = new DirectionalLight('#fffbe4', 2.6);
  key.position.set(-3, -5, 9);
  scene.add(key);
  const fill = new DirectionalLight('#cbe6ec', 0.9);
  fill.position.set(5, 3, 4);
  scene.add(fill);
  const material = new MeshStandardMaterial({ color: defaultModelColor, roughness: 0.52 });
  const wireMaterial = new LineBasicMaterial({ color: '#222b16', transparent: true, opacity: 0.67 });
  let span = 100;
  const activeOverlay = new MeshStandardMaterial({
    color: defaultModelColor, roughness: 0.53, transparent: true, opacity: 0.66, depthWrite: false,
  });
  const otherOverlay = new MeshStandardMaterial({
    color: '#65d8ff', roughness: 0.53, transparent: true, opacity: 0.47, depthWrite: false,
  });
  const activeOutline = new LineBasicMaterial({ color: '#cbea79', depthTest: false, transparent: true, opacity: 0.72 });
  const otherOutline = new LineBasicMaterial({ color: '#67dcff', depthTest: false, transparent: true, opacity: 0.82 });
  const selectionFill = new MeshStandardMaterial({ color: '#ff962e', emissive: '#692505', transparent: true, opacity: 0.52, depthTest: false, depthWrite: false });
  const selectionEdge = new LineBasicMaterial({ color: '#ffd19a', depthTest: false, transparent: true, opacity: 0.92 });
  let activeModel;
  let activeHighlight;
  let highlightObjects = [];
  const direction = new Vector3(1.15, -1.45, 1.13).normalize();
  const framingCenter = new Vector3();

  function render() {
    renderer.render(scene, camera);
  }
  function resize() {
    const width = container.clientWidth;
    const viewportHeight = container.clientHeight;
    if (!width || !viewportHeight) return;
    const aspect = width / viewportHeight;
    const vertical = span / Math.min(aspect, 1);
    camera.left = -vertical * aspect / 2;
    camera.right = -camera.left;
    camera.bottom = -vertical / 2;
    camera.top = -camera.bottom;
    camera.updateProjectionMatrix();
    renderer.setSize(width, viewportHeight, false);
    render();
  }
  function frame(viewDirection) {
    camera.zoom = 1;
    controls.target.copy(framingCenter);
    camera.position.copy(controls.target).addScaledVector(viewDirection, span * 3);
    controls.update();
    resize();
  }
  const reset = () => frame(direction);
  const observer = new ResizeObserver(resize);
  observer.observe(container);
  controls.addEventListener('change', render);

  function addMesh(model, surface, outline, offset = [0, 0, 0], order = 0) {
    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new BufferAttribute(model.positions, 3));
    geometry.computeVertexNormals();
    const mesh = new Mesh(geometry, surface);
    const edges = new LineSegments(new EdgesGeometry(geometry, 25), outline);
    mesh.position.fromArray(offset);
    edges.position.fromArray(offset);
    mesh.renderOrder = order;
    edges.renderOrder = order + 2;
    world.add(mesh, edges);
    return [mesh, edges];
  }

  function setHighlight(feature) {
    for (const item of highlightObjects) {
      item.geometry.dispose();
      world.remove(item);
    }
    activeHighlight = feature;
    highlightObjects = feature?.positions.length ? addMesh(feature, selectionFill, selectionEdge, undefined, 10) : [];
    render();
  }

  function setModel(model, comparison, preserveView = false) {
    const highlighted = model === activeModel ? activeHighlight : null;
    activeModel = model;
    const viewDirection = preserveView ? camera.position.clone().sub(controls.target).normalize() : direction;
    for (const item of [...world.children]) {
      item.geometry.dispose();
      if (item.isGridHelper || item.type === 'GridHelper') item.material.dispose();
      world.remove(item);
    }
    if (model.positions.length) addMesh(model, comparison ? activeOverlay : material, comparison ? activeOutline : wireMaterial);
    const min = model.dimensions.map((value, axis) => axis === 2 ? 0 : -value / 2);
    const max = model.dimensions.map((value, axis) => axis === 2 ? value : value / 2);
    if (comparison?.positions.length) {
      const offset = overlayOffset(model, comparison);
      addMesh(comparison, otherOverlay, otherOutline, offset, 1);
      comparison.dimensions.forEach((value, axis) => {
        min[axis] = Math.min(min[axis], offset[axis] + (axis === 2 ? 0 : -value / 2));
        max[axis] = Math.max(max[axis], offset[axis] + (axis === 2 ? value : value / 2));
      });
    }
    framingCenter.fromArray(min.map((value, axis) => (value + max[axis]) / 2));
    const longest = Math.max(...max.map((value, axis) => value - min[axis]));
    span = Math.max(longest * 1.56, 1);
    const cell = longest >= 60 ? 10 : longest >= 22 ? 5 : longest >= 4 ? 1 : 0.2;
    const grid = new GridHelper(cell * 40, 40, '#677872', '#43514e');
    grid.rotation.x = Math.PI / 2;
    grid.position.z = -0.02;
    world.add(grid);
    highlightObjects = [];
    setHighlight(highlighted);
    frame(viewDirection);
  }

  function setColors(current, comparison) {
    material.color.set(current);
    activeOverlay.color.set(current);
    activeOutline.color.set(current);
    otherOverlay.color.set(comparison);
    otherOutline.color.set(comparison);
    render();
  }

  return { setModel, setHighlight, setColors, reset };
}
