import {
  AmbientLight, BufferAttribute, BufferGeometry, Color, DirectionalLight,
  EdgesGeometry, GridHelper, Group, LineBasicMaterial, LineSegments, Mesh,
  BoxGeometry, MeshStandardMaterial, OrthographicCamera, Raycaster, Scene, TOUCH, MOUSE, Vector2, Vector3, WebGLRenderer,
} from 'three';
import { overlayOffset } from './geometry.js';
import { defaultModelColor } from './model-color.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { smoothNormals } from './smooth-normals.js';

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
  // One surface for each color of the design. A plain model has the single color picked in the preview.
  let palette = [];
  let activeModel;
  let activeHighlight;
  let highlightObjects = [];
  const direction = new Vector3(1.15, -1.45, 1.13).normalize();
  const framingCenter = new Vector3();

  let floor;
  let onRender;
  function render() {
    // Seen from below, the light comes along and the grid does not lie in front of the model.
    const below = camera.position.z < controls.target.z;
    key.position.z = below ? -9 : 9;
    if (floor) floor.visible = !below;
    renderer.render(scene, camera);
    onRender?.();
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
  /** The other side of the model, for lettering on the face that lies on the bed. */
  function turnOver() {
    const view = camera.position.clone().sub(controls.target);
    frame(view.z < 0 ? direction : new Vector3(direction.x, direction.y, -direction.z));
  }
  const observer = new ResizeObserver(resize);
  observer.observe(container);
  controls.addEventListener('change', render);

  /** Where a part stands in the preview, against the coordinates it was designed in. */
  function shiftOf(part = 1) {
    const { origin = [0, 0, 0], place = [0, 0, 0] } = activeModel?.parts?.[part - 1] ?? { origin: activeModel?.origin };
    return new Vector3(...origin).sub(new Vector3(...place));
  }
  function partAt(face) {
    let end = 0;
    for (const { part, triangles } of activeModel?.regions ?? []) if (face < (end += triangles)) return part;
    return 1;
  }

  function addMesh(model, surface, outline, offset = [0, 0, 0], order = 0) {
    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new BufferAttribute(model.positions, 3));
    geometry.setAttribute('normal', new BufferAttribute(smoothNormals(model.positions, { joints: model.joints }), 3));
    if (Array.isArray(surface)) {
      let start = 0;
      for (const { color, triangles } of model.regions) {
        geometry.addGroup(start, triangles * 3, Math.min(color, surface.length) - 1);
        start += triangles * 3;
      }
    }
    const mesh = new Mesh(geometry, surface);
    // On a sculpted model with this much detail the outlines would cover the surface.
    const edges = new LineSegments(model.triangles > 60_000 ? new BufferGeometry() : new EdgesGeometry(geometry, 25), outline);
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
    // A feature is measured from the middle of its own part.
    highlightObjects = feature?.positions.length ? addMesh(feature, selectionFill, selectionEdge, activeModel?.parts?.[(feature.part ?? 1) - 1]?.place, 10) : [];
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
    modelMesh = null;
    if (model.positions.length) [modelMesh] = addMesh(model, comparison ? activeOverlay : palette.length && model.regions?.length ? palette : material, comparison ? activeOutline : wireMaterial);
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
    floor = grid;
    highlightObjects = [];
    setHighlight(highlighted);
    frame(viewDirection);
  }

  /** The filament colors of the design, in order. Call it before setModel when their number changes. */
  function setPalette(colors) {
    while (palette.length > colors.length) palette.pop().dispose();
    colors.forEach((color, index) => {
      palette[index] ??= new MeshStandardMaterial({ roughness: 0.52 });
      palette[index].color.set(color);
    });
    render();
  }

  function setColors(current, comparison) {
    material.color.set(current);
    activeOverlay.color.set(current);
    activeOutline.color.set(current);
    otherOverlay.color.set(comparison);
    otherOutline.color.set(comparison);
    render();
  }

  // --- Pointing at the model ---
  // Points going in and out are in the design's own coordinates. The picture is shifted to sit on the grid.
  const ray = new Raycaster();
  const markLines = new Group();
  const markEdge = new LineBasicMaterial({ color: '#ffb35c', depthTest: false, transparent: true });
  scene.add(markLines);
  let modelMesh;

  function hit(x, y) {
    if (!modelMesh) return null;
    const { clientWidth, clientHeight } = container;
    ray.setFromCamera(new Vector2(x / clientWidth * 2 - 1, 1 - y / clientHeight * 2), camera);
    const [found] = ray.intersectObject(modelMesh, false);
    if (!found) return null;
    const normal = found.face.normal;
    const axis = ['x', 'y', 'z'].reduce((best, name) => Math.abs(normal[name]) > Math.abs(normal[best]) ? name : best);
    const part = partAt(found.faceIndex);
    return { part, at: found.point.clone().add(shiftOf(part)), facing: (normal[axis] < 0 ? '-' : '+') + axis };
  }
  const plain = ({ x, y, z }) => ({ x, y, z });
  const named = part => activeModel?.parts?.length > 1 ? { part } : {};

  function pickPoint(x, y) {
    const found = hit(x, y);
    return found && { at: plain(found.at), facing: found.facing, ...named(found.part) };
  }

  /** The part of the surface inside a box drawn on the screen. */
  function pickArea(left, top, right, bottom) {
    const steps = 8;
    let hits = [];
    for (let row = 0; row <= steps; row++) for (let column = 0; column <= steps; column++) {
      const found = hit(left + (right - left) * column / steps, top + (bottom - top) * row / steps);
      if (found) hits.push(found);
    }
    if (!hits.length) return null;
    // A box over several parts belongs to the one it covers most.
    const share = {};
    for (const { part } of hits) share[part] = (share[part] ?? 0) + 1;
    const part = Number(Object.keys(share).reduce((a, b) => share[b] > share[a] ? b : a));
    hits = hits.filter(found => found.part === part);
    const min = hits.reduce((low, { at }) => low.min(at), hits[0].at.clone());
    const max = hits.reduce((high, { at }) => high.max(at), hits[0].at.clone());
    const count = {};
    for (const { facing } of hits) count[facing] = (count[facing] ?? 0) + 1;
    return { at: plain(min.clone().add(max).multiplyScalar(0.5)), area: { min: plain(min), max: plain(max) }, facing: Object.keys(count).reduce((a, b) => count[b] > count[a] ? b : a), ...named(part) };
  }

  function project(point, part) {
    const place = new Vector3(point.x, point.y, point.z).sub(shiftOf(part)).project(camera);
    return { x: (place.x + 1) / 2 * container.clientWidth, y: (1 - place.y) / 2 * container.clientHeight };
  }

  /** One finger points while marking. Two fingers still turn and zoom. */
  function setMarking(on) {
    controls.touches = { ONE: on ? -1 : TOUCH.ROTATE, TWO: on ? TOUCH.DOLLY_ROTATE : TOUCH.DOLLY_PAN };
    controls.mouseButtons = { LEFT: on ? -1 : MOUSE.ROTATE, MIDDLE: MOUSE.DOLLY, RIGHT: on ? MOUSE.ROTATE : MOUSE.PAN };
    // A flat board is much easier to point at from straight above, or from below when it was turned over.
    const [width, depth, height] = activeModel?.dimensions ?? [];
    if (on && height < Math.min(width, depth) * 0.3) {
      frame(new Vector3(0, -0.001, camera.position.z < controls.target.z ? -1 : 1).normalize());
      camera.zoom = Math.max(1, 0.92 * Math.min((camera.right - camera.left) / width, (camera.top - camera.bottom) / depth));
      camera.updateProjectionMatrix();
      render();
    }
  }

  function showAreas(areas) {
    for (const item of [...markLines.children]) { item.geometry.dispose(); markLines.remove(item); }
    for (const { min, max, part } of areas) {
      const size = ['x', 'y', 'z'].map(axis => Math.max(max[axis] - min[axis], 0.2) + 0.4);
      const solid = new BoxGeometry(...size);
      const outline = new LineSegments(new EdgesGeometry(solid), markEdge);
      solid.dispose();
      outline.position.set((min.x + max.x) / 2, (min.y + max.y) / 2, (min.z + max.z) / 2).sub(shiftOf(part));
      outline.renderOrder = 20;
      markLines.add(outline);
    }
    render();
  }

  return { setModel, setHighlight, setColors, setPalette, reset, turnOver, canvas: renderer.domElement, pickPoint, pickArea, project, setMarking, showAreas, onRender: callback => { onRender = callback; } };
}
