import * as THREE from 'three';
import { ElevationField, latLonToLocalMeters, localMetersToLatLon } from './elevationProvider';
import { BuildingKind, LandSurfaceKind, StreetBuilding, StreetRoad, StreetWorldData } from './osmStreetData';
import { RegionProfile } from './regionProfile';

export interface StreetWorldHandle {
  group: THREE.Group;
  dispose: () => void;
}

export interface StreetBeaconSpec {
  title: string;
  subtitle?: string;
  x: number;
  z: number;
}

/**
 * Merges indexed or non-indexed BufferGeometries that share (position, normal, uv) attributes
 * into a single draw call.
 */
function mergeSimpleGeometries(geometries: THREE.BufferGeometry[]): THREE.BufferGeometry | null {
  if (geometries.length === 0) return null;

  let totalVerts = 0;
  let totalIndices = 0;

  const prepared: THREE.BufferGeometry[] = [];
  for (const g of geometries) {
    const pos = g.getAttribute('position');
    if (!pos || pos.count === 0) continue;
    if (!g.getAttribute('normal')) g.computeVertexNormals();
    const norm = g.getAttribute('normal');
    const uv = g.getAttribute('uv');
    const idx = g.getIndex();

    totalVerts += pos.count;
    totalIndices += idx ? idx.count : pos.count;
    prepared.push(g);

    void norm;
    void uv;
  }

  if (prepared.length === 0 || totalVerts === 0) return null;

  const positions = new Float32Array(totalVerts * 3);
  const normals = new Float32Array(totalVerts * 3);
  const uvs = new Float32Array(totalVerts * 2);
  const indices = totalVerts > 65535 ? new Uint32Array(totalIndices) : new Uint16Array(totalIndices);

  let vOffset = 0;
  let iOffset = 0;

  for (const g of prepared) {
    const pos = g.getAttribute('position') as THREE.BufferAttribute;
    const norm = g.getAttribute('normal') as THREE.BufferAttribute;
    const uv = g.getAttribute('uv') as THREE.BufferAttribute | undefined;
    const idx = g.getIndex();

    for (let i = 0; i < pos.count; i++) {
      const dst = (vOffset + i) * 3;
      positions[dst] = pos.getX(i);
      positions[dst + 1] = pos.getY(i);
      positions[dst + 2] = pos.getZ(i);

      normals[dst] = norm.getX(i);
      normals[dst + 1] = norm.getY(i);
      normals[dst + 2] = norm.getZ(i);

      const uvDst = (vOffset + i) * 2;
      if (uv) {
        uvs[uvDst] = uv.getX(i);
        uvs[uvDst + 1] = uv.getY(i);
      } else {
        uvs[uvDst] = 0;
        uvs[uvDst + 1] = 0;
      }
    }

    if (idx) {
      for (let i = 0; i < idx.count; i++) {
        indices[iOffset + i] = idx.getX(i) + vOffset;
      }
      iOffset += idx.count;
    } else {
      for (let i = 0; i < pos.count; i++) {
        indices[iOffset + i] = vOffset + i;
      }
      iOffset += pos.count;
    }

    vOffset += pos.count;
  }

  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  out.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  out.setIndex(new THREE.BufferAttribute(indices, 1));
  out.computeBoundingSphere();
  return out;
}

function createWindowFacadeTexture(wallColorHex: string): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 256;
  const ctx = canvas.getContext('2d')!;

  ctx.fillStyle = wallColorHex;
  ctx.fillRect(0, 0, 256, 256);

  // Subtle horizontal floor band lines
  ctx.fillStyle = 'rgba(0,0,0,0.06)';
  for (let y = 0; y < 256; y += 64) {
    ctx.fillRect(0, y, 256, 4);
  }

  // Crisp sunlit architectural window bays (4 cols x 4 rows)
  for (let row = 0; row < 4; row++) {
    for (let col = 0; col < 4; col++) {
      const wx = col * 64 + 14;
      const wy = row * 64 + 14;
      ctx.fillStyle = '#2d4761';
      ctx.fillRect(wx, wy, 36, 34);
      // Window reflection highlight
      ctx.fillStyle = 'rgba(186, 230, 253, 0.35)';
      ctx.fillRect(wx + 3, wy + 3, 14, 28);
      // Frame sill
      ctx.fillStyle = 'rgba(255,255,255,0.28)';
      ctx.fillRect(wx - 2, wy + 34, 40, 3);
    }
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  return tex;
}

