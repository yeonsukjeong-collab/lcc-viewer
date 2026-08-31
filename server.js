import express from 'express';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { loadLccScene } from './lcc-decoder.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, 'lcc_data');
const STORAGE_DIR = path.join(__dirname, 'storage');
const ANNOTATIONS_FILE = path.join(STORAGE_DIR, 'annotations.json');

await fsp.mkdir(STORAGE_DIR, { recursive: true });
try {
  await fsp.access(ANNOTATIONS_FILE);
} catch {
  await fsp.writeFile(ANNOTATIONS_FILE, '[]');
}

function findFile(names) {
  for (const n of names) {
    const p = path.join(DATA_DIR, n);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function loadLccFile() {
  const entries = fs.readdirSync(DATA_DIR);
  const lccName = entries.find((f) => f.endsWith('.lcc'));
  return lccName ? path.join(DATA_DIR, lccName) : null;
}

// --- Load and cache scene metadata + trajectory + stats at startup ---

const lcpPath = findFile(['attrs.lcp']);
const lccPath = loadLccFile();
const posesPath = path.join(DATA_DIR, 'assets', 'poses.json');

// attrs.lcp: scene-level descriptor (capture name, createTime, spawn point, collider path).
const lcp = lcpPath ? JSON.parse(fs.readFileSync(lcpPath, 'utf-8')) : null;
// <name>.lcc: splat dataset metadata (totalSplats, LOD levels, encoding, bounding box).
const lcc = lccPath ? JSON.parse(fs.readFileSync(lccPath, 'utf-8')) : null;
const rawPoses = JSON.parse(fs.readFileSync(posesPath, 'utf-8')).poses;

const trajectory = rawPoses.map((p, i) => ({
  i,
  ts: parseFloat(p.ts),
  position: p.T,
  rotation: p.R, // [w, x, y, z]
}));

function computeStats(traj) {
  let pathLength = 0;
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let idx = 0; idx < traj.length; idx++) {
    const [x, y, z] = traj[idx].position;
    if (x < min[0]) min[0] = x;
    if (y < min[1]) min[1] = y;
    if (z < min[2]) min[2] = z;
    if (x > max[0]) max[0] = x;
    if (y > max[1]) max[1] = y;
    if (z > max[2]) max[2] = z;
    if (idx > 0) {
      const [px, py, pz] = traj[idx - 1].position;
      pathLength += Math.hypot(x - px, y - py, z - pz);
    }
  }
  const durationSec = traj.length > 1 ? traj[traj.length - 1].ts - traj[0].ts : 0;
  const avgSpeed = durationSec > 0 ? pathLength / durationSec : 0;
  return {
    poseCount: traj.length,
    durationSec,
    pathLengthMeters: pathLength,
    avgSpeedMps: avgSpeed,
    boundingBox: { min, max },
    startTs: traj[0]?.ts ?? null,
    endTs: traj[traj.length - 1]?.ts ?? null,
  };
}

const stats = computeStats(trajectory);

function fileSize(name) {
  const p = path.join(DATA_DIR, name);
  return fs.existsSync(p) ? fs.statSync(p).size : null;
}

const meta = {
  name: lcp?.name ?? lcc?.name ?? 'Untitled scene',
  description: lcp?.description ?? lcc?.description ?? '',
  createTime: lcp?.createTime ?? null,
  guid: lcp?.guid ?? lcc?.guid ?? null,
  dataType: lcc?.dataType ?? null,
  totalSplats: lcc?.totalSplats ?? null,
  totalLevel: lcc?.totalLevel ?? null,
  splatsPerLevel: lcc?.splats ?? null,
  splatBoundingBox: lcc?.boundingBox ?? null,
  encoding: lcc?.encoding ?? null,
  fileType: lcc?.fileType ?? null,
  fileSizes: {
    'data.bin': fileSize('data.bin'),
    'shcoef.bin': fileSize('shcoef.bin'),
    'collision.lci': fileSize('collision.lci'),
    'environment.bin': fileSize('environment.bin'),
  },
};

// --- LCC splat scene (Index.bin/Data.bin -> .ply for the web splat renderer) ---
// Cached to disk since even the coarsest LOD is tens of MB and never changes.

const lccScene = loadLccScene(DATA_DIR);
const PLY_CACHE_DIR = path.join(STORAGE_DIR, 'ply-cache');
await fsp.mkdir(PLY_CACHE_DIR, { recursive: true });

function plyPathForLod(lod) {
  return path.join(PLY_CACHE_DIR, `lod-${lod}.ply`);
}

// --- Annotation persistence (simple JSON file, guarded by an in-process queue) ---

let writeQueue = Promise.resolve();
async function readAnnotations() {
  const raw = await fsp.readFile(ANNOTATIONS_FILE, 'utf-8');
  return JSON.parse(raw);
}
function saveAnnotations(list) {
  writeQueue = writeQueue.then(() =>
    fsp.writeFile(ANNOTATIONS_FILE, JSON.stringify(list, null, 2))
  );
  return writeQueue;
}

// --- App ---

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));
app.use('/vendor/three', express.static(path.join(__dirname, 'node_modules', 'three')));
app.use(
  '/vendor/gaussian-splats-3d',
  express.static(path.join(__dirname, 'node_modules', '@mkkellogg', 'gaussian-splats-3d', 'build'))
);

