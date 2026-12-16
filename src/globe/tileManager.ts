import * as THREE from 'three';
import { OsmLayerConfig, resolveTileUrl } from './osmLayers';
import {
  buildSphericalTileGeometry,
  GLOBE_RADIUS,
  latLonToVector3,
  tileCenterLatLon,
  tileKey,
} from './projection';
import {
  fetchAndCacheTileBlob,
  readCachedTileBlob,
  registerCacheResetListener,
} from '../street/offlineCache';

const BASE_ZOOM = 2;
const MAX_ACTIVE_LEAVES = 64;
const MAX_CACHE_SIZE = 440;
const MAX_CONCURRENT_REQUESTS = 6;

type TileStatus = 'queued' | 'loading' | 'loaded' | 'error';

interface TileEntry {
  key: string;
  z: number;
  x: number;
  y: number;
  status: TileStatus;
  mesh: THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial> | null;
  texture: THREE.Texture | null;
  image: HTMLImageElement | null;
  lastUsedFrame: number;
  priority: number;
  retries: number;
}

export interface TileStats {
  activeZoom: number;
  loadedTiles: number;
  loadingTiles: number;
}

const _frustum = new THREE.Frustum();
const _projScreenMatrix = new THREE.Matrix4();
const _camDir = new THREE.Vector3();
const _tileCenter = new THREE.Vector3();
const _boundingSphere = new THREE.Sphere();

export class OsmTileManager {
  public readonly group = new THREE.Group();
  private layer: OsmLayerConfig;
  private maxAnisotropy: number;
  private onTileUpdate: () => void;

  private cache = new Map<string, TileEntry>();
  private inFlight = 0;
  private frameCounter = 0;
  private currentFocusZoom = 2;
  private disposed = false;
  private layerGeneration = 0;
  private unregisterCacheReset: () => void;

  constructor(
    initialLayer: OsmLayerConfig,
    maxAnisotropy: number,
    onTileUpdate: () => void,
  ) {
    this.layer = initialLayer;
    this.maxAnisotropy = maxAnisotropy;
    this.onTileUpdate = onTileUpdate;
    this.group.name = 'OsmTileGroup';
    this.unregisterCacheReset = registerCacheResetListener(() => {
      this.layerGeneration += 1;
      this.clearAllTiles();
      this.onTileUpdate();
    });
  }

  public getCurrentLayer(): OsmLayerConfig {
    return this.layer;
  }

  public getCachedTileImage(z: number, x: number, y: number): HTMLImageElement | null {
    const entry = this.cache.get(tileKey(z, x, y));
    if (entry && entry.status === 'loaded' && entry.image && entry.image.complete && entry.image.naturalWidth > 0) {
      return entry.image;
    }
    return null;
  }

  public getBestAncestorTile(
    z: number,
    x: number,
    y: number,
  ): { z: number; x: number; y: number; image: HTMLImageElement } | null {
    let cz = z;
    let cx = x;
    let cy = y;
    while (cz >= BASE_ZOOM) {
      const img = this.getCachedTileImage(cz, cx, cy);
      if (img) {
        return { z: cz, x: cx, y: cy, image: img };
      }
      cz -= 1;
      cx >>= 1;
      cy >>= 1;
    }
    return null;
  }

  public setLayer(layer: OsmLayerConfig): void {
    if (this.layer.id === layer.id) return;
    this.layer = layer;
    this.layerGeneration += 1;
    this.clearAllTiles();
  }

  public getStats(): TileStats {
    let loadedTiles = 0;
    let loadingTiles = 0;
    for (const entry of this.cache.values()) {
      if (entry.status === 'loaded') loadedTiles++;
      else if (entry.status === 'loading' || entry.status === 'queued') loadingTiles++;
    }
    return {
      activeZoom: this.currentFocusZoom,
      loadedTiles,
      loadingTiles,
    };
  }

