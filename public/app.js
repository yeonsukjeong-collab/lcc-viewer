import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import * as GaussianSplats3D from '@mkkellogg/gaussian-splats-3d';

const CATEGORY_COLORS = {
  general: 0x4f9dff,
  tree: 0x2ecc71,
  hazard: 0xff5d5d,
  landmark: 0xffc94f,
  todo: 0x7ee787,
};

const CATEGORY_LABELS = {
  general: '일반',
  tree: '나무',
  hazard: '위험/이슈',
  landmark: '랜드마크',
  todo: '작업 필요',
};

// ---------- data ----------

const [meta, stats, trajectory, annotations, lodOptions] = await Promise.all([
  fetchJson('/api/meta'),
  fetchJson('/api/stats'),
  fetchJson('/api/trajectory'),
  fetchJson('/api/annotations'),
  fetchJson('/api/lod-options'),
]);

async function fetchJson(url, opts) {
  const res = await fetch(url, opts);
  if (!res.ok) throw new Error(`${url} -> ${res.status}`);
  return res.headers.get('content-length') === '0' || res.status === 204 ? null : res.json();
}

let annotationList = annotations;

// ---------- header / tabs ----------

document.getElementById('scene-name').textContent = meta.name;
document.getElementById('scene-desc').textContent = meta.createTime ? `촬영일시: ${meta.createTime}` : '';

document.querySelectorAll('.tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
    btn.classList.add('active');
    document.getElementById(`tab-${btn.dataset.tab}`).classList.add('active');
  });
});

renderStats();
renderMeta();
renderAnnotationSidebar();

function row(k, v) {
  return `<div class="row"><span class="k">${k}</span><span class="v">${v}</span></div>`;
}

function formatDuration(sec) {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  return [h, m, s].map((n) => String(n).padStart(2, '0')).join(':');
}

function renderStats() {
  const el = document.getElementById('stats-list');
  const bb = stats.boundingBox;
  const size = bb ? [bb.max[0] - bb.min[0], bb.max[1] - bb.min[1], bb.max[2] - bb.min[2]] : null;
  el.innerHTML = [
    row('포즈(프레임) 수', stats.poseCount.toLocaleString()),
    row('촬영 시간', formatDuration(stats.durationSec)),
    row('이동 거리', `${stats.pathLengthMeters.toFixed(2)} m`),
    row('평균 속도', `${stats.avgSpeedMps.toFixed(3)} m/s (${(stats.avgSpeedMps * 3.6).toFixed(2)} km/h)`),
    size ? row('궤적 범위 (X×Y×Z)', `${size[0].toFixed(1)} × ${size[1].toFixed(1)} × ${size[2].toFixed(1)} m`) : '',
    row('주석 개수', annotationList.length),
    row('나무 개수', annotationList.filter((a) => a.category === 'tree').length),
  ].join('');
}

function renderMeta() {
  const el = document.getElementById('meta-list');
  const bytesToMb = (b) => (b == null ? '-' : `${(b / 1024 / 1024).toFixed(1)} MB`);
  el.innerHTML = [
    row('씬 이름', meta.name),
    row('데이터 타입', meta.dataType ?? '-'),
    row('총 스플랫 수', meta.totalSplats?.toLocaleString() ?? '-'),
    row('LOD 레벨', meta.totalLevel ?? '-'),
    row('인코딩', meta.encoding ?? '-'),
    row('품질', meta.fileType ?? '-'),
    row('data.bin', bytesToMb(meta.fileSizes?.['data.bin'])),
    row('shcoef.bin', bytesToMb(meta.fileSizes?.['shcoef.bin'])),
    row('collision.lci', bytesToMb(meta.fileSizes?.['collision.lci'])),
    row('environment.bin', bytesToMb(meta.fileSizes?.['environment.bin'])),
  ].join('');
  el.insertAdjacentHTML(
    'beforeend',
    `<p class="attribution">Data Organization Format originated from XGRIDS
      (<a href="https://github.com/xgrids/LCCWhitepaper" target="_blank" rel="noopener">LCC Whitepaper</a>)</p>`
  );
}

