import * as THREE from 'three';

// 1000 units = Earth radius (6,371 km) -> 1 meter ≈ 0.000157 units, giving ample float precision at street level
export const GLOBE_RADIUS = 1000.0;
export const EARTH_RADIUS_KM = 6371;
export const MAX_MERCATOR_LAT_DEG = 85.05112877980659;
export const MAX_MERCATOR_LAT_RAD = THREE.MathUtils.degToRad(MAX_MERCATOR_LAT_DEG);

export interface LatLon {
  lat: number;
  lon: number;
}

export interface TileCoord {
  z: number;
  x: number;
  y: number;
}

export function tileKey(z: number, x: number, y: number): string {
  return `${z}/${x}/${y}`;
}

export function mercatorYToLatRad(yNorm: number): number {
  const n = Math.PI * (1 - 2 * yNorm);
  return Math.atan(Math.sinh(n));
}

export function latDegToMercatorY(latDeg: number): number {
  const clamped = THREE.MathUtils.clamp(latDeg, -MAX_MERCATOR_LAT_DEG, MAX_MERCATOR_LAT_DEG);
  const latRad = THREE.MathUtils.degToRad(clamped);
  return (1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2;
}

export function latLonToTile(latDeg: number, lonDeg: number, zoom: number): TileCoord {
  const n = Math.pow(2, zoom);
  const x = THREE.MathUtils.clamp(Math.floor(((lonDeg + 180) / 360) * n), 0, n - 1);
  const y = THREE.MathUtils.clamp(Math.floor(latDegToMercatorY(latDeg) * n), 0, n - 1);
  return { z: zoom, x, y };
}

export function tileCenterLatLon(z: number, x: number, y: number): LatLon {
  const n = Math.pow(2, z);
  const xNorm = (x + 0.5) / n;
  const yNorm = (y + 0.5) / n;
  const lon = xNorm * 360 - 180;
  const lat = THREE.MathUtils.radToDeg(mercatorYToLatRad(yNorm));
  return { lat, lon };
}

export function latLonToVector3(
  latDeg: number,
  lonDeg: number,
  radius: number = GLOBE_RADIUS,
  out: THREE.Vector3 = new THREE.Vector3(),
): THREE.Vector3 {
  const latRad = THREE.MathUtils.degToRad(latDeg);
  const lonRad = THREE.MathUtils.degToRad(lonDeg);
  const cosLat = Math.cos(latRad);
  out.set(
    radius * cosLat * Math.sin(lonRad),
    radius * Math.sin(latRad),
    radius * cosLat * Math.cos(lonRad),
  );
  return out;
}

export function vector3ToLatLon(vec: THREE.Vector3): LatLon {
  const r = vec.length();
  if (r === 0) return { lat: 0, lon: 0 };
  const latRad = Math.asin(THREE.MathUtils.clamp(vec.y / r, -1, 1));
  const lonRad = Math.atan2(vec.x, vec.z);
  return {
    lat: THREE.MathUtils.radToDeg(latRad),
    lon: THREE.MathUtils.radToDeg(lonRad),
  };
}

export function segmentsForZoom(z: number): number {
  if (z <= 1) return 24;
  if (z === 2) return 16;
  if (z === 3) return 10;
  if (z === 4) return 6;
  if (z === 5) return 4;
  if (z <= 7) return 3;
  if (z <= 9) return 2;
  return 1;
}

export interface SphericalTilePatch {
  geometry: THREE.BufferGeometry;
  center: THREE.Vector3;
}

/**
 * Builds a Relative-To-Center (RTC) spherical BufferGeometry patch whose vertices
 * follow the exact inverse Web Mercator projection of Slippy Tile (z, x, y).
 * Storing positions relative to `center` preserves sub-millimeter Float32 precision
 * down to Zoom 19 ground level.
 */
export function buildSphericalTileGeometry(
  z: number,
  x: number,
  y: number,
  radius: number,
): SphericalTilePatch {
  const n = Math.pow(2, z);
  const segs = segmentsForZoom(z);
  const cols = segs + 1;
  const vertCount = cols * cols;

  const positions = new Float32Array(vertCount * 3);
  const normals = new Float32Array(vertCount * 3);
  const uvs = new Float32Array(vertCount * 2);
  const indices = new Uint16Array(segs * segs * 6);

  const lonLeft = (x / n) * Math.PI * 2 - Math.PI;
  const lonRight = ((x + 1) / n) * Math.PI * 2 - Math.PI;

  const yTop = y / n;
  const yBottom = (y + 1) / n;

  // Compute exact 64-bit tile center in world coordinates for RTC offset
  const centerLonRad = ((x + 0.5) / n) * Math.PI * 2 - Math.PI;
  const centerLatRad = mercatorYToLatRad((y + 0.5) / n);
  const cosCenterLat = Math.cos(centerLatRad);
  const cx = radius * cosCenterLat * Math.sin(centerLonRad);
  const cy = radius * Math.sin(centerLatRad);
  const cz = radius * cosCenterLat * Math.cos(centerLonRad);

  const cosLats = new Float64Array(cols);
  const sinLats = new Float64Array(cols);
  for (let iy = 0; iy < cols; iy++) {
    const ty = iy / segs;
    const yNorm = iy === segs ? yBottom : yTop + (yBottom - yTop) * ty;
    const latRad = mercatorYToLatRad(yNorm);
    cosLats[iy] = Math.cos(latRad);
    sinLats[iy] = Math.sin(latRad);
  }

  const sinLons = new Float64Array(cols);
  const cosLons = new Float64Array(cols);
  for (let ix = 0; ix < cols; ix++) {
    const tx = ix / segs;
    const lonRad = ix === segs ? lonRight : lonLeft + (lonRight - lonLeft) * tx;
    sinLons[ix] = Math.sin(lonRad);
    cosLons[ix] = Math.cos(lonRad);
  }

  let vIdx = 0;
  let uvIdx = 0;
  for (let iy = 0; iy < cols; iy++) {
    const vCoord = 1 - iy / segs;
    const cosLat = cosLats[iy];
    const sinLat = sinLats[iy];

    for (let ix = 0; ix < cols; ix++) {
      const uCoord = ix / segs;
      const nx = cosLat * sinLons[ix];
      const ny = sinLat;
      const nz = cosLat * cosLons[ix];

      normals[vIdx] = nx;
      normals[vIdx + 1] = ny;
      normals[vIdx + 2] = nz;

      positions[vIdx] = nx * radius - cx;
      positions[vIdx + 1] = ny * radius - cy;
      positions[vIdx + 2] = nz * radius - cz;

      uvs[uvIdx] = uCoord;
      uvs[uvIdx + 1] = vCoord;

      vIdx += 3;
      uvIdx += 2;
    }
  }

  let iIdx = 0;
  for (let iy = 0; iy < segs; iy++) {
    for (let ix = 0; ix < segs; ix++) {
      const a = iy * cols + ix;
      const b = a + 1;
      const c = a + cols;
      const d = c + 1;

      indices[iIdx++] = a;
      indices[iIdx++] = c;
      indices[iIdx++] = d;

      indices[iIdx++] = a;
      indices[iIdx++] = d;
      indices[iIdx++] = b;
    }
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geometry.setIndex(new THREE.BufferAttribute(indices, 1));
  geometry.computeBoundingSphere();

  return {
    geometry,
    center: new THREE.Vector3(cx, cy, cz),
  };
}

export function formatCoord(value: number, posLabel: string, negLabel: string): string {
  const abs = Math.abs(value);
  const hemi = value >= 0 ? posLabel : negLabel;
  return `${abs.toFixed(5)}° ${hemi}`;
}