  public update(camera: THREE.PerspectiveCamera, viewportHeight: number): number {
    if (this.disposed) return this.currentFocusZoom;
    this.frameCounter += 1;

    camera.updateMatrixWorld();
    _projScreenMatrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    _frustum.setFromProjectionMatrix(_projScreenMatrix);

    const camDist = camera.position.length();
    _camDir.copy(camera.position).normalize();

    const fovRad = THREE.MathUtils.degToRad(camera.fov);
    const tanHalfFov = Math.tan(fovRad * 0.5);
    const horizonCos = THREE.MathUtils.clamp(GLOBE_RADIUS / Math.max(camDist, GLOBE_RADIUS + 0.001), 0, 1);
    const horizonAngle = Math.acos(horizonCos);

    const baseN = 1 << BASE_ZOOM;
    for (let x = 0; x < baseN; x++) {
      for (let y = 0; y < baseN; y++) {
        this.ensureTileEntry(BASE_ZOOM, x, y, 1000);
      }
    }

    const desiredLeaves: { z: number; x: number; y: number; priority: number }[] = [];
    let maxZoomSeen = BASE_ZOOM;

    const visitTile = (z: number, x: number, y: number) => {
      const n = Math.pow(2, z);
      const center = tileCenterLatLon(z, x, y);
      latLonToVector3(center.lat, center.lon, GLOBE_RADIUS, _tileCenter);

      const latSpanRad = Math.PI / n;
      const approxRadius =
        z <= 3
          ? GLOBE_RADIUS * 1.15
          : GLOBE_RADIUS * latSpanRad * 1.38;

      _boundingSphere.set(_tileCenter, approxRadius);

      const centerUnitDot = THREE.MathUtils.clamp(_tileCenter.dot(_camDir) / GLOBE_RADIUS, -1, 1);
      const centerAngle = Math.acos(centerUnitDot);
      const angularRadius = Math.min(Math.PI * 0.5, approxRadius / GLOBE_RADIUS + 0.15);

      const inHemisphere = centerAngle <= horizonAngle + angularRadius;
      const inFrustum = inHemisphere && _frustum.intersectsSphere(_boundingSphere);

      if (!inFrustum) {
        return;
      }

      const distToTile = Math.max(0.004, _tileCenter.distanceTo(camera.position) - approxRadius * 0.45);
      const pixelsNeeded =
        (Math.PI * GLOBE_RADIUS * viewportHeight) / (256 * distToTile * Math.max(tanHalfFov, 0.1));
      const localIdealZoom = THREE.MathUtils.clamp(
        Math.floor(Math.log2(Math.max(1, pixelsNeeded)) + 0.35),
        BASE_ZOOM,
        this.layer.maxZoom,
      );

      if (localIdealZoom > maxZoomSeen) {
        maxZoomSeen = localIdealZoom;
      }

      if (z < localIdealZoom && desiredLeaves.length + 4 <= MAX_ACTIVE_LEAVES) {
        const cx = x * 2;
        const cy = y * 2;
        visitTile(z + 1, cx, cy);
        visitTile(z + 1, cx + 1, cy);
        visitTile(z + 1, cx, cy + 1);
        visitTile(z + 1, cx + 1, cy + 1);
      } else {
        const alignScore = centerUnitDot * 100 - z * 0.4;
        desiredLeaves.push({ z, x, y, priority: alignScore });
      }
    };

    for (let x = 0; x < baseN; x++) {
      for (let y = 0; y < baseN; y++) {
        visitTile(BASE_ZOOM, x, y);
      }
    }

    this.currentFocusZoom = maxZoomSeen;

    const renderKeys = new Set<string>();

    for (let x = 0; x < baseN; x++) {
      for (let y = 0; y < baseN; y++) {
        const k = tileKey(BASE_ZOOM, x, y);
        const entry = this.cache.get(k);
        if (entry) {
          entry.lastUsedFrame = this.frameCounter;
          if (entry.status === 'loaded') {
            renderKeys.add(k);
          }
        }
      }
    }

    for (const leaf of desiredLeaves) {
      const entry = this.ensureTileEntry(leaf.z, leaf.x, leaf.y, leaf.priority);
      entry.lastUsedFrame = this.frameCounter;

      if (entry.status === 'loaded') {
        renderKeys.add(entry.key);
      } else {
        let az = leaf.z - 1;
        let ax = leaf.x >> 1;
        let ay = leaf.y >> 1;
        while (az >= BASE_ZOOM) {
          const ak = tileKey(az, ax, ay);
          const ancestor = this.cache.get(ak);
          if (ancestor) {
            ancestor.lastUsedFrame = this.frameCounter;
            if (ancestor.status === 'loaded') {
              renderKeys.add(ak);
              break;
            }
          } else {
            this.ensureTileEntry(az, ax, ay, leaf.priority + 50);
          }
          az -= 1;
          ax >>= 1;
          ay >>= 1;
        }
      }
    }

    for (const entry of this.cache.values()) {
      if (entry.mesh) {
        entry.mesh.visible = entry.z === BASE_ZOOM || renderKeys.has(entry.key);
      }
    }

    this.pumpQueue();
    this.evictOldTiles();

    return this.currentFocusZoom;
  }

