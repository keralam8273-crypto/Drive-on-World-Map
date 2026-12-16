import { LANDMARK_PRESETS, OsmLayerConfig, resolveTileUrl } from '../globe/osmLayers';
import { latDegToMercatorY } from '../globe/projection';

const DB_NAME = 'terraosm-world-cache';
const DB_VERSION = 1;
const STORE_OSM = 'osmChunks';
const STORE_ELEV = 'elevChunks';
const STORE_TILES = 'mapTiles';
const CACHE_API_NAME = 'terraosm-tiles-v1';

const DEFAULT_CACHE_LIMIT_BYTES = 14 * 1024 * 1024; // ~14 MB safe ceiling
const LS_SETUP_KEY = 'terraosm_region_setup_v1';

export interface RegionPackOption {
  id: string;
  country: string;
  name: string;
  localLabel?: string;
  lat: number;
  lon: number;
  altitudeRatio: number;
}

export const REGION_PACK_OPTIONS: RegionPackOption[] = LANDMARK_PRESETS.map((p) => ({
  id: p.id,
  country: p.country,
  name: p.name,
  localLabel: p.localLabel,
  lat: p.lat,
  lon: p.lon,
  altitudeRatio: p.altitudeRatio,
}));

export interface CachedElevationRecord {
  gridSize: number;
  halfExtent: number;
  minRawElev: number;
  maxRawElev: number;
  meanRawElev: number;
  source: 'terrarium' | 'procedural';
  rawGrid: number[];
}

export interface CacheStats {
  totalBytes: number;
  osmCount: number;
  elevCount: number;
  tileCount: number;
  quotaBytes: number;
}

export interface PackDownloadProgress {
  downloadedBytes: number;
  targetBytes: number;
  completedItems: number;
  totalItems: number;
  statusText: string;
}

interface StoredEntry<T> {
  key: string;
  value: T;
  bytes: number;
  updatedAt: number;
}

const memoryResetListeners = new Set<() => void>();
export function registerCacheResetListener(fn: () => void): () => void {
  memoryResetListeners.add(fn);
  return () => {
    memoryResetListeners.delete(fn);
  };
}

let dbPromise: Promise<IDBDatabase | null> | null = null;

function openCacheDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_OSM)) {
          db.createObjectStore(STORE_OSM, { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains(STORE_ELEV)) {
          db.createObjectStore(STORE_ELEV, { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains(STORE_TILES)) {
          db.createObjectStore(STORE_TILES, { keyPath: 'key' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return dbPromise;
}

async function idbGet<T>(storeName: string, key: string): Promise<T | null> {
  const db = await openCacheDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(storeName, 'readonly');
      const req = tx.objectStore(storeName).get(key);
      req.onsuccess = () => {
        const rec = req.result as StoredEntry<T> | undefined;
        resolve(rec ? rec.value : null);
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function idbPut<T>(storeName: string, key: string, value: T, bytes: number): Promise<void> {
  const db = await openCacheDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(storeName, 'readwrite');
      const entry: StoredEntry<T> = { key, value, bytes, updatedAt: Date.now() };
      tx.objectStore(storeName).put(entry);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

async function computeStoreMetrics(
  db: IDBDatabase,
  storeName: string,
): Promise<{ count: number; bytes: number; oldestKeys: { key: string; bytes: number; updatedAt: number }[] }> {
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(storeName, 'readonly');
      const req = tx.objectStore(storeName).getAll();
      req.onsuccess = () => {
        const rows = (req.result as StoredEntry<unknown>[]) || [];
        let bytes = 0;
        const oldestKeys = rows.map((r) => {
          bytes += r.bytes || 0;
          return { key: r.key, bytes: r.bytes || 0, updatedAt: r.updatedAt || 0 };
        });
        oldestKeys.sort((a, b) => a.updatedAt - b.updatedAt);
        resolve({ count: rows.length, bytes, oldestKeys });
      };
      req.onerror = () => resolve({ count: 0, bytes: 0, oldestKeys: [] });
    } catch {
      resolve({ count: 0, bytes: 0, oldestKeys: [] });
    }
  });
}

async function trimCacheIfOverBudget(limitBytes = DEFAULT_CACHE_LIMIT_BYTES): Promise<void> {
  const db = await openCacheDb();
  if (!db) return;

  const [osm, elev, tiles] = await Promise.all([
    computeStoreMetrics(db, STORE_OSM),
    computeStoreMetrics(db, STORE_ELEV),
    computeStoreMetrics(db, STORE_TILES),
  ]);

  let total = osm.bytes + elev.bytes + tiles.bytes;
  if (total <= limitBytes) return;

  // Evict oldest tiles first, then elevation/OSM chunks until under 85% of budget
  const target = limitBytes * 0.85;
  const victims: { store: string; key: string; bytes: number; updatedAt: number }[] = [
    ...tiles.oldestKeys.map((k) => ({ store: STORE_TILES, ...k })),
    ...elev.oldestKeys.map((k) => ({ store: STORE_ELEV, ...k })),
    ...osm.oldestKeys.map((k) => ({ store: STORE_OSM, ...k })),
  ].sort((a, b) => a.updatedAt - b.updatedAt);

  for (const v of victims) {
    if (total <= target) break;
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(v.store, 'readwrite');
        tx.objectStore(v.store).delete(v.key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
    total -= v.bytes;
  }
}

export async function getSafeMaxPackBytes(requestedMaxBytes = 10 * 1024 * 1024): Promise<number> {
  const clampedReq = Math.max(1024 * 1024, Math.min(10 * 1024 * 1024, requestedMaxBytes));
  try {
    if (navigator.storage?.estimate) {
      const est = await navigator.storage.estimate();
      if (est.quota && est.usage !== undefined) {
        const remaining = Math.max(0, est.quota - est.usage);
        return Math.max(1024 * 1024, Math.min(clampedReq, Math.floor(remaining * 0.4)));
      }
    }
  } catch {
    // Fallback to requested cap
  }
  return clampedReq;
}

export async function getCacheStats(): Promise<CacheStats> {
  let quotaBytes = DEFAULT_CACHE_LIMIT_BYTES;
  try {
    if (navigator.storage?.estimate) {
      const est = await navigator.storage.estimate();
      if (est.quota) quotaBytes = est.quota;
    }
  } catch {
    // Ignore estimate failure
  }

  const db = await openCacheDb();
  if (!db) {
    return { totalBytes: 0, osmCount: 0, elevCount: 0, tileCount: 0, quotaBytes };
  }

  const [osm, elev, tiles] = await Promise.all([
    computeStoreMetrics(db, STORE_OSM),
    computeStoreMetrics(db, STORE_ELEV),
    computeStoreMetrics(db, STORE_TILES),
  ]);

  return {
    totalBytes: osm.bytes + elev.bytes + tiles.bytes,
    osmCount: osm.count,
    elevCount: elev.count,
    tileCount: tiles.count,
    quotaBytes,
  };
}

export async function readCachedOsmJson<T>(key: string): Promise<T | null> {
  return idbGet<T>(STORE_OSM, key);
}

export async function writeCachedOsmJson<T>(key: string, data: T): Promise<number> {
  try {
    const jsonSize = JSON.stringify(data).length * 1.1;
    await idbPut(STORE_OSM, key, data, Math.round(jsonSize));
    void trimCacheIfOverBudget();
    return Math.round(jsonSize);
  } catch {
    return 0;
  }
}

export async function readCachedElevation(key: string): Promise<CachedElevationRecord | null> {
  return idbGet<CachedElevationRecord>(STORE_ELEV, key);
}

export async function writeCachedElevation(key: string, record: CachedElevationRecord): Promise<number> {
  try {
    const bytes = record.rawGrid.length * 4 + 128;
    await idbPut(STORE_ELEV, key, record, bytes);
    void trimCacheIfOverBudget();
    return bytes;
  } catch {
    return 0;
  }
}

export async function readCachedTileBlob(key: string): Promise<Blob | null> {
  const idbBlob = await idbGet<Blob>(STORE_TILES, key);
  if (idbBlob) return idbBlob;

  if (typeof caches !== 'undefined') {
    try {
      const cache = await caches.open(CACHE_API_NAME);
      const match = await cache.match(new Request(`https://terraosm.cache/${encodeURIComponent(key)}`));
      if (match) {
        return await match.blob();
      }
    } catch {
      // Ignore Cache API read errors
    }
  }
  return null;
}

export async function writeCachedTileBlob(key: string, blob: Blob): Promise<number> {
  if (!blob || blob.size === 0) return 0;
  try {
    await idbPut(STORE_TILES, key, blob, blob.size);
    if (typeof caches !== 'undefined') {
      const cache = await caches.open(CACHE_API_NAME);
      await cache.put(
        new Request(`https://terraosm.cache/${encodeURIComponent(key)}`),
        new Response(blob, { headers: { 'Content-Type': blob.type || 'image/png' } }),
      );
    }
    void trimCacheIfOverBudget();
    return blob.size;
  } catch {
    return 0;
  }
}

export async function fetchAndCacheTileBlob(url: string, cacheKey: string, timeoutMs = 5500): Promise<Blob | null> {
  const existing = await readCachedTileBlob(cacheKey);
  if (existing) return existing;
  if (!navigator.onLine) return null;

  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { mode: 'cors', signal: controller.signal });
    clearTimeout(timer);
    if (!res.ok) return null;
    const blob = await res.blob();
    if (blob.size > 64) {
      await writeCachedTileBlob(cacheKey, blob);
      return blob;
    }
    return null;
  } catch {
    clearTimeout(timer);
    return null;
  }
}

export async function clearAllBrowserCache(): Promise<void> {
  for (const listener of memoryResetListeners) {
    try {
      listener();
    } catch {
      // Continue cleanup
    }
  }

  const db = await openCacheDb();
  if (db) {
    await Promise.all(
      [STORE_OSM, STORE_ELEV, STORE_TILES].map(
        (store) =>
          new Promise<void>((resolve) => {
            try {
              const tx = db.transaction(store, 'readwrite');
              tx.objectStore(store).clear();
              tx.oncomplete = () => resolve();
              tx.onerror = () => resolve();
            } catch {
              resolve();
            }
          }),
      ),
    );
  }

  if (typeof caches !== 'undefined') {
    try {
      await caches.delete(CACHE_API_NAME);
    } catch {
      // Ignore Cache API errors
    }
  }
}

export function getSavedRegionSetup(): { regionId: string; packMb: number } | null {
  try {
    const raw = localStorage.getItem(LS_SETUP_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { regionId?: string; packMb?: number };
    if (!parsed.regionId) return null;
    return {
      regionId: parsed.regionId,
      packMb: typeof parsed.packMb === 'number' ? parsed.packMb : 6,
    };
  } catch {
    return null;
  }
}

export function saveRegionSetup(regionId: string, packMb: number): void {
  try {
    localStorage.setItem(LS_SETUP_KEY, JSON.stringify({ regionId, packMb, savedAt: Date.now() }));
  } catch {
    // Ignore storage unavailability
  }
}

export function clearRegionSetupFlag(): void {
  try {
    localStorage.removeItem(LS_SETUP_KEY);
  } catch {
    // Ignore
  }
}

export async function downloadInitialRegionPack(
  region: RegionPackOption,
  layer: OsmLayerConfig,
  maxBytes: number,
  fetchOsmCenter: (lat: number, lon: number) => Promise<number>,
  fetchElevCenter: (lat: number, lon: number) => Promise<number>,
  onProgress: (progress: PackDownloadProgress) => void,
  signal?: AbortSignal,
): Promise<number> {
  const safeCap = await getSafeMaxPackBytes(maxBytes);
  let downloadedBytes = 0;

  // Center + 4 cardinal adjacent street chunks + Terrarium DEM + Z15/Z16/Z17 map tiles
  const chunkOffsetsDeg: [number, number][] = [
    [0, 0],
    [0.0042, 0],
    [-0.0042, 0],
    [0, 0.0045],
    [0, -0.0045],
    [0.0042, 0.0045],
    [-0.0042, -0.0045],
  ];

  const tileTasks: { z: number; x: number; y: number; url: string; key: string }[] = [];
  const seenTiles = new Set<string>();

  for (const zoom of [15, 16, 17]) {
    if (zoom > layer.maxZoom) continue;
    const n = Math.pow(2, zoom);
    const cx = ((Math.floor(((region.lon + 180) / 360) * n) % n) + n) % n;
    const cy = Math.max(0, Math.min(n - 1, Math.floor(latDegToMercatorY(region.lat) * n)));
    const rad = zoom === 15 ? 1 : zoom === 16 ? 2 : 1;
    for (let dx = -rad; dx <= rad; dx++) {
      for (let dy = -rad; dy <= rad; dy++) {
        const tx = (((cx + dx) % n) + n) % n;
        const ty = Math.max(0, Math.min(n - 1, cy + dy));
        const key = `${layer.id}/${zoom}/${tx}/${ty}`;
        if (seenTiles.has(key)) continue;
        seenTiles.add(key);
        tileTasks.push({ z: zoom, x: tx, y: ty, url: resolveTileUrl(layer, zoom, tx, ty), key });
      }
    }
  }

  const totalItems = chunkOffsetsDeg.length * 2 + tileTasks.length;
  let completedItems = 0;

  const pushProg = (statusText: string) => {
    onProgress({
      downloadedBytes,
      targetBytes: safeCap,
      completedItems,
      totalItems,
      statusText,
    });
  };

  pushProg(`Preparing ${region.name} offline pack...`);

  // 1. Download Terrarium DEM & Overpass OSM chunks first for the selected region
  for (let i = 0; i < chunkOffsetsDeg.length; i++) {
    if (signal?.aborted || downloadedBytes >= safeCap) break;
    const [dLat, dLon] = chunkOffsetsDeg[i];
    const lat = region.lat + dLat;
    const lon = region.lon + dLon;

    pushProg(`Caching elevation sector ${i + 1}/${chunkOffsetsDeg.length}...`);
    downloadedBytes += await fetchElevCenter(lat, lon);
    completedItems += 1;
    pushProg(`Caching map roads & buildings ${i + 1}/${chunkOffsetsDeg.length}...`);

    if (!signal?.aborted && downloadedBytes < safeCap) {
      downloadedBytes += await fetchOsmCenter(lat, lon);
    }
    completedItems += 1;
    pushProg(`Cached ${Math.round(downloadedBytes / 1024)} KB...`);
  }

  // 2. Download crisp OSM map tiles until pack complete or budget reached
  const CONCURRENCY = 4;
  let tileIdx = 0;
  const worker = async () => {
    while (tileIdx < tileTasks.length) {
      if (signal?.aborted || downloadedBytes >= safeCap) break;
      const item = tileTasks[tileIdx++];
      const blob = await fetchAndCacheTileBlob(item.url, item.key, 4500);
      if (blob) {
        downloadedBytes += blob.size;
      }
      completedItems += 1;
      pushProg(`Caching street tiles (${Math.min(completedItems, totalItems)}/${totalItems})...`);
    }
  };

  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));
  pushProg(`Offline region pack ready (${(downloadedBytes / (1024 * 1024)).toFixed(1)} MB)`);
  return downloadedBytes;
}
