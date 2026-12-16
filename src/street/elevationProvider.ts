import { latDegToMercatorY } from '../globe/projection';

const METERS_PER_DEG_LAT = 111319.49;
const TERRARIUM_ZOOM = 14;
const TILE_SIZE = 256;

export interface ElevationField {
  halfExtent: number;
  gridSize: number;
  heights: Float32Array;
  minRawElev: number;
  maxRawElev: number;
  meanRawElev: number;
  isCoastal: boolean;
  source: 'terrarium' | 'procedural';
  sampleHeight: (xEast: number, zSouth: number) => number;
  sampleRawElevation: (xEast: number, zSouth: number) => number;
}

export function latLonToLocalMeters(
  lat: number,
  lon: number,
  anchorLat: number,
  anchorLon: number,
): [number, number] {
  const cosLat = Math.cos((anchorLat * Math.PI) / 180);
  const xEast = (lon - anchorLon) * METERS_PER_DEG_LAT * cosLat;
  const zSouth = -(lat - anchorLat) * METERS_PER_DEG_LAT;
  return [xEast, zSouth];
}

export function localMetersToLatLon(
  xEast: number,
  zSouth: number,
  anchorLat: number,
  anchorLon: number,
): { lat: number; lon: number } {
  const cosLat = Math.max(0.05, Math.cos((anchorLat * Math.PI) / 180));
  const lat = anchorLat - zSouth / METERS_PER_DEG_LAT;
  const lon = anchorLon + xEast / (METERS_PER_DEG_LAT * cosLat);
  return { lat, lon };
}

// Cache decoded Terrarium tile pixel arrays in memory
const tilePixelCache = new Map<string, Uint8ClampedArray | null>();

async function loadTerrariumTilePixels(z: number, x: number, y: number): Promise<Uint8ClampedArray | null> {
  const key = `${z}/${x}/${y}`;
  if (tilePixelCache.has(key)) {
    return tilePixelCache.get(key) ?? null;
  }

  const url = `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`;

  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.decoding = 'async';

    let settled = false;
    const timer = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(null);
    }, 2400);

    img.onload = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        const canvas = document.createElement('canvas');
        canvas.width = TILE_SIZE;
        canvas.height = TILE_SIZE;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          tilePixelCache.set(key, null);
          resolve(null);
          return;
        }
        ctx.drawImage(img, 0, 0, TILE_SIZE, TILE_SIZE);
        const data = ctx.getImageData(0, 0, TILE_SIZE, TILE_SIZE).data;
        tilePixelCache.set(key, data);
        resolve(data);
      } catch {
        tilePixelCache.set(key, null);
        resolve(null);
      }
    };

    img.onerror = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      tilePixelCache.set(key, null);
      resolve(null);
    };

    img.src = url;
  });
}

function decodeTerrariumPixel(data: Uint8ClampedArray, px: number, py: number): number {
  const cx = Math.max(0, Math.min(TILE_SIZE - 1, px));
  const cy = Math.max(0, Math.min(TILE_SIZE - 1, py));
  const idx = (cy * TILE_SIZE + cx) * 4;
  const r = data[idx];
  const g = data[idx + 1];
  const b = data[idx + 2];
  return r * 256 + g + b / 256 - 32768;
}

function proceduralRawElevation(lat: number, lon: number): number {
  // Continuous Kerala coast around Kadappuram (10.5424302, 76.0277580):
  // Arabian Sea sits just west of ~76.0262E, rising gently eastward inland.
  const isKeralaCoast = lat >= 10.35 && lat <= 10.75 && lon >= 75.92 && lon <= 76.15;
  if (isKeralaCoast) {
    const shoreLon = 76.02615 + Math.sin(lat * 440.0) * 0.00028 + Math.cos(lat * 190.0) * 0.00014;
    const degEast = lon - shoreLon;
    if (degEast < 0) {
      return -0.7;
    }
    const metersInland = degEast * METERS_PER_DEG_LAT * Math.cos((lat * Math.PI) / 180);
    const dune =
      Math.sin(lon * 1450.0 + lat * 1120.0) * 0.55 +
      Math.cos(lon * 2900.0 - lat * 2300.0) * 0.25;
    return Math.min(9.5, 0.35 + metersInland * 0.011 + dune);
  }

  // Continuous global multi-octave terrain keyed purely on Earth lat/lon coordinates
  const mLat = lat * METERS_PER_DEG_LAT;
  const mLon = lon * METERS_PER_DEG_LAT * Math.max(0.2, Math.cos((lat * Math.PI) / 180));
  const wave1 = Math.sin(mLon * 0.0042 + mLat * 0.0018) * Math.cos(mLat * 0.0048 - mLon * 0.0015);
  const wave2 = Math.sin((mLon + mLat) * 0.011) * 0.75;
  const wave3 = Math.cos(mLon * 0.023 - mLat * 0.019) * 0.32;
  return 6.5 + wave1 * 5.2 + wave2 + wave3;
}