function createGroundTexture(
  data: StreetWorldData,
  elevation: ElevationField,
  region: RegionProfile,
  halfExtent: number,
): THREE.CanvasTexture {
  const size = 1024;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d')!;

  const toPx = (x: number, z: number): [number, number] => [
    ((x + halfExtent) / (halfExtent * 2)) * size,
    ((z + halfExtent) / (halfExtent * 2)) * size,
  ];

  // Base ground tone
  ctx.fillStyle = region.groundBaseColor;
  ctx.fillRect(0, 0, size, size);

  // Subtle terrain-elevation coastal sand & water undertone when Terrarium shows sea level
  if (elevation.isCoastal) {
    const step = 16;
    for (let py = 0; py < size; py += step) {
      for (let px = 0; px < size; px += step) {
        const x = (px / size) * (halfExtent * 2) - halfExtent;
        const z = (py / size) * (halfExtent * 2) - halfExtent;
        const raw = elevation.sampleRawElevation(x, z);
        if (raw <= 0.12) {
          ctx.fillStyle = region.waterColor;
          ctx.fillRect(px, py, step + 1, step + 1);
        } else if (raw <= 1.1) {
          ctx.fillStyle = region.sandColor;
          ctx.fillRect(px, py, step + 1, step + 1);
        }
      }
    }
  }

  const colorMap: Record<LandSurfaceKind, string> = {
    farmland: region.farmlandColor,
    grass: region.grassColor,
    park: region.parkColor,
    forest: '#3d7b3a',
    urban: region.groundBaseColor,
    rock: region.rockColor,
    beach: region.sandColor,
    water: region.waterColor,
  };

  const drawOrder: LandSurfaceKind[] = [
    'urban',
    'farmland',
    'grass',
    'park',
    'forest',
    'rock',
    'beach',
    'water',
  ];

  for (const kind of drawOrder) {
    ctx.fillStyle = colorMap[kind];
    for (const poly of data.polygons) {
      if (poly.kind !== kind || poly.points.length < 3) continue;
      ctx.beginPath();
      const [sx, sy] = toPx(poly.points[0][0], poly.points[0][1]);
      ctx.moveTo(sx, sy);
      for (let i = 1; i < poly.points.length; i++) {
        const [px, py] = toPx(poly.points[i][0], poly.points[i][1]);
        ctx.lineTo(px, py);
      }
      ctx.closePath();
      ctx.fill();
    }
  }

  // Draw waterways onto ground texture so riverbeds are colored cleanly under water ribbon
  ctx.strokeStyle = region.waterColor;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  for (const ww of data.waterways) {
    if (ww.points.length < 2) continue;
    ctx.lineWidth = Math.max(4, (ww.width / (halfExtent * 2)) * size);
    ctx.beginPath();
    const [sx, sy] = toPx(ww.points[0][0], ww.points[0][1]);
    ctx.moveTo(sx, sy);
    for (let i = 1; i < ww.points.length; i++) {
      const [px, py] = toPx(ww.points[i][0], ww.points[i][1]);
      ctx.lineTo(px, py);
    }
    ctx.stroke();
  }

  // Subtle organic micro-texture grain
  ctx.fillStyle = 'rgba(255,255,255,0.03)';
  for (let i = 0; i < 2400; i++) {
    const gx = (Math.sin(i * 12.9898) * 43758.5453) % 1;
    const gy = (Math.sin(i * 78.233) * 28461.1234) % 1;
    ctx.fillRect(Math.abs(gx) * size, Math.abs(gy) * size, 2, 2);
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  return tex;
}

function resamplePolyline(points: [number, number][], maxStep = 14): [number, number][] {
  if (points.length < 2) return points;
  const out: [number, number][] = [points[0]];
  for (let i = 1; i < points.length; i++) {
    const [x0, z0] = points[i - 1];
    const [x1, z1] = points[i];
    const dist = Math.hypot(x1 - x0, z1 - z0);
    if (dist > maxStep) {
      const steps = Math.ceil(dist / maxStep);
      for (let s = 1; s < steps; s++) {
        const t = s / steps;
        out.push([x0 + (x1 - x0) * t, z0 + (z1 - z0) * t]);
      }
    }
    out.push([x1, z1]);
  }
  return out;
}

function buildRibbonGeometry(
  rawPoints: [number, number][],
  width: number,
  elevation: ElevationField,
  yOffset: number,
  isBridge = false,
): THREE.BufferGeometry | null {
  const pts = resamplePolyline(rawPoints, 12);
  if (pts.length < 2) return null;

  const halfW = width * 0.5;
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  let accumDist = 0;

  for (let i = 0; i < pts.length; i++) {
    const [x, z] = pts[i];
    if (i > 0) {
      accumDist += Math.hypot(x - pts[i - 1][0], z - pts[i - 1][1]);
    }

    const prev = pts[Math.max(0, i - 1)];
    const next = pts[Math.min(pts.length - 1, i + 1)];
    let dx = next[0] - prev[0];
    let dz = next[1] - prev[1];
    const len = Math.hypot(dx, dz) || 1;
    dx /= len;
    dz /= len;

    // Perpendicular right vector in XZ
    const nx = -dz;
    const nz = dx;

    const t = i / (pts.length - 1);
    const bridgeLift = isBridge ? 1.3 + Math.sin(t * Math.PI) * 2.1 : 0;
    const baseGround = Math.max(0, elevation.sampleHeight(x, z));
    const y = baseGround + yOffset + bridgeLift;

    positions.push(x - nx * halfW, y, z - nz * halfW);
    positions.push(x + nx * halfW, y, z + nz * halfW);

    normals.push(0, 1, 0, 0, 1, 0);
    uvs.push(0, accumDist / 10, 1, accumDist / 10);

    if (i > 0) {
      const b = (i - 1) * 2;
      indices.push(b, b + 1, b + 3);
      indices.push(b, b + 3, b + 2);
    }
  }

  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geom.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geom.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geom.setIndex(indices);
  geom.computeVertexNormals();
  return geom;
}

function buildHighwayCenterDashes(
  rawPoints: [number, number][],
  elevation: ElevationField,
  isBridge: boolean,
): THREE.BufferGeometry[] {
  const pts = resamplePolyline(rawPoints, 7);
  const dashes: THREE.BufferGeometry[] = [];
  let accum = 0;

  for (let i = 1; i < pts.length; i++) {
    const [x0, z0] = pts[i - 1];
    const [x1, z1] = pts[i];
    const segLen = Math.hypot(x1 - x0, z1 - z0);
    accum += segLen;
    if (segLen < 1.2 || Math.floor(accum / 7.5) % 2 === 1) continue;

    const dx = (x1 - x0) / segLen;
    const dz = (z1 - z0) / segLen;
    const nx = -dz * 0.13;
    const nz = dx * 0.13;

    const t0 = (i - 1) / (pts.length - 1);
    const t1 = i / (pts.length - 1);
    const lift0 = isBridge ? 1.3 + Math.sin(t0 * Math.PI) * 2.1 : 0;
    const lift1 = isBridge ? 1.3 + Math.sin(t1 * Math.PI) * 2.1 : 0;
    const y0 = Math.max(0, elevation.sampleHeight(x0, z0)) + 0.18 + lift0;
    const y1 = Math.max(0, elevation.sampleHeight(x1, z1)) + 0.18 + lift1;

    const g = new THREE.BufferGeometry();
    g.setAttribute(
      'position',
      new THREE.Float32BufferAttribute(
        [
          x0 - nx, y0, z0 - nz,
          x0 + nx, y0, z0 + nz,
          x1 + nx, y1, z1 + nz,
          x1 - nx, y1, z1 - nz,
        ],
        3,
      ),
    );
    g.setAttribute('normal', new THREE.Float32BufferAttribute([0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0], 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 1, 0, 1, 1, 0, 1], 2));
    g.setIndex([0, 1, 2, 0, 2, 3]);
    dashes.push(g);
  }
  return dashes;
}

function buildBridgeStructure(
  road: StreetRoad,
  elevation: ElevationField,
): THREE.BufferGeometry[] {
  const pts = resamplePolyline(road.points, 12);
  if (pts.length < 2) return [];

  const parts: THREE.BufferGeometry[] = [];
  const halfW = road.width * 0.5 + 0.35;

  // Left & Right concrete parapets
  for (const side of [-1, 1]) {
    for (let i = 1; i < pts.length; i++) {
      const [x0, z0] = pts[i - 1];
      const [x1, z1] = pts[i];
      const segLen = Math.hypot(x1 - x0, z1 - z0);
      if (segLen < 0.5) continue;

      const t0 = (i - 1) / (pts.length - 1);
      const t1 = i / (pts.length - 1);
      const y0 = Math.max(0, elevation.sampleHeight(x0, z0)) + 1.3 + Math.sin(t0 * Math.PI) * 2.1;
      const y1 = Math.max(0, elevation.sampleHeight(x1, z1)) + 1.3 + Math.sin(t1 * Math.PI) * 2.1;

      const dx = (x1 - x0) / segLen;
      const dz = (z1 - z0) / segLen;
      const nx = -dz;
      const nz = dx;

      const cx = (x0 + x1) * 0.5 + nx * side * halfW;
      const cz = (z0 + z1) * 0.5 + nz * side * halfW;
      const cy = (y0 + y1) * 0.5 + 0.45;

      const rail = new THREE.BoxGeometry(0.45, 1.05, segLen + 0.3);
      rail.rotateY(Math.atan2(dx, dz));
      rail.translate(cx, cy, cz);
      parts.push(rail);
    }
  }

  // Support piers under bridge midpoint
  const mid = pts[Math.floor(pts.length / 2)];
  const midY = Math.max(0, elevation.sampleHeight(mid[0], mid[1])) + 3.2;
  for (const side of [-1, 1]) {
    const pier = new THREE.CylinderGeometry(0.6, 0.8, 5.5, 10);
    pier.translate(mid[0] + side * (road.width * 0.35), midY - 2.9, mid[1]);
    parts.push(pier);
  }

  return parts;
}