// ---------- three.js scene ----------

const viewport = document.getElementById('viewport');
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x12151a);

const camera = new THREE.PerspectiveCamera(55, viewport.clientWidth / viewport.clientHeight, 0.05, 5000);

const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(window.devicePixelRatio);
renderer.setSize(viewport.clientWidth, viewport.clientHeight);
viewport.appendChild(renderer.domElement);

const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;

scene.add(new THREE.AmbientLight(0xffffff, 0.9));
const dirLight = new THREE.DirectionalLight(0xffffff, 0.6);
dirLight.position.set(5, 10, 7);
scene.add(dirLight);

const grid = new THREE.GridHelper(200, 40, 0x2c333f, 0x1e232b);
scene.add(grid);

// Capture data is Z-up; rotate the whole scene so it displays Y-up.
const root = new THREE.Group();
root.rotation.x = -Math.PI / 2;
scene.add(root);

// 3D Gaussian Splat point cloud, decoded server-side from the LCC data into a
// standard .ply (see lcc-decoder.js). Loaded on demand since even the
// coarsest LOD is tens of MB.
const splatViewer = new GaussianSplats3D.DropInViewer({
  gpuAcceleratedSort: false,
  sharedMemoryForWorkers: false,
  logLevel: GaussianSplats3D.LogLevel.None,
});
root.add(splatViewer);
let splatSceneLoaded = false;

// Trajectory as colored points + connecting line, color ramp = capture time.
const colorStart = new THREE.Color(0x4f9dff);
const colorEnd = new THREE.Color(0xffc94f);

const positions = new Float32Array(trajectory.length * 3);
const colors = new Float32Array(trajectory.length * 3);
trajectory.forEach((p, idx) => {
  positions[idx * 3] = p.position[0];
  positions[idx * 3 + 1] = p.position[1];
  positions[idx * 3 + 2] = p.position[2];
  const t = trajectory.length > 1 ? idx / (trajectory.length - 1) : 0;
  const c = colorStart.clone().lerp(colorEnd, t);
  colors[idx * 3] = c.r;
  colors[idx * 3 + 1] = c.g;
  colors[idx * 3 + 2] = c.b;
});

const lineGeom = new THREE.BufferGeometry();
lineGeom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
lineGeom.setAttribute('color', new THREE.BufferAttribute(colors, 3));
const line = new THREE.Line(lineGeom, new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.55 }));
root.add(line);

const pointsGeom = new THREE.BufferGeometry();
pointsGeom.setAttribute('position', new THREE.BufferAttribute(positions.slice(), 3));
pointsGeom.setAttribute('color', new THREE.BufferAttribute(colors.slice(), 3));
const pointsMat = new THREE.PointsMaterial({ size: 0.12, vertexColors: true, sizeAttenuation: true });
const points = new THREE.Points(pointsGeom, pointsMat);
root.add(points);

// Start/end markers
addMarker(trajectory[0].position, 0x7ee787, 0.18);
addMarker(trajectory[trajectory.length - 1].position, 0xff5d5d, 0.18);

function addMarker(pos, color, radius) {
  const mesh = new THREE.Mesh(new THREE.SphereGeometry(radius, 16, 16), new THREE.MeshStandardMaterial({ color, emissive: color, emissiveIntensity: 0.4 }));
  mesh.position.set(pos[0], pos[1], pos[2]);
  root.add(mesh);
  return mesh;
}

// Annotation markers group (rebuilt whenever annotations change)
const annotationGroup = new THREE.Group();
root.add(annotationGroup);
const annotationMeshes = new Map(); // mesh -> annotation