export async function sampleLocalElevationGrid(
  centerLat: number,
  centerLon: number,
  halfExtentMeters = 680,
  gridSegments = 76,
  forceOffline = false,
): Promise<ElevationField> {
  const gridSize = gridSegments + 1;
  const rawGrid = new Float32Array(gridSize * gridSize);

  let usedTerrarium = false;
  const tiles = new Map<string, Uint8ClampedArray>();

  if (!forceOffline && navigator.onLine) {
    const n = Math.pow(2, TERRARIUM_ZOOM);
    const minGeo = localMetersToLatLon(-halfExtentMeters, halfExtentMeters, centerLat, centerLon);
    const maxGeo = localMetersToLatLon(halfExtentMeters, -halfExtentMeters, centerLat, centerLon);

    const txMin = Math.floor(((minGeo.lon + 180) / 360) * n);
    const txMax = Math.floor(((maxGeo.lon + 180) / 360) * n);
    const tyMin = Math.floor(latDegToMercatorY(maxGeo.lat) * n);
    const tyMax = Math.floor(latDegToMercatorY(minGeo.lat) * n);

    const jobs: Promise<void>[] = [];
    for (let tx = txMin; tx <= txMax; tx++) {
      for (let ty = tyMin; ty <= tyMax; ty++) {
        const wrappedX = ((tx % n) + n) % n;
        const clampedY = Math.max(0, Math.min(n - 1, ty));
        const key = `${TERRARIUM_ZOOM}/${wrappedX}/${clampedY}`;
        jobs.push(
          loadTerrariumTilePixels(TERRARIUM_ZOOM, wrappedX, clampedY).then((pixels) => {
            if (pixels) tiles.set(key, pixels);
          }),
        );
      }
    }
    await Promise.all(jobs);
    usedTerrarium = tiles.size > 0;
  }

  const n = Math.pow(2, TERRARIUM_ZOOM);
  let minRaw = Infinity;
  let maxRaw = -Infinity;
  let sumRaw = 0;

  for (let iz = 0; iz < gridSize; iz++) {
    const zSouth = -halfExtentMeters + (iz / gridSegments) * (halfExtentMeters * 2);
    for (let ix = 0; ix < gridSize; ix++) {
      const xEast = -halfExtentMeters + (ix / gridSegments) * (halfExtentMeters * 2);
      const { lat, lon } = localMetersToLatLon(xEast, zSouth, centerLat, centerLon);
      let raw = 0;

      if (usedTerrarium) {
        const fx = ((lon + 180) / 360) * n;
        const fy = latDegToMercatorY(lat) * n;
        const tx = ((Math.floor(fx) % n) + n) % n;
        const ty = Math.max(0, Math.min(n - 1, Math.floor(fy)));
        const pixels = tiles.get(`${TERRARIUM_ZOOM}/${tx}/${ty}`);
        if (pixels) {
          const u = (fx - Math.floor(fx)) * (TILE_SIZE - 1);
          const v = (fy - Math.floor(fy)) * (TILE_SIZE - 1);
          const px0 = Math.floor(u);
          const py0 = Math.floor(v);
          const px1 = Math.min(TILE_SIZE - 1, px0 + 1);
          const py1 = Math.min(TILE_SIZE - 1, py0 + 1);
          const wx = u - px0;
          const wy = v - py0;

          const e00 = decodeTerrariumPixel(pixels, px0, py0);
          const e10 = decodeTerrariumPixel(pixels, px1, py0);
          const e01 = decodeTerrariumPixel(pixels, px0, py1);
          const e11 = decodeTerrariumPixel(pixels, px1, py1);

          raw =
            (e00 * (1 - wx) + e10 * wx) * (1 - wy) +
            (e01 * (1 - wx) + e11 * wx) * wy;
        } else {
          raw = proceduralRawElevation(lat, lon);
        }
      } else {
        raw = proceduralRawElevation(lat, lon);
      }

      rawGrid[iz * gridSize + ix] = raw;
      if (raw < minRaw) minRaw = raw;
      if (raw > maxRaw) maxRaw = raw;
      sumRaw += raw;
    }
  }

  const meanRaw = sumRaw / (gridSize * gridSize);
  const isCoastal = minRaw <= 1.25;
  const heights = new Float32Array(gridSize * gridSize);

  for (let i = 0; i < rawGrid.length; i++) {
    const r = rawGrid[i];
    if (isCoastal) {
      // Keep sea flat at y = 0 and give coastal land subtle natural relief
      heights[i] = r <= 0.1 ? 0 : Math.min(85, r * 1.15);
    } else {
      // Normalize inland terrain relative to local valley floor
      heights[i] = Math.min(110, Math.max(0, (r - minRaw) * 0.65) + 0.4);
    }
  }

  const sampleGrid = (grid: Float32Array, xEast: number, zSouth: number): number => {
    const u = ((xEast + halfExtentMeters) / (halfExtentMeters * 2)) * gridSegments;
    const v = ((zSouth + halfExtentMeters) / (halfExtentMeters * 2)) * gridSegments;
    const ix0 = Math.max(0, Math.min(gridSegments - 1, Math.floor(u)));
    const iz0 = Math.max(0, Math.min(gridSegments - 1, Math.floor(v)));
    const ix1 = Math.min(gridSegments, ix0 + 1);
    const iz1 = Math.min(gridSegments, iz0 + 1);
    const wx = Math.max(0, Math.min(1, u - ix0));
    const wz = Math.max(0, Math.min(1, v - iz0));

    const h00 = grid[iz0 * gridSize + ix0];
    const h10 = grid[iz0 * gridSize + ix1];
    const h01 = grid[iz1 * gridSize + ix0];
    const h11 = grid[iz1 * gridSize + ix1];

    return (h00 * (1 - wx) + h10 * wx) * (1 - wz) + (h01 * (1 - wx) + h11 * wx) * wz;
  };

  return {
    halfExtent: halfExtentMeters,
    gridSize,
    heights,
    minRawElev: minRaw,
    maxRawElev: maxRaw,
    meanRawElev: meanRaw,
    isCoastal,
    source: usedTerrarium ? 'terrarium' : 'procedural',
    sampleHeight: (xEast: number, zSouth: number) => sampleGrid(heights, xEast, zSouth),
    sampleRawElevation: (xEast: number, zSouth: number) => sampleGrid(rawGrid, xEast, zSouth),
  };
}