function buildWaterPolygonsGeometry(
  data: StreetWorldData,
  elevation: ElevationField,
): THREE.BufferGeometry[] {
  const parts: THREE.BufferGeometry[] = [];

  for (const poly of data.polygons) {
    if (poly.kind !== 'water' || poly.points.length < 3) continue;
    const shapePts = poly.points.map(([x, z]) => new THREE.Vector2(x, -z));
    const shape = new THREE.Shape(shapePts);
    const g = new THREE.ShapeGeometry(shape);
    g.rotateX(-Math.PI / 2);
    const posAttr = g.getAttribute('position') as THREE.BufferAttribute;
    for (let i = 0; i < posAttr.count; i++) {
      const vx = posAttr.getX(i);
      const vz = posAttr.getZ(i);
      posAttr.setY(i, Math.max(0.08, elevation.sampleHeight(vx, vz) + 0.08));
    }
    posAttr.needsUpdate = true;
    g.computeVertexNormals();
    parts.push(g);
  }

  for (const ww of data.waterways) {
    const ribbon = buildRibbonGeometry(ww.points, ww.width, elevation, 0.09, false);
    if (ribbon) parts.push(ribbon);
  }

  // Coastal sea specular surface matching Terrarium / coastal sea-level elevation
  if (elevation.isCoastal) {
    const segs = elevation.gridSize - 1;
    const step = (elevation.halfExtent * 2) / segs;
    for (let iz = 0; iz < segs; iz++) {
      const z = -elevation.halfExtent + (iz + 0.5) * step;
      for (let ix = 0; ix < segs; ix++) {
        const x = -elevation.halfExtent + (ix + 0.5) * step;
        if (elevation.sampleRawElevation(x, z) <= 0.1) {
          const seaCell = new THREE.PlaneGeometry(step + 0.4, step + 0.4);
          seaCell.rotateX(-Math.PI / 2);
          seaCell.translate(x, 0.06, z);
          parts.push(seaCell);
        }
      }
    }
  }

  return parts;
}

function ensureCounterClockwise(pts: [number, number][]): [number, number][] {
  const cleaned: [number, number][] = [];
  for (const pt of pts) {
    const prev = cleaned[cleaned.length - 1];
    if (!prev || Math.hypot(pt[0] - prev[0], pt[1] - prev[1]) > 0.25) {
      cleaned.push(pt);
    }
  }
  if (cleaned.length >= 2) {
    const first = cleaned[0];
    const last = cleaned[cleaned.length - 1];
    if (Math.hypot(first[0] - last[0], first[1] - last[1]) < 0.3) {
      cleaned.pop();
    }
  }
  if (cleaned.length < 3) return [];

  let area = 0;
  for (let i = 0; i < cleaned.length; i++) {
    const [x0, z0] = cleaned[i];
    const [x1, z1] = cleaned[(i + 1) % cleaned.length];
    area += x0 * z1 - x1 * z0;
  }
  // In XZ plane (+X east, +Z south), positive shoelace area means CW from above; reverse for outward CCW
  if (area > 0) cleaned.reverse();
  return cleaned;
}

function createPolygonWallsAndCap(
  pts: [number, number][],
  baseY: number,
  topY: number,
): { walls: THREE.BufferGeometry; cap: THREE.BufferGeometry } {
  const n = pts.length;
  const wallPos: number[] = [];
  const wallNorm: number[] = [];
  const wallUv: number[] = [];
  const wallIdx: number[] = [];

  const wallH = topY - baseY;
  let vBase = 0;

  for (let i = 0; i < n; i++) {
    const [x0, z0] = pts[i];
    const [x1, z1] = pts[(i + 1) % n];
    const edgeLen = Math.hypot(x1 - x0, z1 - z0);
    if (edgeLen < 0.1) continue;

    // Outward normal for CCW polygon in (x, -z) -> normal in XZ
    const dx = (x1 - x0) / edgeLen;
    const dz = (z1 - z0) / edgeLen;
    const nx = -dz;
    const nz = dx;

    wallPos.push(
      x0, baseY, z0,
      x1, baseY, z1,
      x1, topY, z1,
      x0, topY, z0,
    );

    for (let k = 0; k < 4; k++) {
      wallNorm.push(nx, 0, nz);
    }

    const uMax = Math.max(1, edgeLen / 6.5);
    const vMax = Math.max(1, wallH / 3.2);
    wallUv.push(0, 0, uMax, 0, uMax, vMax, 0, vMax);

    wallIdx.push(vBase, vBase + 1, vBase + 2, vBase, vBase + 2, vBase + 3);
    vBase += 4;
  }

  const walls = new THREE.BufferGeometry();
  walls.setAttribute('position', new THREE.Float32BufferAttribute(wallPos, 3));
  walls.setAttribute('normal', new THREE.Float32BufferAttribute(wallNorm, 3));
  walls.setAttribute('uv', new THREE.Float32BufferAttribute(wallUv, 2));
  walls.setIndex(wallIdx);

  const shapePts = pts.map(([x, z]) => new THREE.Vector2(x, -z));
  const shape = new THREE.Shape(shapePts);
  const cap = new THREE.ShapeGeometry(shape);
  cap.rotateX(-Math.PI / 2);
  cap.translate(0, topY, 0);

  return { walls, cap };
}