function rebuildAnnotationMarkers() {
  annotationGroup.clear();
  annotationMeshes.clear();
  for (const a of annotationList) {
    const color = CATEGORY_COLORS[a.category] ?? CATEGORY_COLORS.general;
    const mesh = new THREE.Mesh(
      new THREE.OctahedronGeometry(0.3),
      new THREE.MeshStandardMaterial({ color, emissive: color, emissiveIntensity: 0.6 })
    );
    mesh.position.set(a.position[0], a.position[1], a.position[2]);
    mesh.userData.annotationId = a.id;
    annotationGroup.add(mesh);
    annotationMeshes.set(mesh, a);
  }
}
rebuildAnnotationMarkers();

// Fit camera to trajectory bounding box
{
  const box = new THREE.Box3().setFromObject(line);
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  const maxDim = Math.max(size.x, size.y, size.z, 1);
  camera.position.set(center.x + maxDim * 0.6, center.y + maxDim * 0.5, center.z + maxDim * 0.6);
  controls.target.copy(center);
  controls.update();
}

window.addEventListener('resize', () => {
  camera.aspect = viewport.clientWidth / viewport.clientHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(viewport.clientWidth, viewport.clientHeight);
});

(function animate() {
  requestAnimationFrame(animate);
  controls.update();
  renderer.render(scene, camera);
})();

// Console/debug access, e.g. for `window.__viewer.controls.target.set(...)`.
window.__viewer = { scene, camera, controls, root, splatViewer };

// ---------- picking ----------

const raycaster = new THREE.Raycaster();
raycaster.params.Points.threshold = 0.25;
const pointer = new THREE.Vector2();
let downPos = null;

renderer.domElement.addEventListener('pointerdown', (e) => {
  downPos = { x: e.clientX, y: e.clientY };
});

renderer.domElement.addEventListener('pointerup', (e) => {
  if (!downPos) return;
  const moved = Math.hypot(e.clientX - downPos.x, e.clientY - downPos.y);
  downPos = null;
  if (moved > 5) return; // treat as drag/orbit, not a click

  if (measureMode) {
    handleMeasureClick(e);
    return;
  }

  const rect = renderer.domElement.getBoundingClientRect();
  pointer.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
  pointer.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
  raycaster.setFromCamera(pointer, camera);

  const annotationHits = raycaster.intersectObjects([...annotationMeshes.keys()]);
  if (annotationHits.length > 0) {
    const a = annotationMeshes.get(annotationHits[0].object);
    openModal({ mode: 'edit', annotation: a });
    return;
  }

  const pointHits = raycaster.intersectObject(points);
  if (pointHits.length > 0 && pointHits[0].index != null) {
    const pose = trajectory[pointHits[0].index];
    openModal({ mode: 'add', pose });
  }
});

// ---------- distance measurement ----------

let measureMode = false;
let measurePoints = [];
let measureMarkers = [];
let measureLine = null;

const measureToggleBtn = document.getElementById('measure-toggle-btn');
const measureClearBtn = document.getElementById('measure-clear-btn');
const measureStatus = document.getElementById('measure-status');

function pickWorldPoint(e) {
  const rect = renderer.domElement.getBoundingClientRect();
  const offsetX = e.clientX - rect.left;
  const offsetY = e.clientY - rect.top;

  if (splatSceneLoaded) {
    const splatTree = splatViewer.splatMesh && splatViewer.splatMesh.getSplatTree && splatViewer.splatMesh.getSplatTree();
    if (splatTree) {
      const hits = [];
      splatViewer.viewer.raycaster.setFromCameraAndScreenPosition(
        camera,
        { x: offsetX, y: offsetY },
        { x: rect.width, y: rect.height }
      );
      splatViewer.viewer.raycaster.intersectSplatMesh(splatViewer.splatMesh, hits);
      if (hits.length > 0) return hits[0].origin.clone();
    }
  }

  pointer.x = (offsetX / rect.width) * 2 - 1;
  pointer.y = -(offsetY / rect.height) * 2 + 1;
  raycaster.setFromCamera(pointer, camera);
  const pointHits = raycaster.intersectObject(points);
  if (pointHits.length > 0) return pointHits[0].point.clone();

  return null;
}