  private ensureTileEntry(z: number, x: number, y: number, priority: number): TileEntry {
    const key = tileKey(z, x, y);
    let entry = this.cache.get(key);
    if (!entry) {
      entry = {
        key,
        z,
        x,
        y,
        status: 'queued',
        mesh: null,
        texture: null,
        image: null,
        lastUsedFrame: this.frameCounter,
        priority: z <= BASE_ZOOM ? 500 + priority : priority,
        retries: 0,
      };
      this.cache.set(key, entry);
    } else {
      entry.lastUsedFrame = this.frameCounter;
      entry.priority = Math.max(entry.priority, priority);
    }
    return entry;
  }

  private pumpQueue(): void {
    if (this.inFlight >= MAX_CONCURRENT_REQUESTS || this.disposed) return;

    const queued: TileEntry[] = [];
    for (const entry of this.cache.values()) {
      if (entry.status === 'queued') {
        queued.push(entry);
      }
    }

    if (queued.length === 0) return;

    queued.sort((a, b) => {
      if (a.lastUsedFrame !== b.lastUsedFrame) {
        return b.lastUsedFrame - a.lastUsedFrame;
      }
      return b.priority - a.priority;
    });

    while (this.inFlight < MAX_CONCURRENT_REQUESTS && queued.length > 0) {
      const next = queued.shift()!;
      this.fetchTile(next);
    }
  }

  private fetchTile(entry: TileEntry): void {
    entry.status = 'loading';
    this.inFlight += 1;

    const gen = this.layerGeneration;
    const url = resolveTileUrl(this.layer, entry.z, entry.x, entry.y);
    const cacheBlobKey = `${this.layer.id}/${entry.z}/${entry.x}/${entry.y}`;

    const completeWithImage = (img: HTMLImageElement) => {
      this.inFlight = Math.max(0, this.inFlight - 1);
      if (this.disposed || gen !== this.layerGeneration || !this.cache.has(entry.key)) {
        this.pumpQueue();
        return;
      }

      const texture = new THREE.Texture(img);
      texture.colorSpace = THREE.SRGBColorSpace;
      texture.wrapS = THREE.ClampToEdgeWrapping;
      texture.wrapT = THREE.ClampToEdgeWrapping;
      texture.minFilter = THREE.LinearMipmapLinearFilter;
      texture.magFilter = THREE.LinearFilter;
      texture.anisotropy = this.maxAnisotropy;
      texture.generateMipmaps = true;
      texture.needsUpdate = true;

      entry.image = img;
      this.attachTextureToEntry(entry, texture);
      this.onTileUpdate();
      this.pumpQueue();
    };

    const handleFailure = () => {
      this.inFlight = Math.max(0, this.inFlight - 1);
      if (this.disposed || gen !== this.layerGeneration || !this.cache.has(entry.key)) {
        this.pumpQueue();
        return;
      }

      if (entry.retries < 1) {
        entry.retries += 1;
        entry.status = 'queued';
        setTimeout(() => {
          if (!this.disposed && gen === this.layerGeneration) {
            this.pumpQueue();
          }
        }, 350);
      } else {
        const fallbackTex = this.createFallbackTileTexture(entry.z, entry.x, entry.y);
        this.attachTextureToEntry(entry, fallbackTex);
        this.onTileUpdate();
      }
      this.pumpQueue();
    };

    const loadDirectImage = () => {
      if (!navigator.onLine) {
        handleFailure();
        return;
      }
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.decoding = 'async';
      img.onload = () => completeWithImage(img);
      img.onerror = handleFailure;
      img.src = url;
    };

    void (async () => {
      const cachedBlob = await readCachedTileBlob(cacheBlobKey);
      const blob = cachedBlob ?? (navigator.onLine ? await fetchAndCacheTileBlob(url, cacheBlobKey, 5000) : null);
      if (blob) {
        const objUrl = URL.createObjectURL(blob);
        const img = new Image();
        img.decoding = 'async';
        img.onload = () => {
          URL.revokeObjectURL(objUrl);
          completeWithImage(img);
        };
        img.onerror = () => {
          URL.revokeObjectURL(objUrl);
          loadDirectImage();
        };
        img.src = objUrl;
        return;
      }
      loadDirectImage();
    })();
  }

