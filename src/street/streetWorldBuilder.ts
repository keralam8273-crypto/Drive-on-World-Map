import * as THREE from 'three';
import { LANDMARK_PRESETS, OsmLayerConfig } from '../globe/osmLayers';
import { ElevationField, latLonToLocalMeters, localMetersToLatLon } from './elevationProvider';
import {
  BuildingKind,
  StreetAeroway,
  StreetBuilding,
  StreetPlaceSign,
  StreetRoad,
  StreetWorldData,
} from './osmStreetData';
import { RegionProfile } from './regionProfile';
import { createStreetTileUnderlay, TileImageLookup } from './streetTileUnderlay';

export interface StreetWorldHandle {
  group: THREE.Group;
  setRevealProgress?: (progress: number, isSwap: boolean) => void;
  dispose: () => void;
}

export interface StreetBeaconSpec {
  title: string;
  subtitle?: string;
  x: number;
  z: number;
}

export interface StreetBuildOptions {
  layer: OsmLayerConfig;
  tileLookup: TileImageLookup | null;
  forceOffline: boolean;
  onTextureUpdate: () => void;
  beacons?: StreetBeaconSpec[];
}

interface RevealUniforms {
  uChunkReveal: { value: number };
  uSwapMode: { value: number };
}

function applyGtaRevealShader(mat: THREE.Material, uniforms: RevealUniforms): void {
  mat.customProgramCacheKey = () => 'gta-chunk-reveal-v1';
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uChunkReveal = uniforms.uChunkReveal;
    shader.uniforms.uSwapMode = uniforms.uSwapMode;

    shader.vertexShader = `varying float vGtaViewDist;\n${shader.vertexShader}`.replace(
      '#include <project_vertex>',
      `#include <project_vertex>\n  vGtaViewDist = -mvPosition.z;`,
    );

    shader.fragmentShader =
      `uniform float uChunkReveal;\nuniform float uSwapMode;\nvarying float vGtaViewDist;\n${shader.fragmentShader}`.replace(
        '#include <dithering_fragment>',
        `#include <dithering_fragment>
  float gtaDistFade = 1.0 - smoothstep(430.0, 630.0, vGtaViewDist);
  float gtaReveal = uSwapMode > 0.5
    ? mix(1.0, uChunkReveal, smoothstep(85.0, 175.0, vGtaViewDist))
    : uChunkReveal;
  float gtaVis = min(gtaReveal, gtaDistFade);
  if (gtaVis < 0.995) {
    float gtaDither = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
    if (gtaDither > gtaVis) discard;
  }`,
      );
  };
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
      ctx.fillStyle = 'rgba(186, 230, 253, 0.35)';
      ctx.fillRect(wx + 3, wy + 3, 14, 28);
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

function createShopPlasterWallTexture(wallColorHex: string): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 256;
  const ctx = canvas.getContext('2d')!;

  ctx.fillStyle = wallColorHex;
  ctx.fillRect(0, 0, 256, 256);

  // Warm shop floor molding band and subtle stucco shade
  ctx.fillStyle = 'rgba(15, 23, 42, 0.08)';
  ctx.fillRect(0, 0, 256, 8);
  ctx.fillRect(0, 236, 256, 20);

  // Upper veranda/window accents that stay subtle
  for (let col = 0; col < 2; col++) {
    const wx = col * 128 + 38;
    ctx.fillStyle = '#334e68';
    ctx.fillRect(wx, 58, 52, 46);
    ctx.fillStyle = 'rgba(224, 242, 254, 0.32)';
    ctx.fillRect(wx + 4, 62, 18, 38);
    ctx.fillStyle = 'rgba(255, 255, 255, 0.38)';
    ctx.fillRect(wx - 4, 104, 60, 5);
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  return tex;
}

function createRollingShutterTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 128;
  const ctx = canvas.getContext('2d')!;

  // Galvanized steel rolling shutter frame + top roll hood
  ctx.fillStyle = '#64748b';
  ctx.fillRect(0, 0, 128, 128);

  // Top shutter hood box
  ctx.fillStyle = '#334155';
  ctx.fillRect(0, 0, 128, 16);

  // Ribbed horizontal rolling metal slats
  for (let y = 18; y < 118; y += 7) {
    ctx.fillStyle = '#cbd5e1';
    ctx.fillRect(4, y, 120, 3);
    ctx.fillStyle = '#475569';
    ctx.fillRect(4, y + 3, 120, 2);
  }

  // Bottom heavy lock bar & center latch handle
  ctx.fillStyle = '#1e293b';
  ctx.fillRect(2, 118, 124, 10);
  ctx.fillStyle = '#94a3b8';
  ctx.fillRect(52, 112, 24, 5);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  return tex;
}

// Canvas helper: fit text cleanly inside maxWidth with optional crisp Malayalam/Latin rendering
function drawFittedText(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  maxWidth: number,
  startPx: number,
  minPx: number,
  weight = '700',
): void {
  let fontSize = startPx;
  while (fontSize > minPx) {
    ctx.font = `${weight} ${fontSize}px "Plus Jakarta Sans", "Noto Sans Malayalam", sans-serif`;
    if (ctx.measureText(text).width <= maxWidth) break;
    fontSize -= 2;
  }
  ctx.font = `${weight} ${fontSize}px "Plus Jakarta Sans", "Noto Sans Malayalam", sans-serif`;
  ctx.fillText(text, x, y, maxWidth);
}

/**
 * Instant synchronous 2D OSM ground plane shown from frame 0 while DEM & Overpass load.
 */