function clearMeasurement() {
  for (const m of measureMarkers) scene.remove(m);
  measureMarkers = [];
  if (measureLine) {
    scene.remove(measureLine);
    measureLine = null;
  }
  measurePoints = [];
  measureStatus.textContent = measureMode ? '측정할 지점을 클릭하세요' : '';
}

function addMeasureMarker(point) {
  const mesh = new THREE.Mesh(
    new THREE.SphereGeometry(0.15, 12, 12),
    new THREE.MeshStandardMaterial({ color: 0xff8a00, emissive: 0xff8a00, emissiveIntensity: 0.6 })
  );
  mesh.position.copy(point);
  scene.add(mesh);
  measureMarkers.push(mesh);
}

function handleMeasureClick(e) {
  const point = pickWorldPoint(e);
  if (!point) {
    measureStatus.textContent = '표면을 찾지 못했습니다. 스플랫이나 궤적 위를 클릭하세요.';
    return;
  }

  if (measurePoints.length >= 2) clearMeasurement();

  measurePoints.push(point);
  addMeasureMarker(point);

  if (measurePoints.length === 1) {
    measureStatus.textContent = '두 번째 지점을 클릭하세요';
  } else {
    const lineGeom = new THREE.BufferGeometry().setFromPoints(measurePoints);
    measureLine = new THREE.Line(lineGeom, new THREE.LineBasicMaterial({ color: 0xff8a00, linewidth: 2 }));
    scene.add(measureLine);
    const distance = measurePoints[0].distanceTo(measurePoints[1]);
    measureStatus.textContent = `거리: ${distance.toFixed(2)} m`;
  }
}

measureToggleBtn.addEventListener('click', () => {
  measureMode = !measureMode;
  measureToggleBtn.classList.toggle('active', measureMode);
  measureToggleBtn.textContent = measureMode ? '측정 중지' : '거리 측정';
  measureClearBtn.classList.toggle('hidden', !measureMode);
  if (measureMode) {
    measureStatus.textContent = measurePoints.length === 0 ? '측정할 지점을 클릭하세요' : measureStatus.textContent;
  } else {
    measureStatus.textContent = measurePoints.length === 2 ? measureStatus.textContent : '';
  }
});

measureClearBtn.addEventListener('click', clearMeasurement);

// ---------- annotation sidebar ----------

function renderAnnotationSidebar() {
  const ul = document.getElementById('annotation-list');
  if (annotationList.length === 0) {
    ul.innerHTML = '<li style="cursor:default">아직 추가된 주석이 없습니다.</li>';
    return;
  }
  ul.innerHTML = annotationList
    .map(
      (a) => `
      <li data-id="${a.id}">
        <div class="a-title">${escapeHtml(a.title)}</div>
        <div class="a-meta">frame #${a.poseIndex} · ${new Date(a.createdAt).toLocaleString()}</div>
        ${a.note ? `<div class="a-note">${escapeHtml(a.note)}</div>` : ''}
        <span class="a-cat">${CATEGORY_LABELS[a.category] ?? a.category}</span>
      </li>`
    )
    .join('');
  ul.querySelectorAll('li[data-id]').forEach((li) => {
    li.addEventListener('click', () => {
      const a = annotationList.find((x) => x.id === li.dataset.id);
      if (a) {
        flyTo(a.position);
        openModal({ mode: 'edit', annotation: a });
      }
    });
  });
}

function flyTo(pos) {
  controls.target.set(pos[0], pos[1], pos[2]);
}

function escapeHtml(s) {
  const div = document.createElement('div');
  div.textContent = s;
  return div.innerHTML;
}

// ---------- modal ----------

const modal = document.getElementById('annotation-modal');
const formTitle = document.getElementById('form-title');
const formCategory = document.getElementById('form-category');
const formNote = document.getElementById('form-note');
const modalPoseInfo = document.getElementById('modal-pose-info');
const btnSave = document.getElementById('btn-save');
const btnCancel = document.getElementById('btn-cancel');
const btnDelete = document.getElementById('btn-delete');

let modalContext = null;