function createSlopedRoofGeometry(
  pts: [number, number][],
  topY: number,
  ridgeHeight: number,
): THREE.BufferGeometry {
  let cx = 0;
  let cz = 0;
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;

  for (const [x, z] of pts) {
    cx += x;
    cz += z;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  cx /= pts.length;
  cz /= pts.length;

  const spanX = maxX - minX;
  const spanZ = maxZ - minZ;

  // Build subtle eave overhang outward from centroid + peak ridge
  const pos: number[] = [];
  const uv: number[] = [];
  const idx: number[] = [];
  let v = 0;

  const peakY = topY + ridgeHeight;
  const eavePts = pts.map(([x, z]): [number, number] => {
    const dx = x - cx;
    const dz = z - cz;
    const d = Math.hypot(dx, dz) || 1;
    return [x + (dx / d) * 0.45, z + (dz / d) * 0.45];
  });

  // Slightly elongated hip ridge along dominant axis
  const ridgeHalf = Math.max(0, (Math.max(spanX, spanZ) - Math.min(spanX, spanZ)) * 0.28);
  const alongX = spanX >= spanZ;

  for (let i = 0; i < eavePts.length; i++) {
    const [x0, z0] = eavePts[i];
    const [x1, z1] = eavePts[(i + 1) % eavePts.length];

    const mx = (x0 + x1) * 0.5;
    const mz = (z0 + z1) * 0.5;
    let rx = cx;
    let rz = cz;
    if (ridgeHalf > 0.4) {
      if (alongX) rx = cx + Math.sign(mx - cx) * ridgeHalf;
      else rz = cz + Math.sign(mz - cz) * ridgeHalf;
    }

    pos.push(
      x0, topY - 0.08, z0,
      x1, topY - 0.08, z1,
      rx, peakY, rz,
    );
    uv.push(0, 0, 1, 0, 0.5, 1);
    idx.push(v, v + 1, v + 2);
    v += 3;
  }

  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

function buildBuildingsBatched(
  buildings: StreetBuilding[],
  elevation: ElevationField,
  region: RegionProfile,
): { meshes: THREE.Mesh[]; textures: THREE.Texture[] } {
  const houseWallBuckets: THREE.BufferGeometry[][] = region.wallPalette.map(() => []);
  const apartmentWallGeoms: THREE.BufferGeometry[] = [];
  const commercialWallGeoms: THREE.BufferGeometry[] = [];
  const institutionalWallGeoms: THREE.BufferGeometry[] = [];

  const terracottaRoofGeoms: THREE.BufferGeometry[] = [];
  const slateRoofGeoms: THREE.BufferGeometry[] = [];
  const flatRoofGeoms: THREE.BufferGeometry[] = [];
  const industrialRoofGeoms: THREE.BufferGeometry[] = [];
  const domeAccentGeoms: THREE.BufferGeometry[] = [];
  const goldAccentGeoms: THREE.BufferGeometry[] = [];

  for (const b of buildings) {
    const pts = ensureCounterClockwise(b.points);
    if (pts.length < 3) continue;

    let minGround = Infinity;
    let cx = 0;
    let cz = 0;
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;

    for (const [x, z] of pts) {
      const h = Math.max(0.05, elevation.sampleHeight(x, z));
      if (h < minGround) minGround = h;
      cx += x;
      cz += z;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
    cx /= pts.length;
    cz /= pts.length;
    const minSpan = Math.max(3, Math.min(maxX - minX, maxZ - minZ));

    const baseY = minGround - 0.6;
    const topY = minGround + b.height;
    const { walls, cap } = createPolygonWallsAndCap(pts, baseY, topY);

    // Route wall geometry by building tag
    if (b.kind === 'apartments') {
      apartmentWallGeoms.push(walls);
    } else if (b.kind === 'commercial') {
      commercialWallGeoms.push(walls);
    } else if (
      b.kind === 'mosque' ||
      b.kind === 'hospital' ||
      b.kind === 'church' ||
      b.kind === 'school'
    ) {
      institutionalWallGeoms.push(walls);
    } else {
      houseWallBuckets[b.colorIndex % houseWallBuckets.length].push(walls);
    }

    // Special architectural landmarks + roof routing
    if (b.kind === 'mosque') {
      flatRoofGeoms.push(cap);
      const drumR = Math.min(5.5, minSpan * 0.34);
      const drum = new THREE.CylinderGeometry(drumR, drumR * 1.04, 1.8, 18);
      drum.translate(cx, topY + 0.9, cz);
      institutionalWallGeoms.push(drum);

      const dome = new THREE.SphereGeometry(drumR * 0.98, 20, 14, 0, Math.PI * 2, 0, Math.PI * 0.55);
      dome.translate(cx, topY + 1.7, cz);
      domeAccentGeoms.push(dome);

      const finial = new THREE.ConeGeometry(0.32, 1.7, 8);
      finial.translate(cx, topY + 1.7 + drumR + 0.7, cz);
      goldAccentGeoms.push(finial);

      // Corner Minaret
      const mx = maxX - 1.4;
      const mz = minZ + 1.4;
      const minaret = new THREE.CylinderGeometry(0.95, 1.35, b.height * 1.15, 14);
      minaret.translate(mx, topY + b.height * 0.55, mz);
      institutionalWallGeoms.push(minaret);

      const balcony = new THREE.CylinderGeometry(1.45, 1.25, 0.7, 14);
      balcony.translate(mx, topY + b.height * 0.85, mz);
      domeAccentGeoms.push(balcony);

      const spire = new THREE.ConeGeometry(1.0, 2.8, 14);
      spire.translate(mx, topY + b.height * 1.15 + 1.3, mz);
      domeAccentGeoms.push(spire);

      const minFinial = new THREE.SphereGeometry(0.35, 10, 10);
      minFinial.translate(mx, topY + b.height * 1.15 + 2.85, mz);
      goldAccentGeoms.push(minFinial);
    } else if (b.kind === 'temple') {
      flatRoofGeoms.push(cap);
      // Stepped Gopuram / Shikhara tiers
      let tierY = topY;
      let tierW = Math.min(8.5, minSpan * 0.55);
      for (let t = 0; t < 3; t++) {
        const tierH = 2.0 - t * 0.35;
        const tier = new THREE.BoxGeometry(tierW, tierH, tierW);
        tier.translate(cx, tierY + tierH * 0.5, cz);
        terracottaRoofGeoms.push(tier);
        tierY += tierH;
        tierW *= 0.68;
      }
      const kalash = new THREE.ConeGeometry(0.55, 1.8, 10);
      kalash.translate(cx, tierY + 0.9, cz);
      goldAccentGeoms.push(kalash);
    } else if (b.kind === 'church') {
      slateRoofGeoms.push(createSlopedRoofGeometry(pts, topY, Math.min(3.8, minSpan * 0.35)));
      // Bell tower & steeple
      const tx = cx;
      const tz = minZ + 2.4;
      const tower = new THREE.BoxGeometry(3.6, b.height * 0.75, 3.6);
      tower.translate(tx, topY + b.height * 0.35, tz);
      institutionalWallGeoms.push(tower);

      const steeple = new THREE.ConeGeometry(2.3, 6.2, 4);
      steeple.rotateY(Math.PI / 4);
      steeple.translate(tx, topY + b.height * 0.72 + 3.0, tz);
      slateRoofGeoms.push(steeple);

      const cross = new THREE.BoxGeometry(0.28, 1.4, 0.28);
      cross.translate(tx, topY + b.height * 0.72 + 6.4, tz);
      goldAccentGeoms.push(cross);
    } else if (b.kind === 'hospital') {
      flatRoofGeoms.push(cap);
      // Medical cross roof emblem
      const crossA = new THREE.BoxGeometry(3.8, 0.25, 1.2);
      crossA.translate(cx, topY + 0.14, cz);
      terracottaRoofGeoms.push(crossA);
      const crossB = new THREE.BoxGeometry(1.2, 0.25, 3.8);
      crossB.translate(cx, topY + 0.14, cz);
      terracottaRoofGeoms.push(crossB);
    } else if (b.kind === 'monument') {
      flatRoofGeoms.push(cap);
      const plinth = new THREE.BoxGeometry(minSpan * 0.55, 2.2, minSpan * 0.55);
      plinth.translate(cx, topY + 1.1, cz);
      industrialRoofGeoms.push(plinth);
      const obelisk = new THREE.CylinderGeometry(0.7, 1.45, 7.5, 4);
      obelisk.rotateY(Math.PI / 4);
      obelisk.translate(cx, topY + 5.9, cz);
      goldAccentGeoms.push(obelisk);
    } else if (b.roofStyle === 'sloped-terracotta') {
      cap.dispose();
      terracottaRoofGeoms.push(createSlopedRoofGeometry(pts, topY, Math.min(3.2, minSpan * 0.32)));
    } else if (b.roofStyle === 'steep-slate') {
      cap.dispose();
      slateRoofGeoms.push(createSlopedRoofGeometry(pts, topY, Math.min(4.8, minSpan * 0.52)));
    } else if (b.roofStyle === 'pitched-slate') {
      cap.dispose();
      slateRoofGeoms.push(createSlopedRoofGeometry(pts, topY, Math.min(3.5, minSpan * 0.36)));
    } else if (b.roofStyle === 'industrial') {
      industrialRoofGeoms.push(cap);
    } else {
      flatRoofGeoms.push(cap);
    }
  }

  const meshes: THREE.Mesh[] = [];
  const textures: THREE.Texture[] = [];

  const pushMerged = (geoms: THREE.BufferGeometry[], mat: THREE.Material, name: string) => {
    const merged = mergeSimpleGeometries(geoms);
    geoms.forEach((g) => g.dispose());
    if (!merged) return;
    const mesh = new THREE.Mesh(merged, mat);
    mesh.name = name;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    meshes.push(mesh);
  };

  houseWallBuckets.forEach((bucket, idx) => {
    if (bucket.length === 0) return;
    const mat = new THREE.MeshStandardMaterial({
      color: new THREE.Color(region.wallPalette[idx]),
      roughness: 0.88,
      metalness: 0.02,
    });
    pushMerged(bucket, mat, `HouseWalls_${idx}`);
  });

  if (apartmentWallGeoms.length > 0) {
    const tex = createWindowFacadeTexture('#dce2ea');
    textures.push(tex);
    const mat = new THREE.MeshStandardMaterial({
      map: tex,
      roughness: 0.65,
      metalness: 0.12,
    });
    pushMerged(apartmentWallGeoms, mat, 'ApartmentWalls');
  }

  if (commercialWallGeoms.length > 0) {
    const tex = createWindowFacadeTexture('#d5dde6');
    textures.push(tex);
    const mat = new THREE.MeshStandardMaterial({
      map: tex,
      roughness: 0.5,
      metalness: 0.18,
    });
    pushMerged(commercialWallGeoms, mat, 'CommercialWalls');
  }

  if (institutionalWallGeoms.length > 0) {
    const mat = new THREE.MeshStandardMaterial({
      color: 0xf8fafc,
      roughness: 0.8,
      metalness: 0.04,
    });
    pushMerged(institutionalWallGeoms, mat, 'InstitutionalWalls');
  }

  if (terracottaRoofGeoms.length > 0) {
    const mat = new THREE.MeshStandardMaterial({
      color: new THREE.Color(region.roofPalette[0] || '#be4f36'),
      roughness: 0.82,
      metalness: 0.04,
    });
    pushMerged(terracottaRoofGeoms, mat, 'TerracottaRoofs');
  }

  if (slateRoofGeoms.length > 0) {
    const mat = new THREE.MeshStandardMaterial({
      color: 0x3b4452,
      roughness: 0.78,
      metalness: 0.08,
    });
    pushMerged(slateRoofGeoms, mat, 'SlateRoofs');
  }

  if (flatRoofGeoms.length > 0) {
    const mat = new THREE.MeshStandardMaterial({
      color: 0xcbd5e1,
      roughness: 0.9,
      metalness: 0.04,
    });
    pushMerged(flatRoofGeoms, mat, 'FlatRoofs');
  }

  if (industrialRoofGeoms.length > 0) {
    const mat = new THREE.MeshStandardMaterial({
      color: 0x64748b,
      roughness: 0.55,
      metalness: 0.4,
    });
    pushMerged(industrialRoofGeoms, mat, 'IndustrialRoofs');
  }

  if (domeAccentGeoms.length > 0) {
    const mat = new THREE.MeshStandardMaterial({
      color: 0x0f9d8a,
      roughness: 0.35,
      metalness: 0.25,
    });
    pushMerged(domeAccentGeoms, mat, 'MosqueDomes');
  }

  if (goldAccentGeoms.length > 0) {
    const mat = new THREE.MeshStandardMaterial({
      color: 0xeab308,
      roughness: 0.28,
      metalness: 0.82,
    });
    pushMerged(goldAccentGeoms, mat, 'GoldFinials');
  }

  return { meshes, textures };
}

function createPalmGeometry(): { trunk: THREE.BufferGeometry; crown: THREE.BufferGeometry } {
  // Curved segmented coconut palm trunk (~10m tall)
  const trunkParts: THREE.BufferGeometry[] = [];
  const segCount = 5;
  let curX = 0;
  let curY = 0;
  for (let i = 0; i < segCount; i++) {
    const t0 = i / segCount;
    const t1 = (i + 1) / segCount;
    const rBot = 0.28 * (1 - t0 * 0.45);
    const rTop = 0.28 * (1 - t1 * 0.45);
    const segH = 2.05;
    const leanX = (i + 0.5) * 0.14;
    const seg = new THREE.CylinderGeometry(rTop, rBot, segH + 0.08, 7);
    seg.rotateZ(-leanX * 0.22);
    seg.translate(curX + leanX * 0.22, curY + segH * 0.5, 0);
    trunkParts.push(seg);
    curX += leanX * 0.42;
    curY += segH * 0.96;
  }
  const trunk = mergeSimpleGeometries(trunkParts)!;
  trunkParts.forEach((g) => g.dispose());

  // Arching palm frond crown + coconuts
  const crownParts: THREE.BufferGeometry[] = [];
  const frondCount = 8;
  for (let f = 0; f < frondCount; f++) {
    const angle = (f / frondCount) * Math.PI * 2;
    const pitch = f % 2 === 0 ? 0.22 : -0.14;
    const blade = new THREE.ConeGeometry(0.65, 3.8, 4);
    blade.scale(1.0, 1.0, 0.14);
    blade.rotateZ(-(Math.PI * 0.42 + pitch));
    blade.translate(1.85, curY + 0.15 - pitch * 0.9, 0);
    blade.rotateY(angle);
    // Offset around curved trunk top
    blade.translate(curX, 0, 0);
    crownParts.push(blade);
  }
  const crown = mergeSimpleGeometries(crownParts)!;
  crownParts.forEach((g) => g.dispose());

  return { trunk, crown };
}

function createBroadleafGeometry(): { trunk: THREE.BufferGeometry; crown: THREE.BufferGeometry } {
  const trunk = new THREE.CylinderGeometry(0.24, 0.38, 3.8, 7);
  trunk.translate(0, 1.9, 0);

  const c1 = new THREE.IcosahedronGeometry(2.3, 1);
  c1.translate(0, 4.9, 0);
  const c2 = new THREE.IcosahedronGeometry(1.65, 1);
  c2.translate(1.1, 4.2, 0.6);
  const c3 = new THREE.IcosahedronGeometry(1.6, 1);
  c3.translate(-1.0, 4.3, -0.5);

  const crown = mergeSimpleGeometries([c1, c2, c3])!;
  c1.dispose();
  c2.dispose();
  c3.dispose();
  return { trunk, crown };
}

function createConiferGeometry(): { trunk: THREE.BufferGeometry; crown: THREE.BufferGeometry } {
  const trunk = new THREE.CylinderGeometry(0.22, 0.36, 3.0, 7);
  trunk.translate(0, 1.5, 0);

  const t1 = new THREE.ConeGeometry(2.3, 3.4, 8);
  t1.translate(0, 3.8, 0);
  const t2 = new THREE.ConeGeometry(1.8, 3.0, 8);
  t2.translate(0, 5.5, 0);
  const t3 = new THREE.ConeGeometry(1.2, 2.5, 8);
  t3.translate(0, 7.0, 0);

  const crown = mergeSimpleGeometries([t1, t2, t3])!;
  t1.dispose();
  t2.dispose();
  t3.dispose();
  return { trunk, crown };
}

function pointInsideBox(x: number, z: number, box: [number, number, number, number]): boolean {
  return x >= box[0] && x <= box[2] && z >= box[1] && z <= box[3];
}

function pointNearRoad(x: number, z: number, roads: StreetRoad[]): boolean {
  for (const r of roads) {
    const pad = r.width * 0.5 + 1.6;
    for (let i = 1; i < r.points.length; i++) {
      const [x0, z0] = r.points[i - 1];
      const [x1, z1] = r.points[i];
      const dx = x1 - x0;
      const dz = z1 - z0;
      const lenSq = dx * dx + dz * dz || 1;
      const t = Math.max(0, Math.min(1, ((x - x0) * dx + (z - z0) * dz) / lenSq));
      const px = x0 + t * dx;
      const pz = z0 + t * dz;
      if (Math.hypot(x - px, z - pz) < pad) return true;
    }
  }
  return false;
}

function createTreesInstanced(
  data: StreetWorldData,
  elevation: ElevationField,
  region: RegionProfile,
): { meshes: THREE.InstancedMesh[]; disposables: (THREE.BufferGeometry | THREE.Material)[] } {
  const buildingBoxes: [number, number, number, number][] = data.buildings.map((b) => {
    let minX = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxZ = -Infinity;
    for (const [x, z] of b.points) {
      if (x < minX) minX = x;
      if (z < minZ) minZ = z;
      if (x > maxX) maxX = x;
      if (z > maxZ) maxZ = z;
    }
    return [minX - 2.2, minZ - 2.2, maxX + 2.2, maxZ + 2.2];
  });

  const waterBoxes: [number, number, number, number][] = data.polygons
    .filter((p) => p.kind === 'water' || p.kind === 'beach')
    .map((p) => {
      let minX = Infinity;
      let minZ = Infinity;
      let maxX = -Infinity;
      let maxZ = -Infinity;
      for (const [x, z] of p.points) {
        if (x < minX) minX = x;
        if (z < minZ) minZ = z;
        if (x > maxX) maxX = x;
        if (z > maxZ) maxZ = z;
      }
      return [minX, minZ, maxX, maxZ];
    });

  const candidates: [number, number][] = [...data.treePoints];

  // Roadside avenues
  for (const r of data.roads) {
    if (r.isBridge || r.tier === 'footpath') continue;
    const offset = r.width * 0.5 + 3.0;
    for (let i = 1; i < r.points.length; i++) {
      const [x0, z0] = r.points[i - 1];
      const [x1, z1] = r.points[i];
      const dist = Math.hypot(x1 - x0, z1 - z0);
      if (dist < 14) continue;
      const nx = -(z1 - z0) / dist;
      const nz = (x1 - x0) / dist;
      const count = Math.floor(dist / 24);
      for (let k = 1; k <= count; k++) {
        const t = k / (count + 1);
        const side = k % 2 === 0 ? 1 : -1;
        candidates.push([x0 + (x1 - x0) * t + nx * offset * side, z0 + (z1 - z0) * t + nz * offset * side]);
      }
    }
  }

  // Coordinate-locked natural open-land & park scatter across full extent
  const scatterSpan = elevation.halfExtent - 35;
  const bandLat = Math.round(data.centerLat * 5) / 5;
  const degLatStep = 55 / 111319.49;
  const degLonStep = 55 / (111319.49 * Math.max(0.2, Math.cos((bandLat * Math.PI) / 180)));
  const minGeo = localMetersToLatLon(-scatterSpan, scatterSpan, data.centerLat, data.centerLon);
  const maxGeo = localMetersToLatLon(scatterSpan, -scatterSpan, data.centerLat, data.centerLon);

  const giMin = Math.floor(minGeo.lon / degLonStep);
  const giMax = Math.ceil(maxGeo.lon / degLonStep);
  const gjMin = Math.floor(minGeo.lat / degLatStep);
  const gjMax = Math.ceil(maxGeo.lat / degLatStep);

  for (let gj = gjMin; gj <= gjMax; gj++) {
    for (let gi = giMin; gi <= giMax; gi++) {
      const h1 = Math.sin(gi * 127.1 + gj * 311.7) * 43758.5453;
      const h2 = Math.sin(gi * 269.5 + gj * 183.3) * 28461.1234;
      const f1 = h1 - Math.floor(h1);
      const f2 = h2 - Math.floor(h2);
      if (f1 > 0.52) continue;
      const tLat = (gj + 0.15 + f1 * 0.7) * degLatStep;
      const tLon = (gi + 0.15 + f2 * 0.7) * degLonStep;
      candidates.push(latLonToLocalMeters(tLat, tLon, data.centerLat, data.centerLon));
    }
  }

  const placed: { x: number; y: number; z: number; yaw: number; scale: number }[] = [];
  const MAX_TREES = 340;
  const boundLimit = elevation.halfExtent - 30;

  for (let i = 0; i < candidates.length && placed.length < MAX_TREES; i++) {
    const [x, z] = candidates[i];
    if (Math.abs(x) > boundLimit || Math.abs(z) > boundLimit) continue;

    // Exclude ocean/water elevation
    if (elevation.isCoastal && elevation.sampleRawElevation(x, z) <= 0.35) continue;

    // Exclude buildings & roads
    if (buildingBoxes.some((box) => pointInsideBox(x, z, box))) continue;
    if (waterBoxes.some((box) => pointInsideBox(x, z, box))) continue;
    if (pointNearRoad(x, z, data.roads)) continue;

    // Enforce minimum spacing between trees
    if (placed.some((p) => Math.hypot(p.x - x, p.z - z) < 11)) continue;

    const y = Math.max(0.1, elevation.sampleHeight(x, z));
    const hash = Math.abs(Math.sin(x * 0.37 + z * 0.71) * 43758.5453);
    const frac = hash - Math.floor(hash);
    placed.push({
      x,
      y,
      z,
      yaw: frac * Math.PI * 2,
      scale: 0.85 + frac * 0.32,
    });
  }

  if (placed.length === 0) {
    return { meshes: [], disposables: [] };
  }

  const treeGeom =
    region.treeType === 'coconut-palm' || region.treeType === 'date-palm'
      ? createPalmGeometry()
      : region.treeType === 'conifer'
        ? createConiferGeometry()
        : createBroadleafGeometry();

  const trunkMat = new THREE.MeshStandardMaterial({
    color: region.treeType === 'conifer' ? 0x5c4330 : 0x7c5d43,
    roughness: 0.92,
    metalness: 0.02,
  });

  const crownMat = new THREE.MeshStandardMaterial({
    color:
      region.treeType === 'conifer'
        ? 0x2f643e
        : region.treeType === 'date-palm'
          ? 0x4f7d3a
          : 0x3f8b38,
    roughness: 0.82,
    metalness: 0.02,
    side: THREE.DoubleSide,
  });

  const trunkInst = new THREE.InstancedMesh(treeGeom.trunk, trunkMat, placed.length);
  const crownInst = new THREE.InstancedMesh(treeGeom.crown, crownMat, placed.length);
  trunkInst.name = 'ProceduralTreeTrunks';
  crownInst.name = 'ProceduralTreeCrowns';
  trunkInst.castShadow = true;
  crownInst.castShadow = true;
  crownInst.receiveShadow = true;

  const dummy = new THREE.Object3D();
  const tint = new THREE.Color();

  for (let i = 0; i < placed.length; i++) {
    const p = placed[i];
    dummy.position.set(p.x, p.y - 0.1, p.z);
    dummy.rotation.set(0, p.yaw, 0);
    dummy.scale.setScalar(p.scale);
    dummy.updateMatrix();

    trunkInst.setMatrixAt(i, dummy.matrix);
    crownInst.setMatrixAt(i, dummy.matrix);

    const shade = 0.88 + ((i * 37) % 100) / 400;
    tint.setRGB(shade, Math.min(1.12, shade + 0.04), shade * 0.95);
    crownInst.setColorAt(i, tint);
  }

  trunkInst.instanceMatrix.needsUpdate = true;
  crownInst.instanceMatrix.needsUpdate = true;
  if (crownInst.instanceColor) crownInst.instanceColor.needsUpdate = true;

  trunkInst.computeBoundingSphere();
  crownInst.computeBoundingSphere();

  return {
    meshes: [trunkInst, crownInst],
    disposables: [treeGeom.trunk, treeGeom.crown, trunkMat, crownMat],
  };
}

function createStreetBeacon(
  title: string,
  subtitle: string | undefined,
  x: number,
  groundY: number,
  z: number,
): { group: THREE.Group; disposables: (THREE.BufferGeometry | THREE.Material | THREE.Texture)[] } {
  const group = new THREE.Group();
  group.name = 'StreetLandmarkBeacon';
  group.position.set(x, groundY, z);

  const ringGeom = new THREE.RingGeometry(2.2, 2.8, 32);
  ringGeom.rotateX(-Math.PI / 2);
  const ringMat = new THREE.MeshStandardMaterial({
    color: 0xf97316,
    emissive: 0xea580c,
    emissiveIntensity: 0.65,
    side: THREE.DoubleSide,
  });
  const ring = new THREE.Mesh(ringGeom, ringMat);
  ring.position.y = 0.25;
  group.add(ring);

  const poleGeom = new THREE.CylinderGeometry(0.18, 0.25, 16, 12);
  const poleMat = new THREE.MeshStandardMaterial({ color: 0xe2e8f0, metalness: 0.75, roughness: 0.25 });
  const pole = new THREE.Mesh(poleGeom, poleMat);
  pole.position.y = 8;
  pole.castShadow = true;
  group.add(pole);

  const orbGeom = new THREE.SphereGeometry(0.95, 18, 18);
  const orbMat = new THREE.MeshStandardMaterial({
    color: 0xf97316,
    emissive: 0xea580c,
    emissiveIntensity: 0.85,
  });
  const orb = new THREE.Mesh(orbGeom, orbMat);
  orb.position.y = 16.5;
  group.add(orb);

  // High-DPI bilingual canvas sprite label (supports Malayalam e.g. കടപ്പുറം)
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 144;
  const ctx = canvas.getContext('2d')!;

  ctx.fillStyle = 'rgba(10, 16, 31, 0.9)';
  ctx.strokeStyle = 'rgba(249, 115, 22, 0.75)';
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.roundRect(16, 16, 480, 112, 22);
  ctx.fill();
  ctx.stroke();

  ctx.textAlign = 'center';
  ctx.fillStyle = '#f8fafc';
  ctx.font = '700 40px "Plus Jakarta Sans", sans-serif';
  ctx.fillText(title, 256, subtitle ? 64 : 84);

  if (subtitle) {
    ctx.fillStyle = '#fdba74';
    ctx.font = '600 34px "Plus Jakarta Sans", "Noto Sans Malayalam", sans-serif';
    ctx.fillText(subtitle, 256, 108);
  }

  const labelTex = new THREE.CanvasTexture(canvas);
  labelTex.colorSpace = THREE.SRGBColorSpace;
  const spriteMat = new THREE.SpriteMaterial({
    map: labelTex,
    transparent: true,
    depthTest: false,
  });
  const sprite = new THREE.Sprite(spriteMat);
  sprite.position.set(0, 23, 0);
  sprite.scale.set(24, 6.75, 1);
  sprite.renderOrder = 40;
  group.add(sprite);

  return {
    group,
    disposables: [ringGeom, ringMat, poleGeom, poleMat, orbGeom, orbMat, labelTex, spriteMat],
  };
}

export function buildStreetWorld(
  data: StreetWorldData,
  elevation: ElevationField,
  region: RegionProfile,
  beacons: StreetBeaconSpec[] = [],
): StreetWorldHandle {
  const group = new THREE.Group();
  group.name = 'StreetLevelWorld';

  const disposables: (THREE.BufferGeometry | THREE.Material | THREE.Texture)[] = [];

  // 1. Displaced Terrain Mesh + OSM Land-Use Surface Texture
  const size = elevation.halfExtent * 2;
  const segs = elevation.gridSize - 1;
  const terrainGeom = new THREE.PlaneGeometry(size, size, segs, segs);
  terrainGeom.rotateX(-Math.PI / 2);

  const posAttr = terrainGeom.getAttribute('position') as THREE.BufferAttribute;
  for (let i = 0; i < posAttr.count; i++) {
    const x = posAttr.getX(i);
    const z = posAttr.getZ(i);
    posAttr.setY(i, elevation.sampleHeight(x, z));
  }
  posAttr.needsUpdate = true;
  terrainGeom.computeVertexNormals();

  const terrainTex = createGroundTexture(data, elevation, region, elevation.halfExtent);
  const terrainMat = new THREE.MeshStandardMaterial({
    map: terrainTex,
    roughness: 0.94,
    metalness: 0.02,
  });

  const terrainMesh = new THREE.Mesh(terrainGeom, terrainMat);
  terrainMesh.name = 'StreetTerrainMesh';
  terrainMesh.receiveShadow = true;
  group.add(terrainMesh);
  disposables.push(terrainGeom, terrainTex, terrainMat);

  // 2. Specular Water Bodies (rivers, canals, lakes, sea)
  const waterParts = buildWaterPolygonsGeometry(data, elevation);
  const waterMerged = mergeSimpleGeometries(waterParts);
  waterParts.forEach((g) => g.dispose());
  if (waterMerged) {
    const waterMat = new THREE.MeshStandardMaterial({
      color: new THREE.Color(region.waterColor),
      roughness: 0.14,
      metalness: 0.22,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    });
    const waterMesh = new THREE.Mesh(waterMerged, waterMat);
    waterMesh.name = 'StreetWaterMesh';
    waterMesh.receiveShadow = true;
    group.add(waterMesh);
    disposables.push(waterMerged, waterMat);
  }

  // 3. 3D Roads, Lane Markings & Bridges
  const highwayGeoms: THREE.BufferGeometry[] = [];
  const laneDashGeoms: THREE.BufferGeometry[] = [];
  const secondaryGeoms: THREE.BufferGeometry[] = [];
  const localGeoms: THREE.BufferGeometry[] = [];
  const footpathGeoms: THREE.BufferGeometry[] = [];
  const bridgeStructGeoms: THREE.BufferGeometry[] = [];

  for (const road of data.roads) {
    const yOff =
      road.tier === 'highway'
        ? 0.15
        : road.tier === 'secondary'
          ? 0.13
          : road.tier === 'local'
            ? 0.11
            : 0.09;
    const ribbon = buildRibbonGeometry(road.points, road.width, elevation, yOff, road.isBridge);
    if (!ribbon) continue;

    if (road.tier === 'highway') {
      highwayGeoms.push(ribbon);
      laneDashGeoms.push(...buildHighwayCenterDashes(road.points, elevation, road.isBridge));
    } else if (road.tier === 'secondary') {
      secondaryGeoms.push(ribbon);
    } else if (road.tier === 'local') {
      localGeoms.push(ribbon);
    } else {
      footpathGeoms.push(ribbon);
    }

    if (road.isBridge) {
      bridgeStructGeoms.push(...buildBridgeStructure(road, elevation));
    }
  }

  const addRoadBatch = (geoms: THREE.BufferGeometry[], color: number, roughness: number, name: string) => {
    const merged = mergeSimpleGeometries(geoms);
    geoms.forEach((g) => g.dispose());
    if (!merged) return;
    const mat = new THREE.MeshStandardMaterial({
      color,
      roughness,
      metalness: 0.04,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });
    const mesh = new THREE.Mesh(merged, mat);
    mesh.name = name;
    mesh.receiveShadow = true;
    mesh.castShadow = name === 'BridgeStructures';
    group.add(mesh);
    disposables.push(merged, mat);
  };

  addRoadBatch(highwayGeoms, 0x323944, 0.85, 'HighwayRoads');
  addRoadBatch(laneDashGeoms, 0xf8fafc, 0.6, 'HighwayLaneMarkings');
  addRoadBatch(secondaryGeoms, 0x414a57, 0.86, 'SecondaryRoads');
  addRoadBatch(localGeoms, 0x586270, 0.88, 'LocalStreets');
  addRoadBatch(footpathGeoms, 0xb99d7a, 0.92, 'Footpaths');
  addRoadBatch(bridgeStructGeoms, 0xcbd5e1, 0.8, 'BridgeStructures');

  // 4. Tagged 3D Buildings with Regional Roofs
  const builtBuildings = buildBuildingsBatched(data.buildings, elevation, region);
  for (const m of builtBuildings.meshes) {
    group.add(m);
    disposables.push(m.geometry, m.material as THREE.Material);
  }
  disposables.push(...builtBuildings.textures);

  // 5. Procedural Trees (InstancedMesh, zero living creatures)
  const trees = createTreesInstanced(data, elevation, region);
  for (const inst of trees.meshes) {
    group.add(inst);
  }
  disposables.push(...trees.disposables);

  // 6. Geographically Anchored Landmark Beacons (e.g. Kadappuram · കടപ്പുറം strictly at 10.5424302, 76.0277580)
  for (const b of beacons) {
    const groundY = Math.max(0.1, elevation.sampleHeight(b.x, b.z));
    const beacon = createStreetBeacon(b.title, b.subtitle, b.x, groundY, b.z);
    group.add(beacon.group);
    disposables.push(...beacon.disposables);
  }

  return {
    group,
    dispose: () => {
      for (const d of disposables) {
        d.dispose();
      }
    },
  };
}