export function createProvisionalGround(
  centerLat: number,
  centerLon: number,
  halfExtent: number,
  layer: OsmLayerConfig,
  region: RegionProfile,
  tileLookup: TileImageLookup | null,
  forceOffline: boolean,
  onTextureUpdate: () => void,
): StreetWorldHandle {
  const group = new THREE.Group();
  group.name = 'ProvisionalOsmGround';

  const underlay = createStreetTileUnderlay(
    centerLat,
    centerLon,
    halfExtent,
    layer,
    region,
    tileLookup,
    forceOffline,
    onTextureUpdate,
  );

  const geom = new THREE.PlaneGeometry(halfExtent * 2, halfExtent * 2, 1, 1);
  geom.rotateX(-Math.PI / 2);
  const mat = new THREE.MeshStandardMaterial({
    map: underlay.texture,
    roughness: 0.94,
    metalness: 0.02,
  });

  const mesh = new THREE.Mesh(geom, mat);
  mesh.position.y = 0.02;
  mesh.receiveShadow = true;
  group.add(mesh);

  return {
    group,
    dispose: () => {
      geom.dispose();
      mat.dispose();
      underlay.dispose();
    },
  };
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

function findFrontFacadeEdge(pts: [number, number][]): {
  cx: number;
  cz: number;
  nx: number;
  nz: number;
  tx: number;
  tz: number;
  len: number;
  yaw: number;
} {
  let bestLen = 0;
  let fx0 = pts[0][0];
  let fz0 = pts[0][1];
  let fx1 = pts[1][0];
  let fz1 = pts[1][1];

  for (let i = 0; i < pts.length; i++) {
    const [x0, z0] = pts[i];
    const [x1, z1] = pts[(i + 1) % pts.length];
    const len = Math.hypot(x1 - x0, z1 - z0);
    if (len > bestLen) {
      bestLen = len;
      fx0 = x0;
      fz0 = z0;
      fx1 = x1;
      fz1 = z1;
    }
  }

  const len = bestLen || 1;
  const tx = (fx1 - fx0) / len;
  const tz = (fz1 - fz0) / len;
  // CCW outward normal for (x, z)
  const nx = -tz;
  const nz = tx;
  const yaw = Math.atan2(nx, nz);

  return {
    cx: (fx0 + fx1) * 0.5,
    cz: (fz0 + fz1) * 0.5,
    nx,
    nz,
    tx,
    tz,
    len,
    yaw,
  };
}

function createParapetSegments(pts: [number, number][], topY: number, height = 0.52): THREE.BufferGeometry[] {
  const parts: THREE.BufferGeometry[] = [];
  for (let i = 0; i < pts.length; i++) {
    const [x0, z0] = pts[i];
    const [x1, z1] = pts[(i + 1) % pts.length];
    const dx = x1 - x0;
    const dz = z1 - z0;
    const len = Math.hypot(dx, dz);
    if (len < 0.8) continue;

    const nx = -dz / len;
    const nz = dx / len;
    const rail = new THREE.BoxGeometry(len, height, 0.24);
    rail.rotateY(Math.atan2(-dz, dx));
    rail.translate((x0 + x1) * 0.5 - nx * 0.12, topY + height * 0.5, (z0 + z1) * 0.5 - nz * 0.12);
    parts.push(rail);
  }
  return parts;
}

function createHouseWallTexture(wallColorHex: string, variantSeed: number): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 256;
  const ctx = canvas.getContext('2d')!;

  ctx.fillStyle = wallColorHex;
  ctx.fillRect(0, 0, 256, 256);

  // Subtle plinth & plaster banding
  ctx.fillStyle = 'rgba(15, 23, 42, 0.09)';
  ctx.fillRect(0, 224, 256, 32);
  ctx.fillRect(0, 122, 256, 6);

  // Varied residential windows by location seed
  const cols = variantSeed % 2 === 0 ? 3 : 2;
  const stepX = Math.floor(256 / cols);
  for (let row = 0; row < 2; row++) {
    for (let col = 0; col < cols; col++) {
      const wx = col * stepX + Math.floor(stepX * 0.28);
      const wy = row * 128 + 30;
      const ww = cols === 3 ? 38 : 54;
      const wh = 46;
      // Timber or painted frame
      ctx.fillStyle = variantSeed % 3 === 0 ? '#5b3a29' : '#334155';
      ctx.fillRect(wx - 4, wy - 4, ww + 8, wh + 8);
      // Glazed pane
      ctx.fillStyle = '#294863';
      ctx.fillRect(wx, wy, ww, wh);
      ctx.fillStyle = 'rgba(186, 230, 253, 0.38)';
      ctx.fillRect(wx + 4, wy + 4, Math.floor(ww * 0.42), wh - 8);
      // Sunshade sill
      ctx.fillStyle = 'rgba(255,255,255,0.42)';
      ctx.fillRect(wx - 6, wy + wh + 3, ww + 12, 5);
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

function buildBuildingsBatched(
  buildings: StreetBuilding[],
  roads: StreetRoad[],
  elevation: ElevationField,
  region: RegionProfile,
  revealUniforms: RevealUniforms,
): { meshes: THREE.Mesh[]; textures: THREE.Texture[] } {
  const houseWallBuckets: THREE.BufferGeometry[][] = region.wallPalette.map(() => []);
  const apartmentWallGeoms: THREE.BufferGeometry[] = [];
  const commercialWallGeoms: THREE.BufferGeometry[] = [];
  const shutterGeoms: THREE.BufferGeometry[] = [];
  const institutionalWallGeoms: THREE.BufferGeometry[] = [];
  const doorGeoms: THREE.BufferGeometry[] = [];
  const windowGlassGeoms: THREE.BufferGeometry[] = [];
  const compoundWallGeoms: THREE.BufferGeometry[] = [];
  const compoundCapGeoms: THREE.BufferGeometry[] = [];
  const gateGeoms: THREE.BufferGeometry[] = [];
  const yardContainerGeoms: THREE.BufferGeometry[] = [];

  const terracottaRoofGeoms: THREE.BufferGeometry[] = [];
  const slateRoofGeoms: THREE.BufferGeometry[] = [];
  const flatRoofGeoms: THREE.BufferGeometry[] = [];
  const industrialRoofGeoms: THREE.BufferGeometry[] = [];
  const domeAccentGeoms: THREE.BufferGeometry[] = [];
  const goldAccentGeoms: THREE.BufferGeometry[] = [];
  const airportGlassGeoms: THREE.BufferGeometry[] = [];

  const clampCompoundPtOutsideRoads = (px: number, pz: number): [number, number] => {
    let rx = px;
    let rz = pz;
    for (const r of roads) {
      if (r.tier === 'footpath' || r.points.length < 2) continue;
      const minClear = r.width * 0.5 + 1.25;
      for (let i = 1; i < r.points.length; i++) {
        const [x0, z0] = r.points[i - 1];
        const [x1, z1] = r.points[i];
        const dx = x1 - x0;
        const dz = z1 - z0;
        const lenSq = dx * dx + dz * dz || 1;
        const t = Math.max(0, Math.min(1, ((rx - x0) * dx + (rz - z0) * dz) / lenSq));
        const cx = x0 + t * dx;
        const cz = z0 + t * dz;
        const dist = Math.hypot(rx - cx, rz - cz);
        if (dist < minClear) {
          const ux = dist > 0.05 ? (rx - cx) / dist : 0;
          const uz = dist > 0.05 ? (rz - cz) / dist : 1;
          rx = cx + ux * minClear;
          rz = cz + uz * minClear;
        }
      }
    }
    return [rx, rz];
  };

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
    const facade = findFrontFacadeEdge(pts);

    // Route wall geometry by building tag
    if (b.kind === 'apartments') {
      apartmentWallGeoms.push(walls);
    } else if (b.kind === 'commercial') {
      commercialWallGeoms.push(walls);
    } else if (
      b.kind === 'mosque' ||
      b.kind === 'hospital' ||
      b.kind === 'church' ||
      b.kind === 'school' ||
      b.kind === 'airport'
    ) {
      institutionalWallGeoms.push(walls);
    } else if (b.kind === 'office' || b.kind === 'yard' || b.kind === 'warehouse') {
      if (b.isCivicCompound) {
        institutionalWallGeoms.push(walls);
      } else {
        houseWallBuckets[(b.colorIndex + 1) % houseWallBuckets.length].push(walls);
      }
    } else {
      houseWallBuckets[b.colorIndex % houseWallBuckets.length].push(walls);
    }

    // 3D front doors & framed facade windows for residential, office, school, hospital, airport
    if (
      b.kind === 'house' ||
      b.kind === 'office' ||
      b.kind === 'school' ||
      b.kind === 'hospital' ||
      b.kind === 'apartments'
    ) {
      const doorW = b.kind === 'house' ? 1.15 : 1.75;
      const doorH = Math.min(2.25, Math.max(1.75, b.height - 0.5));
      if (facade.len >= 3.0 && b.height >= 2.3) {
        const door = new THREE.BoxGeometry(doorW, doorH, 0.14);
        door.rotateY(facade.yaw);
        door.translate(
          facade.cx + facade.nx * 0.08,
          minGround + doorH * 0.5,
          facade.cz + facade.nz * 0.08,
        );
        doorGeoms.push(door);
      }

      if (facade.len >= 5.2 && b.height >= 2.6) {
        const winOffset = Math.min(facade.len * 0.3, 2.5);
        for (const side of [-1, 1]) {
          const win = new THREE.BoxGeometry(1.15, 1.05, 0.12);
          win.rotateY(facade.yaw);
          win.translate(
            facade.cx + facade.tx * (side * winOffset) + facade.nx * 0.07,
            minGround + 1.55,
            facade.cz + facade.tz * (side * winOffset) + facade.nz * 0.07,
          );
          windowGlassGeoms.push(win);
        }
      }
    }

    // Special architectural landmarks, shuttered shops, offices, yards, airports, & varied residential models
    if (b.kind === 'commercial') {
      // Kerala / local 1–2 floor shopfront with ribbed rolling metal shutters + front sunshade overhang
      const shutterBays = facade.len >= 9.0 ? 2 : 1;
      const bayW = Math.min(3.15, (facade.len - 1.2) / shutterBays - (shutterBays > 1 ? 0.5 : 0));
      if (bayW >= 1.5) {
        const bayH = Math.min(2.65, b.height - 0.45);
        const spanOffset = shutterBays === 2 ? bayW * 0.58 + 0.35 : 0;
        for (let sb = 0; sb < shutterBays; sb++) {
          const along = shutterBays === 2 ? (sb === 0 ? -spanOffset : spanOffset) : 0;
          const shutter = new THREE.BoxGeometry(bayW, bayH, 0.16);
          shutter.rotateY(facade.yaw);
          shutter.translate(
            facade.cx + facade.tx * along + facade.nx * 0.08,
            minGround + bayH * 0.5,
            facade.cz + facade.tz * along + facade.nz * 0.08,
          );
          shutterGeoms.push(shutter);
        }
      }

      // Projecting sunshade / shop rain canopy above shutters
      const canopyW = Math.min(facade.len + 0.4, Math.max(3.4, facade.len * 0.92));
      const canopyY = minGround + Math.min(3.05, b.height - 0.35);
      const canopy = new THREE.BoxGeometry(canopyW, 0.15, 1.15);
      canopy.rotateX(0.14);
      canopy.rotateY(facade.yaw);
      canopy.translate(facade.cx + facade.nx * 0.58, canopyY, facade.cz + facade.nz * 0.58);
      if (b.roofStyle === 'sloped-terracotta') {
        terracottaRoofGeoms.push(canopy);
        cap.dispose();
        terracottaRoofGeoms.push(createSlopedRoofGeometry(pts, topY, Math.min(2.15, minSpan * 0.24)));
      } else {
        industrialRoofGeoms.push(canopy);
        flatRoofGeoms.push(cap);
        commercialWallGeoms.push(...createParapetSegments(pts, topY, 0.42));
      }
    } else if (b.kind === 'airport') {
      flatRoofGeoms.push(cap);
      industrialRoofGeoms.push(...createParapetSegments(pts, topY, 0.55));
      if (facade.len >= 6) {
        const concourse = new THREE.BoxGeometry(Math.min(facade.len * 0.85, 28), Math.min(3.8, b.height * 0.72), 0.18);
        concourse.rotateY(facade.yaw);
        concourse.translate(
          facade.cx + facade.nx * 0.1,
          minGround + Math.min(2.4, b.height * 0.45),
          facade.cz + facade.nz * 0.1,
        );
        airportGlassGeoms.push(concourse);
      }

      // Airport control tower when terminal footprint is large
      if (minSpan >= 11 || b.height >= 6.5) {
        const tx = cx + facade.nx * 2.2;
        const tz = cz + facade.nz * 2.2;
        const shaftH = 11.5;
        const shaft = new THREE.CylinderGeometry(1.55, 2.05, shaftH, 8);
        shaft.translate(tx, topY + shaftH * 0.5, tz);
        institutionalWallGeoms.push(shaft);

        const cab = new THREE.CylinderGeometry(2.9, 2.1, 2.6, 8);
        cab.translate(tx, topY + shaftH + 1.2, tz);
        airportGlassGeoms.push(cab);

        const cabRoof = new THREE.CylinderGeometry(3.2, 3.2, 0.4, 8);
        cabRoof.translate(tx, topY + shaftH + 2.65, tz);
        industrialRoofGeoms.push(cabRoof);

        const mast = new THREE.CylinderGeometry(0.1, 0.15, 2.8, 6);
        mast.translate(tx, topY + shaftH + 4.1, tz);
        goldAccentGeoms.push(mast);
      }
    } else if (b.kind === 'yard') {
      industrialRoofGeoms.push(cap);
      institutionalWallGeoms.push(...createParapetSegments(pts, topY, 0.35));
      // Yard storage containers beside the depot building
      const cSideX = cx + facade.tx * (facade.len * 0.45 + 3.2);
      const cSideZ = cz + facade.tz * (facade.len * 0.45 + 3.2);
      const [clx, clz] = clampCompoundPtOutsideRoads(cSideX, cSideZ);
      if (Math.hypot(clx - cx, clz - cz) >= minSpan * 0.45) {
        const contY = Math.max(0.08, elevation.sampleHeight(clx, clz));
        const cont = new THREE.BoxGeometry(5.6, 2.55, 2.4);
        cont.rotateY(facade.yaw);
        cont.translate(clx, contY + 1.27, clz);
        yardContainerGeoms.push(cont);
      }
    } else if (b.kind === 'office') {
      if (b.roofStyle === 'sloped-terracotta' && !b.isCivicCompound) {
        cap.dispose();
        terracottaRoofGeoms.push(createSlopedRoofGeometry(pts, topY, Math.min(2.6, minSpan * 0.26)));
      } else {
        flatRoofGeoms.push(cap);
        institutionalWallGeoms.push(...createParapetSegments(pts, topY, 0.48));
      }
      if (facade.len >= 4.2) {
        const porchCanopy = new THREE.BoxGeometry(Math.min(4.2, facade.len * 0.56), 0.18, 1.35);
        porchCanopy.rotateY(facade.yaw);
        porchCanopy.translate(facade.cx + facade.nx * 0.68, minGround + 2.95, facade.cz + facade.nz * 0.68);
        industrialRoofGeoms.push(porchCanopy);
      }
    } else if (b.kind === 'house') {
      // 5 distinct coordinate-seeded residential variations (no uniform repeating houses)
      const houseVariant = Math.abs(Math.round(cx * 3.7 + cz * 5.3 + b.colorIndex)) % 5;
      const wallBucketIdx = b.colorIndex % houseWallBuckets.length;

      if (b.roofStyle === 'flat') {
        flatRoofGeoms.push(cap);
        if (houseVariant % 2 === 0) {
          houseWallBuckets[wallBucketIdx].push(...createParapetSegments(pts, topY, 0.55));
        } else {
          const hood = new THREE.BoxGeometry(Math.min(3.4, facade.len * 0.55), 0.16, 1.1);
          hood.rotateY(facade.yaw);
          hood.translate(facade.cx + facade.nx * 0.55, minGround + 2.85, facade.cz + facade.nz * 0.55);
          flatRoofGeoms.push(hood);
        }
      } else if (houseVariant === 1) {
        // Variant 1: Kerala sit-out / front veranda porch house with columns + sloped roof
        cap.dispose();
        terracottaRoofGeoms.push(createSlopedRoofGeometry(pts, topY, Math.min(2.9, minSpan * 0.3)));

        const porchW = Math.min(4.8, Math.max(2.8, facade.len * 0.56));
        const porchStep = new THREE.BoxGeometry(porchW, 0.36, 1.55);
        porchStep.rotateY(facade.yaw);
        porchStep.translate(facade.cx + facade.nx * 0.78, minGround + 0.14, facade.cz + facade.nz * 0.78);
        flatRoofGeoms.push(porchStep);

        for (const pSide of [-1, 1]) {
          const col = new THREE.BoxGeometry(0.24, 2.55, 0.24);
          col.rotateY(facade.yaw);
          col.translate(
            facade.cx + facade.tx * (pSide * (porchW * 0.42)) + facade.nx * 1.38,
            minGround + 1.55,
            facade.cz + facade.tz * (pSide * (porchW * 0.42)) + facade.nz * 1.38,
          );
          institutionalWallGeoms.push(col);
        }

        const porchRoof = new THREE.BoxGeometry(porchW + 0.45, 0.16, 1.85);
        porchRoof.rotateX(0.16);
        porchRoof.rotateY(facade.yaw);
        porchRoof.translate(facade.cx + facade.nx * 0.9, minGround + 2.9, facade.cz + facade.nz * 0.9);
        terracottaRoofGeoms.push(porchRoof);
      } else if (houseVariant === 2) {
        flatRoofGeoms.push(cap);
        houseWallBuckets[wallBucketIdx].push(...createParapetSegments(pts, topY, 0.54));

        const canopy = new THREE.BoxGeometry(Math.min(3.6, facade.len * 0.52), 0.18, 1.15);
        canopy.rotateY(facade.yaw);
        canopy.translate(facade.cx + facade.nx * 0.58, minGround + 2.95, facade.cz + facade.nz * 0.58);
        industrialRoofGeoms.push(canopy);
      } else if (houseVariant === 3) {
        cap.dispose();
        const pitchH =
          b.roofStyle === 'steep-slate' ? Math.min(4.6, minSpan * 0.48) : Math.min(3.3, minSpan * 0.34);
        slateRoofGeoms.push(createSlopedRoofGeometry(pts, topY, pitchH));

        const visor = new THREE.BoxGeometry(Math.min(3.0, facade.len * 0.45), 0.14, 0.9);
        visor.rotateX(0.15);
        visor.rotateY(facade.yaw);
        visor.translate(facade.cx + facade.nx * 0.45, minGround + 2.75, facade.cz + facade.nz * 0.45);
        slateRoofGeoms.push(visor);
      } else if (houseVariant === 4 && b.roofStyle !== 'steep-slate') {
        flatRoofGeoms.push(cap);
        houseWallBuckets[wallBucketIdx].push(...createParapetSegments(pts, topY, 0.45));

        const cabinW = Math.min(2.4, minSpan * 0.32);
        const cabin = new THREE.BoxGeometry(cabinW, 1.65, cabinW);
        cabin.translate(cx, topY + 0.82, cz);
        houseWallBuckets[wallBucketIdx].push(cabin);

        const cabinCap = new THREE.BoxGeometry(cabinW + 0.35, 0.16, cabinW + 0.35);
        cabinCap.translate(cx, topY + 1.72, cz);
        terracottaRoofGeoms.push(cabinCap);
      } else {
        cap.dispose();
        const roofTarget = b.roofStyle === 'sloped-terracotta' ? terracottaRoofGeoms : slateRoofGeoms;
        const roofH =
          b.roofStyle === 'sloped-terracotta'
            ? Math.min(3.0, minSpan * 0.3)
            : b.roofStyle === 'steep-slate'
              ? Math.min(4.7, minSpan * 0.5)
              : Math.min(3.4, minSpan * 0.35);
        roofTarget.push(createSlopedRoofGeometry(pts, topY, roofH));

        const windowHood = new THREE.BoxGeometry(Math.min(3.2, facade.len * 0.48), 0.12, 0.72);
        windowHood.rotateX(0.12);
        windowHood.rotateY(facade.yaw);
        windowHood.translate(facade.cx + facade.nx * 0.36, minGround + 2.65, facade.cz + facade.nz * 0.36);
        roofTarget.push(windowHood);
      }
    } else if (b.kind === 'mosque') {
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
      cap.dispose();
      slateRoofGeoms.push(createSlopedRoofGeometry(pts, topY, Math.min(3.8, minSpan * 0.35)));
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

    // Varied perimeter compound walls & gates:
    // STRICTLY EXCLUDE commercial shops AND roadside non-civic offices sitting right along the road edge
    const allowCompoundWall =
      b.kind === 'house' ||
      b.kind === 'mosque' ||
      b.kind === 'school' ||
      b.kind === 'temple' ||
      b.kind === 'church' ||
      b.kind === 'hospital' ||
      b.kind === 'yard' ||
      b.kind === 'airport' ||
      (b.kind === 'office' && (b.isCivicCompound || !b.nearRoadEdge));

    if (allowCompoundWall && minSpan >= 5.2 && pts.length <= 10 && (!elevation.isCoastal || minGround >= 0.45)) {
      const expandDist =
        b.kind === 'house' ? 3.2 : b.kind === 'yard' || b.kind === 'airport' ? 5.2 : 4.2;
      const wallHeight =
        b.kind === 'house'
          ? 1.15 + (b.colorIndex % 3) * 0.18
          : b.kind === 'yard' || b.kind === 'airport'
            ? 1.85
            : 1.45;
      const compPts: [number, number][] = pts.map(([px, pz]) => {
        const vx = px - cx;
        const vz = pz - cz;
        const vd = Math.hypot(vx, vz) || 1;
        return clampCompoundPtOutsideRoads(px + (vx / vd) * expandDist, pz + (vz / vd) * expandDist);
      });

      // Find compound front edge facing closest to facade centroid for the gate opening
      let gateEdgeIdx = 0;
      let bestGateScore = Infinity;
      for (let i = 0; i < compPts.length; i++) {
        const [ax, az] = compPts[i];
        const [bx, bz] = compPts[(i + 1) % compPts.length];
        const mx = (ax + bx) * 0.5;
        const mz = (az + bz) * 0.5;
        const d = Math.hypot(mx - facade.cx, mz - facade.cz);
        if (d < bestGateScore) {
          bestGateScore = d;
          gateEdgeIdx = i;
        }
      }

      for (let i = 0; i < compPts.length; i++) {
        const [ax, az] = compPts[i];
        const [bx, bz] = compPts[(i + 1) % compPts.length];
        const dx = bx - ax;
        const dz = bz - az;
        const edgeLen = Math.hypot(dx, dz);
        if (edgeLen < 2.2) continue;

        const ux = dx / edgeLen;
        const uz = dz / edgeLen;
        const yaw = Math.atan2(-dz, dx);

        if (i === gateEdgeIdx && edgeLen >= 5.0) {
          const gateW = b.kind === 'yard' || b.kind === 'airport' ? 4.6 : 3.4;
          const sideLen = (edgeLen - gateW) * 0.5;
          if (sideLen > 0.7) {
            for (const endSign of [-1, 1]) {
              const sMidX = endSign < 0 ? ax + ux * (sideLen * 0.5) : bx - ux * (sideLen * 0.5);
              const sMidZ = endSign < 0 ? az + uz * (sideLen * 0.5) : bz - uz * (sideLen * 0.5);
              const sY = Math.max(0.08, elevation.sampleHeight(sMidX, sMidZ));
              const seg = new THREE.BoxGeometry(sideLen, wallHeight, 0.24);
              seg.rotateY(yaw);
              seg.translate(sMidX, sY + wallHeight * 0.5 - 0.15, sMidZ);
              compoundWallGeoms.push(seg);

              const capSeg = new THREE.BoxGeometry(sideLen + 0.08, 0.12, 0.34);
              capSeg.rotateY(yaw);
              capSeg.translate(sMidX, sY + wallHeight - 0.1, sMidZ);
              compoundCapGeoms.push(capSeg);
            }
          }

          // Twin gate pillars + dual barred/metal gate leaves
          const midX = (ax + bx) * 0.5;
          const midZ = (az + bz) * 0.5;
          const midY = Math.max(0.08, elevation.sampleHeight(midX, midZ));
          for (const pSide of [-1, 1]) {
            const px = midX + ux * (pSide * (gateW * 0.5));
            const pz = midZ + uz * (pSide * (gateW * 0.5));
            const py = Math.max(0.08, elevation.sampleHeight(px, pz));
            const pillar = new THREE.BoxGeometry(0.46, wallHeight + 0.45, 0.46);
            pillar.rotateY(yaw);
            pillar.translate(px, py + (wallHeight + 0.45) * 0.5 - 0.15, pz);
            compoundCapGeoms.push(pillar);
          }

          const leafW = gateW * 0.47;
          const gateVariant = b.colorIndex % 2;
          for (const pSide of [-1, 1]) {
            const gx = midX + ux * (pSide * (gateW * 0.24));
            const gz = midZ + uz * (pSide * (gateW * 0.24));
            const leaf = new THREE.BoxGeometry(leafW, gateVariant === 0 ? wallHeight * 0.85 : wallHeight * 0.72, 0.09);
            leaf.rotateY(yaw);
            leaf.translate(gx, midY + wallHeight * 0.44, gz);
            gateGeoms.push(leaf);
          }
        } else {
          const midX = (ax + bx) * 0.5;
          const midZ = (az + bz) * 0.5;
          const midY = Math.max(0.08, elevation.sampleHeight(midX, midZ));
          const seg = new THREE.BoxGeometry(edgeLen, wallHeight, 0.24);
          seg.rotateY(yaw);
          seg.translate(midX, midY + wallHeight * 0.5 - 0.15, midZ);
          compoundWallGeoms.push(seg);

          const capSeg = new THREE.BoxGeometry(edgeLen + 0.06, 0.12, 0.34);
          capSeg.rotateY(yaw);
          capSeg.translate(midX, midY + wallHeight - 0.1, midZ);
          compoundCapGeoms.push(capSeg);
        }
      }
    }
  }

  const meshes: THREE.Mesh[] = [];
  const textures: THREE.Texture[] = [];

  const pushMerged = (geoms: THREE.BufferGeometry[], mat: THREE.Material, name: string) => {
    const merged = mergeSimpleGeometries(geoms);
    geoms.forEach((g) => g.dispose());
    if (!merged) return;
    applyGtaRevealShader(mat, revealUniforms);
    const mesh = new THREE.Mesh(merged, mat);
    mesh.name = name;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    meshes.push(mesh);
  };

  houseWallBuckets.forEach((bucket, idx) => {
    if (bucket.length === 0) return;
    const tex = createHouseWallTexture(region.wallPalette[idx], idx);
    textures.push(tex);
    const mat = new THREE.MeshStandardMaterial({
      map: tex,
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
    const tex = createShopPlasterWallTexture('#ede5d5');
    textures.push(tex);
    const mat = new THREE.MeshStandardMaterial({
      map: tex,
      roughness: 0.78,
      metalness: 0.05,
    });
    pushMerged(commercialWallGeoms, mat, 'CommercialWalls');
  }

  if (shutterGeoms.length > 0) {
    const tex = createRollingShutterTexture();
    textures.push(tex);
    const mat = new THREE.MeshStandardMaterial({
      map: tex,
      roughness: 0.42,
      metalness: 0.55,
    });
    pushMerged(shutterGeoms, mat, 'ShopRollingShutters');
  }

  if (institutionalWallGeoms.length > 0) {
    const mat = new THREE.MeshStandardMaterial({
      color: 0xf8fafc,
      roughness: 0.8,
      metalness: 0.04,
    });
    pushMerged(institutionalWallGeoms, mat, 'InstitutionalWalls');
  }

  if (doorGeoms.length > 0) {
    const mat = new THREE.MeshStandardMaterial({
      color: 0x5b3a24,
      roughness: 0.68,
      metalness: 0.08,
    });
    pushMerged(doorGeoms, mat, 'FrontDoors');
  }

  if (windowGlassGeoms.length > 0) {
    const mat = new THREE.MeshStandardMaterial({
      color: 0x2b4f6f,
      roughness: 0.25,
      metalness: 0.38,
    });
    pushMerged(windowGlassGeoms, mat, 'BuildingWindows');
  }

  if (airportGlassGeoms.length > 0) {
    const mat = new THREE.MeshStandardMaterial({
      color: 0x38bdf8,
      roughness: 0.2,
      metalness: 0.45,
    });
    pushMerged(airportGlassGeoms, mat, 'AirportGlass');
  }

  if (compoundWallGeoms.length > 0) {
    const mat = new THREE.MeshStandardMaterial({
      color: 0xd6cfc2,
      roughness: 0.9,
      metalness: 0.02,
    });
    pushMerged(compoundWallGeoms, mat, 'CompoundWalls');
  }

  if (compoundCapGeoms.length > 0) {
    const mat = new THREE.MeshStandardMaterial({
      color: 0x94a3b8,
      roughness: 0.78,
      metalness: 0.06,
    });
    pushMerged(compoundCapGeoms, mat, 'CompoundWallCaps');
  }

  if (gateGeoms.length > 0) {
    const mat = new THREE.MeshStandardMaterial({
      color: 0x1e293b,
      roughness: 0.42,
      metalness: 0.68,
    });
    pushMerged(gateGeoms, mat, 'CompoundGates');
  }

  if (yardContainerGeoms.length > 0) {
    const mat = new THREE.MeshStandardMaterial({
      color: 0x0f766e,
      roughness: 0.62,
      metalness: 0.32,
    });
    pushMerged(yardContainerGeoms, mat, 'YardContainers');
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

function createBushGeometry(): THREE.BufferGeometry {
  const b1 = new THREE.IcosahedronGeometry(0.68, 1);
  b1.scale(1.15, 0.8, 1.1);
  b1.translate(0, 0.46, 0);

  const b2 = new THREE.IcosahedronGeometry(0.52, 1);
  b2.translate(0.45, 0.36, 0.22);

  const b3 = new THREE.IcosahedronGeometry(0.48, 1);
  b3.translate(-0.42, 0.34, -0.24);

  const merged = mergeSimpleGeometries([b1, b2, b3])!;
  b1.dispose();
  b2.dispose();
  b3.dispose();
  return merged;
}

function createGrassClumpGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  for (let i = 0; i < 4; i++) {
    const angle = (i / 4) * Math.PI + (i % 2) * 0.25;
    const blade = new THREE.PlaneGeometry(0.85, 0.56, 1, 1);
    blade.translate(0, 0.28, 0);
    blade.rotateY(angle);
    blade.rotateX((i % 2 === 0 ? 1 : -1) * 0.14);
    parts.push(blade);
  }
  const merged = mergeSimpleGeometries(parts)!;
  parts.forEach((g) => g.dispose());
  return merged;
}

function pointInsideBox(x: number, z: number, box: [number, number, number, number]): boolean {
  return x >= box[0] && x <= box[2] && z >= box[1] && z <= box[3];
}

function pointInPoly2D(x: number, z: number, pts: [number, number][]): boolean {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const xi = pts[i][0];
    const zi = pts[i][1];
    const xj = pts[j][0];
    const zj = pts[j][1];
    const intersect = zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi || 1e-9) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function distToPolyline(x: number, z: number, pts: [number, number][], closed = false): number {
  let minSq = Infinity;
  const count = closed ? pts.length : pts.length - 1;
  for (let i = 0; i < count; i++) {
    const [x0, z0] = pts[i];
    const [x1, z1] = pts[(i + 1) % pts.length];
    const dx = x1 - x0;
    const dz = z1 - z0;
    const lenSq = dx * dx + dz * dz || 1;
    const t = Math.max(0, Math.min(1, ((x - x0) * dx + (z - z0) * dz) / lenSq));
    const px = x0 + t * dx;
    const pz = z0 + t * dz;
    const dSq = (x - px) * (x - px) + (z - pz) * (z - pz);
    if (dSq < minSq) minSq = dSq;
  }
  return Math.sqrt(minSq);
}

function pointNearRoad(x: number, z: number, roads: StreetRoad[], extraPad: number): boolean {
  for (const r of roads) {
    const pad = r.width * 0.5 + extraPad;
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
  revealUniforms: RevealUniforms,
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
    return [minX - 2.0, minZ - 2.0, maxX + 2.0, maxZ + 2.0];
  });

  interface WaterPolyGuard {
    box: [number, number, number, number];
    points: [number, number][];
    isWater: boolean;
  }

  const waterGuards: WaterPolyGuard[] = data.polygons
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
      const pad = p.kind === 'water' ? 4.5 : 1.0;
      return {
        box: [minX - pad, minZ - pad, maxX + pad, maxZ + pad],
        points: p.points,
        isWater: p.kind === 'water',
      };
    });

  // Strict water, waterway, low coastal elevation, building, and road blocker
  const isBlockedOrWater = (x: number, z: number, roadPad: number, checkBeach = false): boolean => {
    if (elevation.isCoastal) {
      // Sample center + 3.5m radius cross so shoreline surf & wet flats never sprout vegetation
      if (
        elevation.sampleRawElevation(x, z) <= 0.78 ||
        elevation.sampleRawElevation(x - 3.5, z) <= 0.55 ||
        elevation.sampleRawElevation(x + 3.5, z) <= 0.55 ||
        elevation.sampleRawElevation(x, z - 3.5) <= 0.55 ||
        elevation.sampleRawElevation(x, z + 3.5) <= 0.55 ||
        elevation.sampleHeight(x, z) <= 0.58
      ) {
        return true;
      }
    }

    for (const wg of waterGuards) {
      if (!wg.isWater && !checkBeach) continue;
      if (!pointInsideBox(x, z, wg.box)) continue;
      if (pointInPoly2D(x, z, wg.points)) return true;
      if (wg.isWater && distToPolyline(x, z, wg.points, true) < 4.2) return true;
    }

    for (const ww of data.waterways) {
      if (distToPolyline(x, z, ww.points, false) < ww.width * 0.65 + 4.2) return true;
    }

    if (buildingBoxes.some((box) => pointInsideBox(x, z, box))) return true;
    if (pointNearRoad(x, z, data.roads, roadPad)) return true;
    return false;
  };

  // Generate coordinate-locked scatter grid for trees, shade trees, bushes & grass clumps
  const scatterSpan = elevation.halfExtent - 35;
  const bandLat = Math.round(data.centerLat * 5) / 5;
  const degLatStep = 44 / 111319.49;
  const degLonStep = 44 / (111319.49 * Math.max(0.2, Math.cos((bandLat * Math.PI) / 180)));
  const minGeo = localMetersToLatLon(-scatterSpan, scatterSpan, data.centerLat, data.centerLon);
  const maxGeo = localMetersToLatLon(scatterSpan, -scatterSpan, data.centerLat, data.centerLon);

  const giMin = Math.floor(minGeo.lon / degLonStep);
  const giMax = Math.ceil(maxGeo.lon / degLonStep);
  const gjMin = Math.floor(minGeo.lat / degLatStep);
  const gjMax = Math.ceil(maxGeo.lat / degLatStep);

  const treeCandidates: [number, number][] = [...data.treePoints];
  const roadsideTreeSlots: [number, number][] = [];
  const bushCandidates: [number, number][] = [];
  const grassCandidates: [number, number][] = [];

  for (const r of data.roads) {
    if (r.isBridge || r.tier === 'footpath') continue;
    const treeOffset = r.width * 0.5 + 3.2;
    const vergeOffset = r.width * 0.5 + 1.85;
    for (let i = 1; i < r.points.length; i++) {
      const [x0, z0] = r.points[i - 1];
      const [x1, z1] = r.points[i];
      const dist = Math.hypot(x1 - x0, z1 - z0);
      if (dist < 14) continue;
      const nx = -(z1 - z0) / dist;
      const nz = (x1 - x0) / dist;
      const count = Math.floor(dist / 22);
      for (let k = 1; k <= count; k++) {
        const t = k / (count + 1);
        const side = k % 2 === 0 ? 1 : -1;
        const rx = x0 + (x1 - x0) * t;
        const rz = z0 + (z1 - z0) * t;
        roadsideTreeSlots.push([rx + nx * treeOffset * side, rz + nz * treeOffset * side]);
        bushCandidates.push([rx - nx * vergeOffset * side, rz - nz * vergeOffset * side]);
        grassCandidates.push([rx + nx * (vergeOffset + 0.5) * side, rz + nz * (vergeOffset + 0.5) * side]);
      }
    }
  }
  treeCandidates.push(...roadsideTreeSlots);

  for (let gj = gjMin; gj <= gjMax; gj++) {
    for (let gi = giMin; gi <= giMax; gi++) {
      const h1 = Math.sin(gi * 127.1 + gj * 311.7) * 43758.5453;
      const h2 = Math.sin(gi * 269.5 + gj * 183.3) * 28461.1234;
      const f1 = h1 - Math.floor(h1);
      const f2 = h2 - Math.floor(h2);

      const tLat = (gj + 0.12 + f1 * 0.76) * degLatStep;
      const tLon = (gi + 0.12 + f2 * 0.76) * degLonStep;
      const pt = latLonToLocalMeters(tLat, tLon, data.centerLat, data.centerLon);

      if (f1 <= 0.56) {
        treeCandidates.push(pt);
      }
      if (f2 <= 0.65) {
        bushCandidates.push([pt[0] + (f1 - 0.5) * 14, pt[1] + (f2 - 0.5) * 14]);
      }
      grassCandidates.push([pt[0] + (0.5 - f2) * 18, pt[1] + (0.5 - f1) * 18]);
      grassCandidates.push([pt[0] + (f1 - 0.4) * 22, pt[1] - (f2 - 0.4) * 22]);
    }
  }

  interface PlacedProp {
    x: number;
    y: number;
    z: number;
    yaw: number;
    scale: number;
  }

  const primaryTrees: PlacedProp[] = [];
  const shadeTrees: PlacedProp[] = [];
  const bushes: PlacedProp[] = [];
  const grassClumps: PlacedProp[] = [];

  const boundLimit = elevation.halfExtent - 30;
  const MAX_PRIMARY = 190;
  const MAX_SHADE = 125;
  const MAX_BUSHES = 230;
  const MAX_GRASS = 340;

  for (let i = 0; i < treeCandidates.length && primaryTrees.length + shadeTrees.length < MAX_PRIMARY + MAX_SHADE; i++) {
    const [x, z] = treeCandidates[i];
    if (Math.abs(x) > boundLimit || Math.abs(z) > boundLimit) continue;
    if (isBlockedOrWater(x, z, 1.75, true)) continue;
    if (
      primaryTrees.some((p) => Math.hypot(p.x - x, p.z - z) < 10.5) ||
      shadeTrees.some((p) => Math.hypot(p.x - x, p.z - z) < 10.5)
    ) {
      continue;
    }

    const y = Math.max(0.1, elevation.sampleHeight(x, z));
    const hash = Math.abs(Math.sin(x * 0.37 + z * 0.71) * 43758.5453);
    const frac = hash - Math.floor(hash);

    const isSecondaryShade =
      region.treeType !== 'broadleaf' &&
      shadeTrees.length < MAX_SHADE &&
      (frac > 0.62 || primaryTrees.length >= MAX_PRIMARY);

    if (isSecondaryShade) {
      shadeTrees.push({ x, y, z, yaw: frac * Math.PI * 2, scale: 0.78 + frac * 0.45 });
    } else if (primaryTrees.length < MAX_PRIMARY) {
      primaryTrees.push({ x, y, z, yaw: frac * Math.PI * 2, scale: 0.85 + frac * 0.34 });
    }
  }

  const bushLimit = Math.min(440, boundLimit);
  for (let i = 0; i < bushCandidates.length && bushes.length < MAX_BUSHES; i++) {
    const [x, z] = bushCandidates[i];
    if (Math.abs(x) > bushLimit || Math.abs(z) > bushLimit) continue;
    if (isBlockedOrWater(x, z, 1.35, true)) continue;
    if (bushes.some((p) => Math.hypot(p.x - x, p.z - z) < 6.5)) continue;

    const y = Math.max(0.1, elevation.sampleHeight(x, z));
    const hash = Math.abs(Math.sin(x * 0.59 + z * 0.43) * 28461.913);
    const frac = hash - Math.floor(hash);
    bushes.push({ x, y, z, yaw: frac * Math.PI * 2, scale: 0.72 + frac * 0.55 });
  }

  const grassLimit = Math.min(340, boundLimit);
  for (let i = 0; i < grassCandidates.length && grassClumps.length < MAX_GRASS; i++) {
    const [x, z] = grassCandidates[i];
    if (Math.abs(x) > grassLimit || Math.abs(z) > grassLimit) continue;
    if (isBlockedOrWater(x, z, 0.95, true)) continue;
    if (grassClumps.some((p) => Math.hypot(p.x - x, p.z - z) < 4.2)) continue;

    const y = Math.max(0.1, elevation.sampleHeight(x, z));
    const hash = Math.abs(Math.sin(x * 0.83 + z * 0.29) * 19573.471);
    const frac = hash - Math.floor(hash);
    grassClumps.push({ x, y, z, yaw: frac * Math.PI * 2, scale: 0.8 + frac * 0.65 });
  }

  const meshes: THREE.InstancedMesh[] = [];
  const disposables: (THREE.BufferGeometry | THREE.Material)[] = [];
  const dummy = new THREE.Object3D();
  const tint = new THREE.Color();

  const populateTreeLayer = (
    items: PlacedProp[],
    geom: { trunk: THREE.BufferGeometry; crown: THREE.BufferGeometry },
    trunkColor: number,
    crownColor: number,
    prefix: string,
  ) => {
    if (items.length === 0) {
      geom.trunk.dispose();
      geom.crown.dispose();
      return;
    }

    const trunkMat = new THREE.MeshStandardMaterial({
      color: trunkColor,
      roughness: 0.92,
      metalness: 0.02,
    });
    const crownMat = new THREE.MeshStandardMaterial({
      color: crownColor,
      roughness: 0.82,
      metalness: 0.02,
      side: THREE.DoubleSide,
    });
    applyGtaRevealShader(trunkMat, revealUniforms);
    applyGtaRevealShader(crownMat, revealUniforms);

    const trunkInst = new THREE.InstancedMesh(geom.trunk, trunkMat, items.length);
    const crownInst = new THREE.InstancedMesh(geom.crown, crownMat, items.length);
    trunkInst.name = `${prefix}Trunks`;
    crownInst.name = `${prefix}Crowns`;
    trunkInst.castShadow = true;
    crownInst.castShadow = true;
    crownInst.receiveShadow = true;

    for (let i = 0; i < items.length; i++) {
      const p = items[i];
      dummy.position.set(p.x, p.y - 0.1, p.z);
      dummy.rotation.set(0, p.yaw, 0);
      dummy.scale.setScalar(p.scale);
      dummy.updateMatrix();
      trunkInst.setMatrixAt(i, dummy.matrix);
      crownInst.setMatrixAt(i, dummy.matrix);

      const shade = 0.86 + ((i * 37) % 100) / 380;
      tint.setRGB(shade, Math.min(1.14, shade + 0.04), shade * 0.94);
      crownInst.setColorAt(i, tint);
    }

    trunkInst.instanceMatrix.needsUpdate = true;
    crownInst.instanceMatrix.needsUpdate = true;
    if (crownInst.instanceColor) crownInst.instanceColor.needsUpdate = true;
    trunkInst.computeBoundingSphere();
    crownInst.computeBoundingSphere();

    meshes.push(trunkInst, crownInst);
    disposables.push(geom.trunk, geom.crown, trunkMat, crownMat);
  };

  const primaryGeom =
    region.treeType === 'coconut-palm' || region.treeType === 'date-palm'
      ? createPalmGeometry()
      : region.treeType === 'conifer'
        ? createConiferGeometry()
        : createBroadleafGeometry();

  populateTreeLayer(
    primaryTrees,
    primaryGeom,
    region.treeType === 'conifer' ? 0x5c4330 : 0x7c5d43,
    region.treeType === 'conifer' ? 0x2f643e : region.treeType === 'date-palm' ? 0x4f7d3a : 0x3f8b38,
    'PrimaryTree',
  );

  if (shadeTrees.length > 0) {
    populateTreeLayer(shadeTrees, createBroadleafGeometry(), 0x6b4e38, 0x357a38, 'ShadeTree');
  }

  if (bushes.length > 0) {
    const bushGeom = createBushGeometry();
    const bushMat = new THREE.MeshStandardMaterial({
      color: 0x448f3e,
      roughness: 0.88,
      metalness: 0.01,
    });
    applyGtaRevealShader(bushMat, revealUniforms);
    const bushInst = new THREE.InstancedMesh(bushGeom, bushMat, bushes.length);
    bushInst.name = 'ProceduralBushes';
    bushInst.castShadow = false;
    bushInst.receiveShadow = true;

    for (let i = 0; i < bushes.length; i++) {
      const p = bushes[i];
      dummy.position.set(p.x, p.y - 0.06, p.z);
      dummy.rotation.set(0, p.yaw, 0);
      dummy.scale.setScalar(p.scale);
      dummy.updateMatrix();
      bushInst.setMatrixAt(i, dummy.matrix);

      const shade = 0.84 + ((i * 53) % 100) / 360;
      tint.setRGB(shade * 0.94, Math.min(1.14, shade + 0.05), shade * 0.9);
      bushInst.setColorAt(i, tint);
    }
    bushInst.instanceMatrix.needsUpdate = true;
    if (bushInst.instanceColor) bushInst.instanceColor.needsUpdate = true;
    bushInst.computeBoundingSphere();

    meshes.push(bushInst);
    disposables.push(bushGeom, bushMat);
  }

  if (grassClumps.length > 0) {
    const grassGeom = createGrassClumpGeometry();
    const grassMat = new THREE.MeshStandardMaterial({
      color: 0x5ea341,
      roughness: 0.92,
      metalness: 0.0,
      side: THREE.DoubleSide,
    });
    applyGtaRevealShader(grassMat, revealUniforms);
    const grassInst = new THREE.InstancedMesh(grassGeom, grassMat, grassClumps.length);
    grassInst.name = 'ProceduralGrassClumps';
    grassInst.castShadow = false;
    grassInst.receiveShadow = true;

    for (let i = 0; i < grassClumps.length; i++) {
      const p = grassClumps[i];
      dummy.position.set(p.x, p.y - 0.04, p.z);
      dummy.rotation.set(0, p.yaw, 0);
      dummy.scale.setScalar(p.scale);
      dummy.updateMatrix();
      grassInst.setMatrixAt(i, dummy.matrix);

      const shade = 0.82 + ((i * 71) % 100) / 340;
      tint.setRGB(shade * 0.96, Math.min(1.16, shade + 0.06), shade * 0.86);
      grassInst.setColorAt(i, tint);
    }
    grassInst.instanceMatrix.needsUpdate = true;
    if (grassInst.instanceColor) grassInst.instanceColor.needsUpdate = true;
    grassInst.computeBoundingSphere();

    meshes.push(grassInst);
    disposables.push(grassGeom, grassMat);
  }

  return { meshes, disposables };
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

function buildingBoardAccent(kind: BuildingKind): { accent: string; tag: string } {
  switch (kind) {
    case 'mosque':
      return { accent: '#10b981', tag: 'MASJID' };
    case 'temple':
      return { accent: '#f97316', tag: 'TEMPLE' };
    case 'church':
      return { accent: '#38bdf8', tag: 'CHURCH' };
    case 'school':
      return { accent: '#facc15', tag: 'SCHOOL' };
    case 'hospital':
      return { accent: '#ef4444', tag: 'MEDICAL' };
    case 'monument':
      return { accent: '#eab308', tag: 'HERITAGE' };
    case 'commercial':
      return { accent: '#60a5fa', tag: 'SHOP' };
    case 'office':
      return { accent: '#818cf8', tag: 'OFFICE' };
    case 'airport':
      return { accent: '#38bdf8', tag: 'AIRPORT' };
    case 'yard':
      return { accent: '#2dd4bf', tag: 'CITY YARD' };
    default:
      return { accent: '#94a3b8', tag: 'BUILDING' };
  }
}

function buildingBoardPriority(kind: BuildingKind): number {
  switch (kind) {
    case 'mosque':
    case 'temple':
    case 'church':
    case 'school':
    case 'hospital':
    case 'monument':
      return 3;
    case 'commercial':
      return 2;
    default:
      return 1;
  }
}

function createBuildingNameBoards(
  buildings: StreetBuilding[],
  elevation: ElevationField,
): { group: THREE.Group; disposables: (THREE.BufferGeometry | THREE.Material | THREE.Texture)[] } {
  const group = new THREE.Group();
  group.name = 'BuildingNameBoards';
  const disposables: (THREE.BufferGeometry | THREE.Material | THREE.Texture)[] = [];

  const named = buildings
    .filter((b) => b.name && b.name.trim().length > 0)
    .sort((a, b) => {
      const pDiff = buildingBoardPriority(b.kind) - buildingBoardPriority(a.kind);
      if (pDiff !== 0) return pDiff;
      const aDist = a.points[0] ? Math.hypot(a.points[0][0], a.points[0][1]) : 999;
      const bDist = b.points[0] ? Math.hypot(b.points[0][0], b.points[0][1]) : 999;
      return aDist - bDist;
    })
    .slice(0, 56);

  if (named.length === 0) return { group, disposables };

  const postMat = new THREE.MeshStandardMaterial({ color: 0x334155, metalness: 0.65, roughness: 0.35 });
  const frameMat = new THREE.MeshStandardMaterial({ color: 0x0f172a, roughness: 0.55, metalness: 0.3 });
  disposables.push(postMat, frameMat);

  for (const b of named) {
    if (!b.name || b.points.length < 3) continue;

    let minGround = Infinity;
    let cx = 0;
    let cz = 0;
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;

    for (const [x, z] of b.points) {
      const h = Math.max(0.05, elevation.sampleHeight(x, z));
      if (h < minGround) minGround = h;
      cx += x;
      cz += z;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
    cx /= b.points.length;
    cz /= b.points.length;

    const ccwPts = ensureCounterClockwise(b.points);
    const facade = ccwPts.length >= 3 ? findFrontFacadeEdge(ccwPts) : null;
    const yaw = facade ? Math.atan2(facade.tx, -facade.tz) : 0;

    const span = Math.max(4.6, Math.min(10, Math.min(maxX - minX, maxZ - minZ) * 0.85));
    const boardW = b.kind === 'commercial' ? Math.min(6.4, Math.max(3.6, facade ? facade.len * 0.72 : span)) : Math.min(8.2, Math.max(4.6, span));
    const boardH = b.kind === 'commercial' ? 1.25 : 1.65;

    // Shops mount clear storefront fascia signboards above their front sunshade; larger landmarks mount above roof
    const mountY =
      b.kind === 'commercial'
        ? minGround + Math.min(3.55, b.height) + 0.55
        : b.kind === 'mosque' || b.kind === 'temple'
          ? minGround + b.height + 0.95
          : b.roofStyle === 'flat' || b.roofStyle === 'industrial'
            ? minGround + b.height + 1.05
            : minGround + b.height + 2.35;

    const canvas = document.createElement('canvas');
    canvas.width = 512;
    canvas.height = 128;
    const ctx = canvas.getContext('2d')!;

    const { accent, tag } = buildingBoardAccent(b.kind);

    ctx.fillStyle = '#0b1325';
    ctx.fillRect(0, 0, 512, 128);

    ctx.strokeStyle = accent;
    ctx.lineWidth = 6;
    ctx.strokeRect(5, 5, 502, 118);

    // Top accent strip
    ctx.fillStyle = accent;
    ctx.fillRect(14, 14, 484, 24);

    ctx.fillStyle = '#07101f';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = '800 15px "Plus Jakarta Sans", sans-serif';
    ctx.fillText(tag, 256, 26);

    ctx.fillStyle = '#f8fafc';
    drawFittedText(ctx, b.name, 256, 78, 464, 34, 17, '700');

    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    const faceMat = new THREE.MeshStandardMaterial({
      map: tex,
      roughness: 0.42,
      metalness: 0.08,
    });
    disposables.push(tex, faceMat);

    const holder = new THREE.Group();
    if (b.kind === 'commercial' && facade) {
      holder.position.set(facade.cx + facade.nx * 0.55, mountY, facade.cz + facade.nz * 0.55);
      holder.rotation.y = facade.yaw;
    } else {
      const facadeOffset =
        b.kind === 'mosque' || b.kind === 'temple' || b.kind === 'church'
          ? Math.min(5.2, Math.max(2.5, Math.min(maxX - minX, maxZ - minZ) * 0.42))
          : 0;
      const facingYaw = facade ? facade.yaw : yaw;
      holder.position.set(cx + Math.sin(facingYaw) * facadeOffset, mountY, cz + Math.cos(facingYaw) * facadeOffset);
      holder.rotation.y = facingYaw;
    }

    const boardGeom = new THREE.BoxGeometry(boardW, boardH, 0.22);
    const boardMesh = new THREE.Mesh(boardGeom, [frameMat, frameMat, frameMat, frameMat, faceMat, faceMat]);
    boardMesh.castShadow = true;
    holder.add(boardMesh);
    disposables.push(boardGeom);

    // Dual support stanchions (skip tall legs for fascia-mounted commercial shop signs)
    if (b.kind !== 'commercial') {
      const legGeom = new THREE.CylinderGeometry(0.08, 0.09, 1.35, 6);
      disposables.push(legGeom);
      for (const side of [-1, 1]) {
        const leg = new THREE.Mesh(legGeom, postMat);
        leg.position.set(side * (boardW * 0.34), -boardH * 0.5 - 0.5, 0);
        holder.add(leg);
      }
    }

    group.add(holder);
  }

  return { group, disposables };
}

function snapPlaceToRoadShoulder(
  place: StreetPlaceSign,
  roads: StreetRoad[],
): { x: number; z: number; yaw: number } {
  let bestDist = Infinity;
  let bestPtX = place.x;
  let bestPtZ = place.z;
  let bestTx = 0;
  let bestTz = -1;
  let bestWidth = 6.5;

  for (const r of roads) {
    if (r.tier === 'footpath' || r.isBridge || r.points.length < 2) continue;
    for (let i = 1; i < r.points.length; i++) {
      const [x0, z0] = r.points[i - 1];
      const [x1, z1] = r.points[i];
      const dx = x1 - x0;
      const dz = z1 - z0;
      const lenSq = dx * dx + dz * dz;
      if (lenSq < 4) continue;
      const t = Math.max(0, Math.min(1, ((place.x - x0) * dx + (place.z - z0) * dz) / lenSq));
      const px = x0 + t * dx;
      const pz = z0 + t * dz;
      const dist = Math.hypot(place.x - px, place.z - pz);
      if (dist < bestDist) {
        bestDist = dist;
        bestPtX = px;
        bestPtZ = pz;
        const len = Math.sqrt(lenSq);
        bestTx = dx / len;
        bestTz = dz / len;
        bestWidth = r.width;
      }
    }
  }

  if (!Number.isFinite(bestDist)) {
    return { x: place.x, z: place.z, yaw: 0 };
  }

  // Offset neatly onto road shoulder perpendicular to road tangent
  const nx = -bestTz;
  const nz = bestTx;
  const shoulder = bestWidth * 0.5 + 3.1;
  const yaw = Math.atan2(bestTx, bestTz);

  return {
    x: bestPtX + nx * shoulder,
    z: bestPtZ + nz * shoulder,
    yaw,
  };
}

function renderSignFaceCanvas(topGreeting: string, topColor: string, placeName: string): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 256;
  const ctx = canvas.getContext('2d')!;

  // Authentic highway directional green plate
  const grad = ctx.createLinearGradient(0, 0, 0, 256);
  grad.addColorStop(0, '#065f46');
  grad.addColorStop(1, '#064e3b');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 512, 256);

  // Crisp reflective outer white border
  ctx.strokeStyle = '#f8fafc';
  ctx.lineWidth = 8;
  ctx.beginPath();
  ctx.roundRect(10, 10, 492, 236, 16);
  ctx.stroke();

  // Subtle horizontal divider rule
  ctx.fillStyle = 'rgba(255,255,255,0.22)';
  ctx.fillRect(42, 114, 428, 2);

  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  // Top Welcome / Farewell line
  ctx.fillStyle = topColor;
  drawFittedText(ctx, topGreeting, 256, 66, 444, 40, 22, '700');

  // Bottom Place / Grama Panchayat Name
  ctx.fillStyle = '#ffffff';
  drawFittedText(ctx, placeName, 256, 174, 448, 36, 19, '800');

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createPlaceWelcomeSignboards(
  places: StreetPlaceSign[],
  roads: StreetRoad[],
  elevation: ElevationField,
): { group: THREE.Group; disposables: (THREE.BufferGeometry | THREE.Material | THREE.Texture)[] } {
  const group = new THREE.Group();
  group.name = 'PlaceSignboards';
  const disposables: (THREE.BufferGeometry | THREE.Material | THREE.Texture)[] = [];

  if (places.length === 0) return { group, disposables };

  // Deduplicate overlapping place pins within 170m, keeping max 4 signboards per chunk
  const selected: StreetPlaceSign[] = [];
  for (const p of places) {
    if (!p.name.trim()) continue;
    if (selected.some((s) => Math.hypot(s.x - p.x, s.z - p.z) < 170 || s.name === p.name)) continue;
    selected.push(p);
    if (selected.length >= 4) break;
  }

  if (selected.length === 0) return { group, disposables };

  const poleMat = new THREE.MeshStandardMaterial({ color: 0xcbd5e1, metalness: 0.72, roughness: 0.28 });
  const trimMat = new THREE.MeshStandardMaterial({ color: 0xe2e8f0, metalness: 0.55, roughness: 0.35 });
  const poleGeom = new THREE.CylinderGeometry(0.11, 0.14, 5.2, 8);
  const footGeom = new THREE.CylinderGeometry(0.28, 0.34, 0.35, 10);
  const plateGeom = new THREE.BoxGeometry(6.0, 2.75, 0.18);
  disposables.push(poleMat, trimMat, poleGeom, footGeom, plateGeom);

  for (const p of selected) {
    const snapped = snapPlaceToRoadShoulder(p, roads);
    if (elevation.isCoastal && elevation.sampleRawElevation(snapped.x, snapped.z) <= 0.15) continue;

    const groundY = Math.max(0.08, elevation.sampleHeight(snapped.x, snapped.z));

    // Double-sided signboard:
    // +Z (index 4, incoming traffic): "സ്വാഗതം" / "<Place Name>"
    // -Z (index 5, outgoing traffic): "നന്ദി, വീണ്ടും വരിക" / "<Place Name>"
    const welcomeTex = renderSignFaceCanvas('സ്വാഗതം', '#fde68a', p.name);
    const farewellTex = renderSignFaceCanvas('നന്ദി, വീണ്ടും വരിക', '#bae6fd', p.name);

    const welcomeMat = new THREE.MeshStandardMaterial({ map: welcomeTex, roughness: 0.38, metalness: 0.1 });
    const farewellMat = new THREE.MeshStandardMaterial({ map: farewellTex, roughness: 0.38, metalness: 0.1 });
    disposables.push(welcomeTex, farewellTex, welcomeMat, farewellMat);

    const signRoot = new THREE.Group();
    signRoot.position.set(snapped.x, groundY, snapped.z);
    signRoot.rotation.y = snapped.yaw;

    for (const side of [-1, 1]) {
      const pole = new THREE.Mesh(poleGeom, poleMat);
      pole.position.set(side * 2.2, 2.55, 0);
      pole.castShadow = true;
      signRoot.add(pole);

      const foot = new THREE.Mesh(footGeom, poleMat);
      foot.position.set(side * 2.2, 0.12, 0);
      signRoot.add(foot);
    }

    const plate = new THREE.Mesh(plateGeom, [
      trimMat,
      trimMat,
      trimMat,
      trimMat,
      welcomeMat,  // +Z incoming side
      farewellMat, // -Z outgoing side
    ]);
    plate.position.set(0, 3.85, 0);
    plate.castShadow = true;
    signRoot.add(plate);

    group.add(signRoot);
  }

  return { group, disposables };
}

const DISTANCE_TOWNS: { name: string; lat: number; lon: number }[] = [
  ...LANDMARK_PRESETS.map((p) => ({ name: p.name, lat: p.lat, lon: p.lon })),
  { name: 'Chavakkad', lat: 10.591, lon: 76.021 },
  { name: 'Guruvayur', lat: 10.595, lon: 76.041 },
  { name: 'Thrissur', lat: 10.5276, lon: 76.2144 },
  { name: 'Kodungallur', lat: 10.2233, lon: 76.197 },
  { name: 'Ponnani', lat: 10.7677, lon: 75.9255 },
  { name: 'Kochi', lat: 9.9312, lon: 76.2673 },
];

function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat * 0.5) * Math.sin(dLat * 0.5) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon * 0.5) *
      Math.sin(dLon * 0.5);
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function buildAerowaysBatched(
  aeroways: StreetAeroway[],
  elevation: ElevationField,
  revealUniforms: RevealUniforms,
): { meshes: THREE.Mesh[]; disposables: (THREE.BufferGeometry | THREE.Material)[] } {
  const meshes: THREE.Mesh[] = [];
  const disposables: (THREE.BufferGeometry | THREE.Material)[] = [];
  if (aeroways.length === 0) return { meshes, disposables };

  const runwayGeoms: THREE.BufferGeometry[] = [];
  const apronGeoms: THREE.BufferGeometry[] = [];
  const markingGeoms: THREE.BufferGeometry[] = [];

  for (const a of aeroways) {
    if (a.isClosed && a.points.length >= 3) {
      const shapePts = ensureCounterClockwise(a.points).map(([x, z]) => new THREE.Vector2(x, -z));
      if (shapePts.length >= 3) {
        const g = new THREE.ShapeGeometry(new THREE.Shape(shapePts));
        g.rotateX(-Math.PI / 2);
        const pos = g.getAttribute('position') as THREE.BufferAttribute;
        for (let i = 0; i < pos.count; i++) {
          pos.setY(i, Math.max(0.05, elevation.sampleHeight(pos.getX(i), pos.getZ(i))) + 0.12);
        }
        pos.needsUpdate = true;
        g.computeVertexNormals();
        apronGeoms.push(g);
      }
      continue;
    }

    const ribbon = buildRibbonGeometry(a.points, a.width, elevation, 0.16, false);
    if (!ribbon) continue;
    if (a.kind === 'runway') {
      runwayGeoms.push(ribbon);
      markingGeoms.push(...buildHighwayCenterDashes(a.points, elevation, false));
      // Runway threshold piano keys
      if (a.points.length >= 2) {
        for (const [endPt, nextPt] of [
          [a.points[0], a.points[1]],
          [a.points[a.points.length - 1], a.points[a.points.length - 2]],
        ]) {
          const dx = nextPt[0] - endPt[0];
          const dz = nextPt[1] - endPt[1];
          const len = Math.hypot(dx, dz) || 1;
          const yaw = Math.atan2(dx / len, dz / len);
          const y = Math.max(0.1, elevation.sampleHeight(endPt[0], endPt[1])) + 0.19;
          for (let s = -3; s <= 3; s++) {
            const stripe = new THREE.BoxGeometry(0.95, 0.04, 6.2);
            stripe.translate(s * 2.1, 0, 5.2);
            stripe.rotateY(yaw);
            stripe.translate(endPt[0], y, endPt[1]);
            markingGeoms.push(stripe);
          }
        }
      }
    } else {
      apronGeoms.push(ribbon);
    }
  }

  const pushAeroway = (geoms: THREE.BufferGeometry[], color: number, name: string) => {
    const merged = mergeSimpleGeometries(geoms);
    geoms.forEach((g) => g.dispose());
    if (!merged) return;
    const mat = new THREE.MeshStandardMaterial({
      color,
      roughness: 0.85,
      metalness: 0.05,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });
    applyGtaRevealShader(mat, revealUniforms);
    const mesh = new THREE.Mesh(merged, mat);
    mesh.name = name;
    mesh.receiveShadow = true;
    meshes.push(mesh);
    disposables.push(merged, mat);
  };

  pushAeroway(runwayGeoms, 0x1e242d, 'AerowayRunways');
  pushAeroway(apronGeoms, 0x475569, 'AerowayAprons');
  pushAeroway(markingGeoms, 0xf8fafc, 'AerowayMarkings');

  return { meshes, disposables };
}

function buildRoadDetailsAndSignals(
  roads: StreetRoad[],
  elevation: ElevationField,
  revealUniforms: RevealUniforms,
): {
  meshes: THREE.Mesh[];
  disposables: (THREE.BufferGeometry | THREE.Material)[];
} {
  const sidewalkGeoms: THREE.BufferGeometry[] = [];
  const edgeLineGeoms: THREE.BufferGeometry[] = [];
  const zebraGeoms: THREE.BufferGeometry[] = [];
  const poleGeoms: THREE.BufferGeometry[] = [];
  const greenLampGeoms: THREE.BufferGeometry[] = [];
  const redLampGeoms: THREE.BufferGeometry[] = [];

  for (const r of roads) {
    if (r.isBridge || r.points.length < 2) continue;
    if (r.tier === 'highway' || r.tier === 'secondary') {
      const pts = resamplePolyline(r.points, 12);
      const curbOff = r.width * 0.5 + 0.82;
      const lineOff = r.width * 0.44;
      for (const side of [-1, 1]) {
        const curbPts: [number, number][] = [];
        const linePts: [number, number][] = [];
        for (let i = 0; i < pts.length; i++) {
          const prev = pts[Math.max(0, i - 1)];
          const next = pts[Math.min(pts.length - 1, i + 1)];
          const dx = next[0] - prev[0];
          const dz = next[1] - prev[1];
          const len = Math.hypot(dx, dz) || 1;
          const nx = -dz / len;
          const nz = dx / len;
          curbPts.push([pts[i][0] + nx * curbOff * side, pts[i][1] + nz * curbOff * side]);
          if (r.tier === 'highway') {
            linePts.push([pts[i][0] + nx * lineOff * side, pts[i][1] + nz * lineOff * side]);
          }
        }
        const curbRib = buildRibbonGeometry(curbPts, 1.35, elevation, 0.21, false);
        if (curbRib) sidewalkGeoms.push(curbRib);
        if (r.tier === 'highway' && linePts.length >= 2) {
          const lineRib = buildRibbonGeometry(linePts, 0.16, elevation, 0.175, false);
          if (lineRib) edgeLineGeoms.push(lineRib);
        }
      }
    }
  }

  // Detect road intersections -> zebra crosswalks & corner traffic lights on major junctions
  const junctions: { x: number; z: number; yawA: number; yawB: number; major: boolean; widthA: number; widthB: number }[] = [];
  const candidates = roads.filter((r) => !r.isBridge && r.tier !== 'footpath' && r.points.length >= 2);
  for (let a = 0; a < candidates.length && junctions.length < 18; a++) {
    const rA = candidates[a];
    for (let b = a + 1; b < candidates.length && junctions.length < 18; b++) {
      const rB = candidates[b];
      if (rA.tier === 'local' && rB.tier === 'local') continue;
      for (let ia = 1; ia < rA.points.length; ia++) {
        const [ax0, az0] = rA.points[ia - 1];
        const [ax1, az1] = rA.points[ia];
        const adx = ax1 - ax0;
        const adz = az1 - az0;
        const aLen = Math.hypot(adx, adz) || 1;
        if (aLen < 4) continue;
        const mx = (ax0 + ax1) * 0.5;
        const mz = (az0 + az1) * 0.5;

        for (let ib = 1; ib < rB.points.length; ib++) {
          const [bx0, bz0] = rB.points[ib - 1];
          const [bx1, bz1] = rB.points[ib];
          const bdx = bx1 - bx0;
          const bdz = bz1 - bz0;
          const bLenSq = bdx * bdx + bdz * bdz;
          if (bLenSq < 16) continue;

          const dot = Math.abs((adx * bdx + adz * bdz) / (aLen * Math.sqrt(bLenSq)));
          if (dot > 0.85) continue;

          const t = Math.max(0, Math.min(1, ((mx - bx0) * bdx + (mz - bz0) * bdz) / bLenSq));
          const px = bx0 + t * bdx;
          const pz = bz0 + t * bdz;
          const dist = Math.hypot(mx - px, mz - pz);
          if (dist < 5.2 && !junctions.some((j) => Math.hypot(j.x - px, j.z - pz) < 34)) {
            junctions.push({
              x: px,
              z: pz,
              yawA: Math.atan2(adx, adz),
              yawB: Math.atan2(bdx, bdz),
              major: rA.tier === 'highway' || rB.tier === 'highway' || (rA.tier === 'secondary' && rB.tier === 'secondary'),
              widthA: rA.width,
              widthB: rB.width,
            });
            break;
          }
        }
      }
    }
  }

  for (const j of junctions) {
    const jy = Math.max(0.08, elevation.sampleHeight(j.x, j.z)) + 0.19;
    // Zebra crosswalk stripes on two approaches
    for (const approach of [
      { yaw: j.yawA, roadW: j.widthA, offset: j.widthB * 0.65 + 2.2 },
      { yaw: j.yawB, roadW: j.widthB, offset: j.widthA * 0.65 + 2.2 },
    ]) {
      const fx = Math.sin(approach.yaw);
      const fz = Math.cos(approach.yaw);
      const stripes = Math.max(3, Math.floor(approach.roadW / 1.1));
      const startS = -(stripes - 1) * 0.45;
      for (let s = 0; s < stripes; s++) {
        const stripe = new THREE.BoxGeometry(0.45, 0.04, 2.6);
        stripe.translate(startS + s * 0.9, 0, 0);
        stripe.rotateY(approach.yaw);
        stripe.translate(j.x + fx * approach.offset, jy, j.z + fz * approach.offset);
        zebraGeoms.push(stripe);
      }
    }

    // 3D traffic light posts on diagonal corners of major junctions
    if (j.major) {
      for (const corner of [1, -1]) {
        const px = j.x + Math.cos(j.yawA) * (j.widthA * 0.65 + 2.2) * corner;
        const pz = j.z - Math.sin(j.yawA) * (j.widthA * 0.65 + 2.2) * corner;
        const py = Math.max(0.08, elevation.sampleHeight(px, pz));

        const post = new THREE.CylinderGeometry(0.11, 0.15, 4.6, 8);
        post.translate(px, py + 2.3, pz);
        poleGeoms.push(post);

        const arm = new THREE.BoxGeometry(2.1, 0.14, 0.14);
        arm.translate(-0.95, 0, 0);
        arm.rotateY(j.yawA + (corner > 0 ? 0 : Math.PI));
        arm.translate(px, py + 4.45, pz);
        poleGeoms.push(arm);

        const head = new THREE.BoxGeometry(0.42, 1.05, 0.36);
        head.rotateY(j.yawA);
        head.translate(px, py + 4.2, pz);
        poleGeoms.push(head);

        const greenLens = new THREE.SphereGeometry(0.12, 8, 8);
        greenLens.translate(px, py + 3.9, pz);
        const redLens = new THREE.SphereGeometry(0.12, 8, 8);
        redLens.translate(px, py + 4.45, pz);
        if (corner > 0) greenLampGeoms.push(greenLens);
        else redLampGeoms.push(redLens);
      }
    }
  }

  const meshes: THREE.Mesh[] = [];
  const disposables: (THREE.BufferGeometry | THREE.Material)[] = [];

  const pushDetail = (
    geoms: THREE.BufferGeometry[],
    color: number,
    name: string,
    emissive?: number,
  ) => {
    const merged = mergeSimpleGeometries(geoms);
    geoms.forEach((g) => g.dispose());
    if (!merged) return;
    const mat = new THREE.MeshStandardMaterial({
      color,
      roughness: emissive ? 0.25 : 0.78,
      metalness: emissive ? 0.1 : 0.12,
      emissive: emissive ?? 0x000000,
      emissiveIntensity: emissive ? 1.1 : 0,
      polygonOffset: !emissive,
      polygonOffsetFactor: -3,
      polygonOffsetUnits: -3,
    });
    applyGtaRevealShader(mat, revealUniforms);
    const mesh = new THREE.Mesh(merged, mat);
    mesh.name = name;
    mesh.receiveShadow = !emissive;
    mesh.castShadow = Boolean(emissive);
    meshes.push(mesh);
    disposables.push(merged, mat);
  };

  pushDetail(sidewalkGeoms, 0xb8b2a6, 'RoadSidewalks');
  pushDetail(edgeLineGeoms, 0xe2e8f0, 'HighwayEdgeMarkings');
  pushDetail(zebraGeoms, 0xf8fafc, 'ZebraCrossings');
  pushDetail(poleGeoms, 0x334155, 'TrafficLightPosts');
  pushDetail(greenLampGeoms, 0x22c55e, 'TrafficLightsGreen', 0x16a34a);
  pushDetail(redLampGeoms, 0xef4444, 'TrafficLightsRed', 0xdc2626);

  return { meshes, disposables };
}

function createDistanceSignboards(
  data: StreetWorldData,
  roads: StreetRoad[],
  elevation: ElevationField,
): { group: THREE.Group; disposables: (THREE.BufferGeometry | THREE.Material | THREE.Texture)[] } {
  const group = new THREE.Group();
  group.name = 'DistanceSignboards';
  const disposables: (THREE.BufferGeometry | THREE.Material | THREE.Texture)[] = [];

  const majorRoads = roads.filter((r) => !r.isBridge && (r.tier === 'highway' || r.tier === 'secondary') && r.points.length >= 2);
  if (majorRoads.length === 0) return { group, disposables };

  // Build sorted list of distinct destination targets with km distance from chunk center
  const destCandidates: { name: string; km: number }[] = [];
  const seen = new Set<string>();

  for (const p of data.places) {
    const clean = p.name.trim();
    if (!clean || seen.has(clean.toLowerCase())) continue;
    seen.add(clean.toLowerCase());
    const distKm = Math.hypot(p.x, p.z) / 1000;
    if (distKm >= 0.25) destCandidates.push({ name: clean, km: distKm });
  }

  for (const t of DISTANCE_TOWNS) {
    if (seen.has(t.name.toLowerCase())) continue;
    const km = haversineKm(data.centerLat, data.centerLon, t.lat, t.lon);
    if (km >= 0.4 && km <= 165) {
      seen.add(t.name.toLowerCase());
      destCandidates.push({ name: t.name, km });
    }
  }

  destCandidates.sort((a, b) => a.km - b.km);
  const rows = destCandidates.slice(0, 3);
  if (rows.length === 0) return { group, disposables };

  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 256;
  const ctx = canvas.getContext('2d')!;

  ctx.fillStyle = '#1e40af';
  ctx.fillRect(0, 0, 512, 256);
  ctx.strokeStyle = '#f8fafc';
  ctx.lineWidth = 8;
  ctx.beginPath();
  ctx.roundRect(10, 10, 492, 236, 14);
  ctx.stroke();

  ctx.fillStyle = '#93c5fd';
  ctx.font = '700 20px "Plus Jakarta Sans", sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText('NEXT DESTINATIONS', 28, 44);

  rows.forEach((row, idx) => {
    const y = 96 + idx * 54;
    ctx.fillStyle = 'rgba(255,255,255,0.14)';
    ctx.fillRect(26, y - 30, 460, 42);
    ctx.fillStyle = '#ffffff';
    drawFittedText(ctx, row.name, 38, y - 4, 310, 26, 16, '700');
    const distStr = row.km < 1 ? `${Math.round(row.km * 1000)} m` : `${row.km.toFixed(row.km < 10 ? 1 : 0)} km`;
    ctx.textAlign = 'right';
    ctx.fillStyle = '#fde68a';
    ctx.font = '800 26px "Plus Jakarta Sans", sans-serif';
    ctx.fillText(distStr, 472, y - 4);
    ctx.textAlign = 'left';
  });

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  const faceMat = new THREE.MeshStandardMaterial({ map: tex, roughness: 0.38, metalness: 0.1 });
  const postMat = new THREE.MeshStandardMaterial({ color: 0xcbd5e1, metalness: 0.72, roughness: 0.3 });
  const frameMat = new THREE.MeshStandardMaterial({ color: 0x0f172a, roughness: 0.5, metalness: 0.25 });
  const postGeom = new THREE.CylinderGeometry(0.1, 0.12, 4.4, 8);
  const plateGeom = new THREE.BoxGeometry(5.0, 2.5, 0.16);
  disposables.push(tex, faceMat, postMat, frameMat, postGeom, plateGeom);

  const anchorRoad = majorRoads[0];
  const midIdx = Math.floor(anchorRoad.points.length * 0.5);
  const p0 = anchorRoad.points[Math.max(0, midIdx - 1)];
  const p1 = anchorRoad.points[Math.min(anchorRoad.points.length - 1, midIdx)];
  const dx = p1[0] - p0[0];
  const dz = p1[1] - p0[1];
  const len = Math.hypot(dx, dz) || 1;
  const nx = -dz / len;
  const nz = dx / len;
  const sx = (p0[0] + p1[0]) * 0.5 + nx * (anchorRoad.width * 0.5 + 3.2);
  const sz = (p0[1] + p1[1]) * 0.5 + nz * (anchorRoad.width * 0.5 + 3.2);
  const sy = Math.max(0.08, elevation.sampleHeight(sx, sz));

  const boardRoot = new THREE.Group();
  boardRoot.position.set(sx, sy, sz);
  boardRoot.rotation.y = Math.atan2(dx / len, dz / len);
  for (const side of [-1, 1]) {
    const post = new THREE.Mesh(postGeom, postMat);
    post.position.set(side * 1.85, 2.2, 0);
    post.castShadow = true;
    boardRoot.add(post);
  }
  const plate = new THREE.Mesh(plateGeom, [frameMat, frameMat, frameMat, frameMat, faceMat, faceMat]);
  plate.position.set(0, 3.35, 0);
  plate.castShadow = true;
  boardRoot.add(plate);
  group.add(boardRoot);

  return { group, disposables };
}

export function buildStreetWorld(
  data: StreetWorldData,
  elevation: ElevationField,
  region: RegionProfile,
  options: StreetBuildOptions,
): StreetWorldHandle {
  const group = new THREE.Group();
  group.name = 'StreetLevelWorld';

  const revealUniforms: RevealUniforms = {
    uChunkReveal: { value: 1 },
    uSwapMode: { value: 0 },
  };

  const disposables: (THREE.BufferGeometry | THREE.Material | THREE.Texture | { dispose: () => void })[] = [];

  // 1. Displaced Terrain Mesh with live 2D OSM Map Tile Underlay + Green Loading Backdrop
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

  const underlay = createStreetTileUnderlay(
    data.centerLat,
    data.centerLon,
    elevation.halfExtent,
    options.layer,
    region,
    options.tileLookup,
    options.forceOffline,
    options.onTextureUpdate,
  );
  underlay.overlayVectors(data.polygons, data.waterways, elevation);

  const terrainMat = new THREE.MeshStandardMaterial({
    map: underlay.texture,
    roughness: 0.94,
    metalness: 0.02,
  });

  const terrainMesh = new THREE.Mesh(terrainGeom, terrainMat);
  terrainMesh.name = 'StreetTerrainMesh';
  terrainMesh.receiveShadow = true;
  group.add(terrainMesh);
  disposables.push(terrainGeom, terrainMat, underlay);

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

  // 3. 3D Roads, Sidewalks, Lane Markings, Crossings, Traffic Lights & Bridges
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
      laneDashGeoms.push(...buildHighwayCenterDashes(road.points, elevation, road.isBridge));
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
    applyGtaRevealShader(mat, revealUniforms);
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

  const roadDetails = buildRoadDetailsAndSignals(data.roads, elevation, revealUniforms);
  for (const m of roadDetails.meshes) group.add(m);
  disposables.push(...roadDetails.disposables);

  // 4. Airports / Runways / Aprons
  const aerowayLayer = buildAerowaysBatched(data.aeroways, elevation, revealUniforms);
  for (const m of aerowayLayer.meshes) group.add(m);
  disposables.push(...aerowayLayer.disposables);

  // 5. Tagged 3D Buildings with Doors, Windows, Compound Walls & Gates (Shop & Roadside Office Wall Exclusions)
  const builtBuildings = buildBuildingsBatched(data.buildings, data.roads, elevation, region, revealUniforms);
  for (const m of builtBuildings.meshes) {
    group.add(m);
    disposables.push(m.geometry, m.material as THREE.Material);
  }
  disposables.push(...builtBuildings.textures);

  // 6. Mounted 3D Building Name Boards
  const buildingBoards = createBuildingNameBoards(data.buildings, elevation);
  group.add(buildingBoards.group);
  disposables.push(...buildingBoards.disposables);

  // 7. Double-Sided Place / Panchayat Welcome & Farewell Signboards + Distance Signboards
  const placeSigns = createPlaceWelcomeSignboards(data.places, data.roads, elevation);
  group.add(placeSigns.group);
  disposables.push(...placeSigns.disposables);

  const distSigns = createDistanceSignboards(data, data.roads, elevation);
  group.add(distSigns.group);
  disposables.push(...distSigns.disposables);

  // 8. Procedural Trees, Bushes & Grass Clumps (InstancedMesh, zero living creatures)
  const trees = createTreesInstanced(data, elevation, region, revealUniforms);
  for (const inst of trees.meshes) {
    group.add(inst);
  }
  disposables.push(...trees.disposables);

  // 9. Geographically Anchored Landmark Beacons (e.g. Kadappuram · കടപ്പുറം strictly at 10.5424302, 76.0277580)
  for (const b of options.beacons || []) {
    const groundY = Math.max(0.1, elevation.sampleHeight(b.x, b.z));
    const beacon = createStreetBeacon(b.title, b.subtitle, b.x, groundY, b.z);
    group.add(beacon.group);
    disposables.push(...beacon.disposables);
  }

  return {
    group,
    setRevealProgress: (progress: number, isSwap: boolean) => {
      revealUniforms.uChunkReveal.value = Math.max(0, Math.min(1, progress));
      revealUniforms.uSwapMode.value = isSwap ? 1 : 0;
    },
    dispose: () => {
      for (const d of disposables) {
        d.dispose();
      }
    },
  };
}
