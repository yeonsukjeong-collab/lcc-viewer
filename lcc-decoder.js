import fs from 'node:fs';
import path from 'node:path';

// Decoder for the XGRIDS LCC (Lixel CyberColor) 3D Gaussian Splat format,
// implemented from the published spec: https://github.com/xgrids/LCCWhitepaper
// No official SDK/build tooling was used -- this is a from-scratch reader of
// Index.bin/Data.bin, converting a chosen LOD level into a standard 3DGS .ply
// (degree-0 spherical harmonics only; Shcoef.bin/Environment.bin are not read).

const PLY_VERTEX_BYTES = 17 * 4; // 17 float32 properties
const SH_C0 = 0.28209479177387814;
const QLUT = [
  [3, 0, 1, 2],
  [0, 3, 1, 2],
  [0, 1, 3, 2],
  [0, 1, 2, 3],
];
const SQRT2 = 1.4142135623730951;
const RSQRT2 = 0.7071067811865475;

function decodeRotation(enc) {
  const px = (enc & 1023) / 1023;
  const py = ((enc >>> 10) & 1023) / 1023;
  const pz = ((enc >>> 20) & 1023) / 1023;
  const pw = ((enc >>> 30) & 3) / 3;
  const idx = Math.round(pw * 3);
  const qx = px * SQRT2 - RSQRT2;
  const qy = py * SQRT2 - RSQRT2;
  const qz = pz * SQRT2 - RSQRT2;
  const dot = qx * qx + qy * qy + qz * qz;
  const qw = Math.sqrt(Math.max(0, 1 - dot));
  const q = [qx, qy, qz, qw];
  const lut = QLUT[idx];
  return [q[lut[0]], q[lut[1]], q[lut[2]], q[lut[3]]]; // [x, y, z, w]
}

export function loadLccScene(dataDir) {
  const metaPath = fs.readdirSync(dataDir).find((f) => f.endsWith('.lcc'));
  if (!metaPath) throw new Error('No .lcc metadata file found in ' + dataDir);
  const meta = JSON.parse(fs.readFileSync(path.join(dataDir, metaPath), 'utf-8'));

  const indexBuf = fs.readFileSync(path.join(dataDir, 'index.bin'));
  const recordSize = meta.indexDataSize;
  const totalLevel = meta.totalLevel;
  const unitCount = indexBuf.length / recordSize;

  const units = [];
  for (let u = 0; u < unitCount; u++) {
    const base = u * recordSize;
    const rawIndex = indexBuf.readUInt32LE(base);
    const x = rawIndex & 0xffff;
    const y = (rawIndex >>> 16) & 0xffff;
    const lods = [];
    let off = base + 4;
    for (let l = 0; l < totalLevel; l++) {
      const count = indexBuf.readUInt32LE(off);
      const offsetLo = indexBuf.readUInt32LE(off + 4);
      const offsetHi = indexBuf.readUInt32LE(off + 8);
      const byteOffset = offsetHi * 4294967296 + offsetLo;
      const size = indexBuf.readUInt32LE(off + 12);
      lods.push({ count, byteOffset, size });
      off += 16;
    }
    units.push({ x, y, lods });
  }

  const scaleAttr = meta.attributes.find((a) => a.name === 'scale');

  function lodOptions() {
    return meta.splats.map((count, lod) => ({
      lod,
      count,
      estimatedPlyBytes: count * PLY_VERTEX_BYTES,
    }));
  }

  function buildPlyForLod(lod) {
    if (lod < 0 || lod >= totalLevel) throw new Error(`lod out of range: ${lod}`);
    const totalCount = meta.splats[lod];

    const dataFd = fs.openSync(path.join(dataDir, 'data.bin'), 'r');
    try {
      const header = Buffer.from(
        `ply\n` +
          `format binary_little_endian 1.0\n` +
          `element vertex ${totalCount}\n` +
          `property float x\n` +
          `property float y\n` +
          `property float z\n` +
          `property float nx\n` +
          `property float ny\n` +
          `property float nz\n` +
          `property float f_dc_0\n` +
          `property float f_dc_1\n` +
          `property float f_dc_2\n` +
          `property float opacity\n` +
          `property float scale_0\n` +
          `property float scale_1\n` +
          `property float scale_2\n` +
          `property float rot_0\n` +
          `property float rot_1\n` +
          `property float rot_2\n` +
          `property float rot_3\n` +
          `end_header\n`,
        'ascii'
      );

      const body = Buffer.allocUnsafe(totalCount * PLY_VERTEX_BYTES);
      let writeOffset = 0;
      const splatBuf = Buffer.allocUnsafe(32);

      for (const unit of units) {
        const { count, byteOffset, size } = unit.lods[lod];
        if (count === 0) continue;
        const chunk = Buffer.allocUnsafe(size);
        fs.readSync(dataFd, chunk, 0, size, byteOffset);

        for (let i = 0; i < count; i++) {
          const base = i * 32;
          const x = chunk.readFloatLE(base);
          const y = chunk.readFloatLE(base + 4);
          const z = chunk.readFloatLE(base + 8);
          const r = chunk.readUInt8(base + 12);
          const g = chunk.readUInt8(base + 13);
          const b = chunk.readUInt8(base + 14);
          const a = chunk.readUInt8(base + 15);
          const sxRaw = chunk.readUInt16LE(base + 16);
          const syRaw = chunk.readUInt16LE(base + 18);
          const szRaw = chunk.readUInt16LE(base + 20);
          const rotEnc = chunk.readUInt32LE(base + 22);
          // bytes 26..31: normal (unused for splat rendering)

          const sx = scaleAttr.min[0] + (sxRaw / 65535) * (scaleAttr.max[0] - scaleAttr.min[0]);
          const sy = scaleAttr.min[1] + (syRaw / 65535) * (scaleAttr.max[1] - scaleAttr.min[1]);
          const sz = scaleAttr.min[2] + (szRaw / 65535) * (scaleAttr.max[2] - scaleAttr.min[2]);
          const [qx, qy, qz, qw] = decodeRotation(rotEnc);

          const alpha = Math.min(1 - 1e-6, Math.max(1e-6, a / 255));
          const opacityLogit = Math.log(alpha / (1 - alpha));

          let o = writeOffset;
          o = body.writeFloatLE(x, o);
          o = body.writeFloatLE(y, o);
          o = body.writeFloatLE(z, o);
          o = body.writeFloatLE(0, o); // nx
          o = body.writeFloatLE(0, o); // ny
          o = body.writeFloatLE(0, o); // nz
          o = body.writeFloatLE((r / 255 - 0.5) / SH_C0, o);
          o = body.writeFloatLE((g / 255 - 0.5) / SH_C0, o);
          o = body.writeFloatLE((b / 255 - 0.5) / SH_C0, o);
          o = body.writeFloatLE(opacityLogit, o);
          o = body.writeFloatLE(Math.log(Math.max(1e-6, sx)), o);
          o = body.writeFloatLE(Math.log(Math.max(1e-6, sy)), o);
          o = body.writeFloatLE(Math.log(Math.max(1e-6, sz)), o);
          o = body.writeFloatLE(qw, o);
          o = body.writeFloatLE(qx, o);
          o = body.writeFloatLE(qy, o);
          o = body.writeFloatLE(qz, o);
          writeOffset = o;
        }
      }

      return Buffer.concat([header, body], header.length + writeOffset);
    } finally {
      fs.closeSync(dataFd);
    }
  }

  return { meta, units, lodOptions, buildPlyForLod };
}