  private attachTextureToEntry(entry: TileEntry, texture: THREE.Texture): void {
    // Coarser tiles sit slightly recessed so high-zoom street tiles sit flush at exact ground radius
    const radius =
      entry.z === BASE_ZOOM
        ? GLOBE_RADIUS * 0.999975
        : entry.z <= 6
          ? GLOBE_RADIUS * 0.999994
          : GLOBE_RADIUS;

    const { geometry, center } = buildSphericalTileGeometry(entry.z, entry.x, entry.y, radius);

    const material = new THREE.MeshStandardMaterial({
      map: texture,
      roughness: 0.9,
      metalness: 0.03,
      depthFunc: THREE.LessEqualDepth,
      polygonOffset: true,
      polygonOffsetFactor: -entry.z * 0.5,
      polygonOffsetUnits: -entry.z * 0.5,
    });

    const mesh = new THREE.Mesh(geometry, material);
    mesh.position.copy(center);
    mesh.name = `Tile_${entry.key}`;
    mesh.renderOrder = entry.z;
    mesh.visible = entry.z === BASE_ZOOM;
    mesh.userData = { z: entry.z, x: entry.x, y: entry.y };

    entry.texture = texture;
    entry.mesh = mesh;
    entry.status = 'loaded';
    this.group.add(mesh);
  }

  private createFallbackTileTexture(z: number, x: number, y: number): THREE.CanvasTexture {
    const canvas = document.createElement('canvas');
    canvas.width = 128;
    canvas.height = 128;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = this.layer.oceanFallbackColor;
    ctx.fillRect(0, 0, 128, 128);
    ctx.strokeStyle = 'rgba(255,255,255,0.12)';
    ctx.lineWidth = 1;
    ctx.strokeRect(0.5, 0.5, 127, 127);
    ctx.fillStyle = 'rgba(255,255,255,0.22)';
    ctx.font = '10px monospace';
    ctx.fillText(`${z}/${x}/${y}`, 8, 18);

    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.wrapS = THREE.ClampToEdgeWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.needsUpdate = true;
    return tex;
  }

  private evictOldTiles(): void {
    if (this.cache.size <= MAX_CACHE_SIZE) return;

    const evictable: TileEntry[] = [];
    for (const entry of this.cache.values()) {
      if (entry.z > BASE_ZOOM && entry.status !== 'loading' && (!entry.mesh || !entry.mesh.visible)) {
        evictable.push(entry);
      }
    }

    evictable.sort((a, b) => a.lastUsedFrame - b.lastUsedFrame);

    let toRemove = this.cache.size - MAX_CACHE_SIZE;
    for (const entry of evictable) {
      if (toRemove <= 0) break;
      this.disposeEntry(entry);
      this.cache.delete(entry.key);
      toRemove--;
    }
  }

  private disposeEntry(entry: TileEntry): void {
    if (entry.mesh) {
      this.group.remove(entry.mesh);
      entry.mesh.geometry.dispose();
      entry.mesh.material.dispose();
      entry.mesh = null;
    }
    if (entry.texture) {
      entry.texture.dispose();
      entry.texture = null;
    }
    entry.image = null;
  }

  public clearAllTiles(): void {
    for (const entry of this.cache.values()) {
      this.disposeEntry(entry);
    }
    this.cache.clear();
  }

  public dispose(): void {
    this.disposed = true;
    this.unregisterCacheReset();
    this.clearAllTiles();
  }
}