app.get('/api/meta', (req, res) => res.json(meta));
app.get('/api/stats', (req, res) => res.json(stats));
app.get('/api/trajectory', (req, res) => res.json(trajectory));

app.get('/api/lod-options', (req, res) => res.json(lccScene.lodOptions()));

app.get('/api/splats/:lod.ply', (req, res) => {
  const lod = Number(req.params.lod);
  if (!Number.isInteger(lod) || lod < 0 || lod >= lccScene.meta.totalLevel) {
    return res.status(400).json({ error: 'invalid lod' });
  }
  const cachePath = plyPathForLod(lod);
  if (!fs.existsSync(cachePath)) {
    console.log(`Building .ply for LOD ${lod} (${lccScene.meta.splats[lod].toLocaleString()} splats)...`);
    const buf = lccScene.buildPlyForLod(lod);
    fs.writeFileSync(cachePath, buf);
    console.log(`Cached ${cachePath} (${(buf.length / 1024 / 1024).toFixed(1)} MB)`);
  }
  res.setHeader('Content-Type', 'application/octet-stream');
  res.sendFile(cachePath);
});
app.get('/api/thumbnail', (req, res) => {
  const p = path.join(DATA_DIR, 'thumb.jpg');
  if (!fs.existsSync(p)) return res.status(404).end();
  res.sendFile(p);
});

app.get('/api/annotations', async (req, res) => {
  res.json(await readAnnotations());
});

app.post('/api/annotations', async (req, res) => {
  const { poseIndex, title, note, category } = req.body ?? {};
  if (typeof poseIndex !== 'number' || !trajectory[poseIndex]) {
    return res.status(400).json({ error: 'poseIndex is required and must reference an existing pose' });
  }
  if (!title || !String(title).trim()) {
    return res.status(400).json({ error: 'title is required' });
  }
  const pose = trajectory[poseIndex];
  const list = await readAnnotations();
  const annotation = {
    id: crypto.randomUUID(),
    poseIndex,
    ts: pose.ts,
    position: pose.position,
    title: String(title).trim(),
    note: note ? String(note) : '',
    category: category ? String(category) : 'general',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  list.push(annotation);
  await saveAnnotations(list);
  res.status(201).json(annotation);
});

app.put('/api/annotations/:id', async (req, res) => {
  const list = await readAnnotations();
  const idx = list.findIndex((a) => a.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'not found' });
  const { title, note, category } = req.body ?? {};
  if (title !== undefined) list[idx].title = String(title).trim();
  if (note !== undefined) list[idx].note = String(note);
  if (category !== undefined) list[idx].category = String(category);
  list[idx].updatedAt = new Date().toISOString();
  await saveAnnotations(list);
  res.json(list[idx]);
});

app.delete('/api/annotations/:id', async (req, res) => {
  const list = await readAnnotations();
  const next = list.filter((a) => a.id !== req.params.id);
  if (next.length === list.length) return res.status(404).json({ error: 'not found' });
  await saveAnnotations(next);
  res.status(204).end();
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`LCC viewer running at http://localhost:${PORT}`);
  console.log(`Scene: ${meta.name} | poses: ${stats.poseCount} | path length: ${stats.pathLengthMeters.toFixed(1)}m`);
});