function openModal(ctx) {
  modalContext = ctx;
  const isEdit = ctx.mode === 'edit';
  document.getElementById('modal-title').textContent = isEdit ? '주석 수정' : '주석 추가';
  formTitle.value = isEdit ? ctx.annotation.title : '';
  formCategory.value = isEdit ? ctx.annotation.category : 'general';
  formNote.value = isEdit ? ctx.annotation.note : '';
  const pose = isEdit ? { i: ctx.annotation.poseIndex, ts: ctx.annotation.ts, position: ctx.annotation.position } : ctx.pose;
  modalPoseInfo.textContent = `frame #${pose.i} · pos (${pose.position.map((v) => v.toFixed(2)).join(', ')})`;
  btnDelete.classList.toggle('hidden', !isEdit);
  modal.classList.remove('hidden');
  formTitle.focus();
}

function closeModal() {
  modal.classList.add('hidden');
  modalContext = null;
}

btnCancel.addEventListener('click', closeModal);
modal.addEventListener('click', (e) => {
  if (e.target === modal) closeModal();
});

btnSave.addEventListener('click', async () => {
  const title = formTitle.value.trim();
  if (!title) {
    formTitle.focus();
    return;
  }
  const payload = { title, category: formCategory.value, note: formNote.value };

  if (modalContext.mode === 'add') {
    const created = await fetchJson('/api/annotations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...payload, poseIndex: modalContext.pose.i }),
    });
    annotationList.push(created);
  } else {
    const updated = await fetchJson(`/api/annotations/${modalContext.annotation.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const idx = annotationList.findIndex((a) => a.id === updated.id);
    annotationList[idx] = updated;
  }
  rebuildAnnotationMarkers();
  renderAnnotationSidebar();
  renderStats();
  closeModal();
});

btnDelete.addEventListener('click', async () => {
  if (modalContext?.mode !== 'edit') return;
  await fetch(`/api/annotations/${modalContext.annotation.id}`, { method: 'DELETE' });
  annotationList = annotationList.filter((a) => a.id !== modalContext.annotation.id);
  rebuildAnnotationMarkers();
  renderAnnotationSidebar();
  renderStats();
  closeModal();
});

// ---------- splat panel ----------

const splatLodSelect = document.getElementById('splat-lod-select');
const splatLoadBtn = document.getElementById('splat-load-btn');
const splatClearBtn = document.getElementById('splat-clear-btn');
const splatStatus = document.getElementById('splat-status');

splatLodSelect.innerHTML = lodOptions
  .map((o) => {
    const mb = (o.estimatedPlyBytes / 1024 / 1024).toFixed(0);
    return `<option value="${o.lod}">LOD ${o.lod} - ${o.count.toLocaleString()}개 (~${mb}MB)</option>`;
  })
  .join('');
splatLodSelect.value = String(lodOptions.length - 1); // coarsest by default

splatLoadBtn.addEventListener('click', async () => {
  const lod = Number(splatLodSelect.value);
  splatLoadBtn.disabled = true;
  splatStatus.textContent = '불러오는 중...';
  try {
    if (splatSceneLoaded) {
      await splatViewer.removeSplatScene(0);
      splatSceneLoaded = false;
    }
    await splatViewer.addSplatScene(`/api/splats/${lod}.ply`, {
      format: GaussianSplats3D.SceneFormat.Ply,
      showLoadingUI: true,
    });
    splatSceneLoaded = true;
    splatStatus.textContent = `LOD ${lod} 로드 완료`;
    splatClearBtn.classList.remove('hidden');
  } catch (err) {
    console.error(err);
    splatStatus.textContent = '로드 실패 (콘솔 확인)';
  } finally {
    splatLoadBtn.disabled = false;
  }
});

splatClearBtn.addEventListener('click', async () => {
  if (!splatSceneLoaded) return;
  await splatViewer.removeSplatScene(0);
  splatSceneLoaded = false;
  splatStatus.textContent = '';
  splatClearBtn.classList.add('hidden');
});
