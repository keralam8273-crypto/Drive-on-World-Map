import { ElevationField, latLonToLocalMeters, localMetersToLatLon } from './elevationProvider';
import { RegionProfile, ResidentialRoofStyle } from './regionProfile';

export type LandSurfaceKind =
  | 'beach'
  | 'water'
  | 'park'
  | 'grass'
  | 'farmland'
  | 'forest'
  | 'rock'
  | 'urban';

export type RoadTier = 'highway' | 'secondary' | 'local' | 'footpath';

export type BuildingKind =
  | 'house'
  | 'apartments'
  | 'commercial'
  | 'mosque'
  | 'temple'
  | 'church'
  | 'school'
  | 'hospital'
  | 'warehouse'
  | 'monument';

export type RoofStyle =
  | 'sloped-terracotta'
  | 'flat'
  | 'steep-slate'
  | 'pitched-slate'
  | 'industrial';

export interface StreetPolygon {
  points: [number, number][];
  kind: LandSurfaceKind;
}

export interface StreetWaterway {
  points: [number, number][];
  width: number;
}

export interface StreetRoad {
  points: [number, number][];
  tier: RoadTier;
  width: number;
  isBridge: boolean;
}

export interface StreetBuilding {
  points: [number, number][];
  height: number;
  levels: number;
  kind: BuildingKind;
  roofStyle: RoofStyle;
  colorIndex: number;
}

export interface StreetWorldData {
  centerLat: number;
  centerLon: number;
  radiusMeters: number;
  polygons: StreetPolygon[];
  waterways: StreetWaterway[];
  roads: StreetRoad[];
  buildings: StreetBuilding[];
  treePoints: [number, number][];
  source: 'overpass' | 'procedural';
  sourceMirror?: string;
}

interface OverpassMember {
  type: 'node' | 'way' | 'relation';
  ref: number;
  role?: string;
}

interface OverpassElement {
  type: 'node' | 'way' | 'relation';
  id: number;
  lat?: number;
  lon?: number;
  nodes?: number[];
  members?: OverpassMember[];
  tags?: Record<string, string>;
}

const OVERPASS_MIRRORS: { name: string; url: string }[] = [
  { name: 'overpass-api.de', url: 'https://overpass-api.de/api/interpreter' },
  { name: 'overpass.kumi.systems', url: 'https://overpass.kumi.systems/api/interpreter' },
  { name: 'lz4.overpass-api.de', url: 'https://lz4.overpass-api.de/api/interpreter' },
  { name: 'z.overpass-api.de', url: 'https://z.overpass-api.de/api/interpreter' },
  { name: 'maps.mail.ru', url: 'https://maps.mail.ru/osm/tools/overpass/api/interpreter' },
  { name: 'overpass.private.coffee', url: 'https://overpass.private.coffee/api/interpreter' },
];

// Cache ONLY genuine live OSM responses (never cache procedural fallback under online key)
const liveOsmCache = new Map<string, StreetWorldData>();

function cacheKey(lat: number, lon: number): string {
  return `${Math.round(lat * 360)}:${Math.round(lon * 360)}`;
}

function classifyBuildingKind(tags: Record<string, string>): BuildingKind {
  const b = (tags.building || '').toLowerCase();
  const amenity = (tags.amenity || '').toLowerCase();
  const religion = (tags.religion || '').toLowerCase();
  const historic = (tags.historic || '').toLowerCase();

  if (b === 'mosque' || (amenity === 'place_of_worship' && religion === 'muslim')) return 'mosque';
  if (
    b === 'temple' ||
    b === 'shrine' ||
    (amenity === 'place_of_worship' && (religion === 'hindu' || religion === 'buddhist'))
  ) {
    return 'temple';
  }
  if (
    b === 'church' ||
    b === 'cathedral' ||
    b === 'chapel' ||
    (amenity === 'place_of_worship' && religion === 'christian')
  ) {
    return 'church';
  }
  if (
    b === 'school' ||
    b === 'university' ||
    b === 'college' ||
    amenity === 'school' ||
    amenity === 'college' ||
    amenity === 'university'
  ) {
    return 'school';
  }
  if (b === 'hospital' || b === 'clinic' || amenity === 'hospital' || amenity === 'clinic') {
    return 'hospital';
  }
  if (b === 'warehouse' || b === 'industrial' || b === 'hangar' || b === 'shed') {
    return 'warehouse';
  }
  if (historic === 'monument' || historic === 'memorial' || historic === 'castle' || tags.tourism === 'attraction') {
    return 'monument';
  }

  const levels = parseFloat(tags['building:levels'] || '0');
  if (b === 'apartments' || b === 'dormitory' || levels >= 4) return 'apartments';
  if (b === 'commercial' || b === 'retail' || b === 'office' || b === 'supermarket' || !!tags.shop || !!tags.office) {
    return 'commercial';
  }
  return 'house';
}

function resolveBuildingHeight(kind: BuildingKind, tags: Record<string, string>): { height: number; levels: number } {
  const rawHeight = parseFloat((tags.height || tags['building:height'] || '').replace(/[^0-9.]/g, ''));
  const rawLevels = parseFloat(tags['building:levels'] || '');

  if (Number.isFinite(rawHeight) && rawHeight >= 2.2) {
    return {
      height: Math.min(160, rawHeight),
      levels: Number.isFinite(rawLevels) && rawLevels > 0 ? rawLevels : Math.max(1, Math.round(rawHeight / 3.2)),
    };
  }

  if (Number.isFinite(rawLevels) && rawLevels >= 1) {
    return {
      height: Math.min(160, rawLevels * 3.15),
      levels: rawLevels,
    };
  }

  switch (kind) {
    case 'apartments':
      return { height: 14.5, levels: 4 };
    case 'commercial':
      return { height: 8.2, levels: 2 };
    case 'mosque':
      return { height: 8.5, levels: 2 };
    case 'temple':
      return { height: 7.5, levels: 2 };
    case 'church':
      return { height: 9.0, levels: 2 };
    case 'school':
      return { height: 7.8, levels: 2 };
    case 'hospital':
      return { height: 11.0, levels: 3 };
    case 'warehouse':
      return { height: 6.4, levels: 1 };
    case 'monument':
      return { height: 9.5, levels: 1 };
    default:
      return { height: 4.5, levels: 1 };
  }
}

function resolveRoofStyle(kind: BuildingKind, residentialRoof: ResidentialRoofStyle): RoofStyle {
  switch (kind) {
    case 'house':
    case 'school':
      return residentialRoof;
    case 'warehouse':
      return 'industrial';
    case 'apartments':
    case 'commercial':
    case 'hospital':
      return 'flat';
    case 'church':
      return 'steep-slate';
    default:
      return residentialRoof;
  }
}

function pushWayFeatures(
  pts: [number, number][],
  tags: Record<string, string>,
  id: number,
  region: RegionProfile,
  polygons: StreetPolygon[],
  waterways: StreetWaterway[],
  roads: StreetRoad[],
  buildings: StreetBuilding[],
) {
  if (tags.building || tags.amenity === 'place_of_worship' || tags.historic === 'monument') {
    if (pts.length >= 3) {
      const kind = classifyBuildingKind(tags);
      const { height, levels } = resolveBuildingHeight(kind, tags);
      buildings.push({
        points: pts,
        height,
        levels,
        kind,
        roofStyle: resolveRoofStyle(kind, region.residentialRoof),
        colorIndex: Math.abs(id) % region.wallPalette.length,
      });
    }
    return;
  }

  if (tags.highway) {
    const hw = tags.highway.toLowerCase();
    let tier: RoadTier = 'local';
    let width = 4.6;
    if (['motorway', 'trunk', 'primary', 'motorway_link', 'trunk_link', 'primary_link'].includes(hw)) {
      tier = 'highway';
      width = 10.5;
    } else if (['secondary', 'tertiary', 'secondary_link', 'tertiary_link'].includes(hw)) {
      tier = 'secondary';
      width = 7.0;
    } else if (['footway', 'path', 'pedestrian', 'cycleway', 'track', 'steps', 'service'].includes(hw)) {
      tier = 'footpath';
      width = hw === 'service' ? 3.2 : 2.1;
    }
    const isBridge = !!tags.bridge && tags.bridge !== 'no';
    roads.push({ points: pts, tier, width, isBridge });
    return;
  }

  if (tags.waterway && ['river', 'canal', 'stream', 'drain'].includes(tags.waterway)) {
    const w = tags.waterway === 'river' ? 18 : tags.waterway === 'canal' ? 10 : 4.5;
    waterways.push({ points: pts, width: w });
    return;
  }

  if (pts.length >= 3) {
    let kind: LandSurfaceKind | null = null;
    if (tags.natural === 'beach' || tags.natural === 'sand' || tags.surface === 'sand') kind = 'beach';
    else if (tags.natural === 'water' || tags.waterway === 'riverbank' || tags.landuse === 'reservoir') kind = 'water';
    else if (tags.leisure === 'park' || tags.leisure === 'garden' || tags.leisure === 'playground') kind = 'park';
    else if (tags.landuse === 'grass' || tags.landuse === 'meadow' || tags.natural === 'grassland' || tags.leisure === 'pitch') kind = 'grass';
    else if (tags.landuse === 'farmland' || tags.landuse === 'orchard' || tags.landuse === 'plantation') kind = 'farmland';
    else if (tags.landuse === 'forest' || tags.natural === 'wood') kind = 'forest';
    else if (tags.natural === 'rock' || tags.natural === 'bare_rock') kind = 'rock';
    else if (['residential', 'commercial', 'retail', 'industrial'].includes(tags.landuse || '')) kind = 'urban';

    if (kind) {
      polygons.push({ points: pts, kind });
    }
  }
}

function parseOverpassJson(
  elements: OverpassElement[],
  centerLat: number,
  centerLon: number,
  radiusMeters: number,
  region: RegionProfile,
  sourceMirror: string,
): StreetWorldData {
  const nodes = new Map<number, [number, number]>();
  const wayNodeMap = new Map<number, number[]>();

  for (const el of elements) {
    if (el.type === 'node' && el.lat !== undefined && el.lon !== undefined) {
      nodes.set(el.id, latLonToLocalMeters(el.lat, el.lon, centerLat, centerLon));
    } else if (el.type === 'way' && el.nodes) {
      wayNodeMap.set(el.id, el.nodes);
    }
  }

  const polygons: StreetPolygon[] = [];
  const waterways: StreetWaterway[] = [];
  const roads: StreetRoad[] = [];
  const buildings: StreetBuilding[] = [];
  const treePoints: [number, number][] = [];

  for (const el of elements) {
    if (el.type === 'node' && el.tags?.natural === 'tree' && el.lat !== undefined && el.lon !== undefined) {
      treePoints.push(latLonToLocalMeters(el.lat, el.lon, centerLat, centerLon));
      continue;
    }

    if (el.type === 'way' && el.nodes && el.tags && el.nodes.length >= 2) {
      const pts: [number, number][] = [];
      for (const nid of el.nodes) {
        const pt = nodes.get(nid);
        if (pt) pts.push(pt);
      }
      if (pts.length >= 2) {
        pushWayFeatures(pts, el.tags, el.id, region, polygons, waterways, roads, buildings);
      }
      continue;
    }

    if (el.type === 'relation' && el.members && el.tags) {
      for (const m of el.members) {
        if (m.type !== 'way' || (m.role && m.role !== 'outer')) continue;
        const wNodes = wayNodeMap.get(m.ref);
        if (!wNodes || wNodes.length < 3) continue;
        const pts: [number, number][] = [];
        for (const nid of wNodes) {
          const pt = nodes.get(nid);
          if (pt) pts.push(pt);
        }
        if (pts.length >= 3) {
          pushWayFeatures(pts, el.tags, el.id, region, polygons, waterways, roads, buildings);
        }
      }
    }
  }

  return {
    centerLat,
    centerLon,
    radiusMeters,
    polygons,
    waterways,
    roads,
    buildings,
    treePoints,
    source: 'overpass',
    sourceMirror,
  };
}

// ============================================================================
// Infinite Coordinate-Seeded Procedural World (Zero Repeating Square Box)
// ============================================================================

const CELL_SIZE_M = 300;
const METERS_PER_DEG_LAT = 111319.49;

function hashInt2D(ix: number, iz: number, salt = 0): number {
  let h = (ix * 374761393 + iz * 668265263 + salt * 1442695041) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return (h ^ (h >>> 16)) >>> 0;
}

function createRng(seedInput: number) {
  let s = (seedInput >>> 0) || 1337;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function unitFloat2D(ix: number, iz: number, salt = 0): number {
  return hashInt2D(ix, iz, salt) / 4294967296;
}

function makeRectPoly(cx: number, cz: number, w: number, d: number, angle = 0): [number, number][] {
  const hw = w * 0.5;
  const hd = d * 0.5;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const corners: [number, number][] = [
    [-hw, -hd],
    [hw, -hd],
    [hw, hd],
    [-hw, hd],
  ];
  return corners.map(([lx, lz]) => [cx + lx * cos - lz * sin, cz + lx * sin + lz * cos]);
}

function makeLPoly(cx: number, cz: number, w: number, d: number, angle = 0): [number, number][] {
  const hw = w * 0.5;
  const hd = d * 0.5;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const raw: [number, number][] = [
    [-hw, -hd],
    [hw, -hd],
    [hw, 0],
    [0, 0],
    [0, hd],
    [-hw, hd],
  ];
  return raw.map(([lx, lz]) => [cx + lx * cos - lz * sin, cz + lx * sin + lz * cos]);
}

/**
 * Continuous geographic river curve evaluated directly in lat/lon space
 * so canals & rivers cross cell borders seamlessly when panning anywhere.
 */
function sampleRiverSouthDeg(lon: number, baseLatBand: number): number {
  const phase = Math.sin(baseLatBand * 17.3) * 0.0022;
  return baseLatBand + phase + Math.sin(lon * 380.0) * 0.00055 + Math.cos(lon * 155.0) * 0.00032;
}

export function generateProceduralStreetWorld(
  centerLat: number,
  centerLon: number,
  radiusMeters: number,
  region: RegionProfile,
  elevation: ElevationField,
): StreetWorldData {
  const polygons: StreetPolygon[] = [];
  const waterways: StreetWaterway[] = [];
  const roads: StreetRoad[] = [];
  const buildings: StreetBuilding[] = [];
  const treePoints: [number, number][] = [];

  // Lock metric cell boundaries to a latitude band so panning never shifts world cells
  const bandLat = Math.round(centerLat * 5) / 5;
  const bandCosLat = Math.max(0.15, Math.cos((bandLat * Math.PI) / 180));
  const degLatPerCell = CELL_SIZE_M / METERS_PER_DEG_LAT;
  const degLonPerCell = CELL_SIZE_M / (METERS_PER_DEG_LAT * bandCosLat);

  const centerI = Math.round(centerLon / degLonPerCell);
  const centerJ = Math.round(centerLat / degLatPerCell);

  const halfRadius = Math.max(radiusMeters, elevation.halfExtent);
  const cellSpan = Math.ceil(halfRadius / CELL_SIZE_M) + 1;

  // Continuous horizontal river/canal line spanning the visible area when river passes nearby
  const riverBandCenterLat = Math.round(centerLat * 80) / 80 + 0.0014;
  const minGeoBounds = localMetersToLatLon(-halfRadius, halfRadius, centerLat, centerLon);
  const maxGeoBounds = localMetersToLatLon(halfRadius, -halfRadius, centerLat, centerLon);
  const hasRiverInView =
    riverBandCenterLat >= minGeoBounds.lat - 0.003 && riverBandCenterLat <= maxGeoBounds.lat + 0.003;

  const riverPolyline: [number, number][] = [];
  if (hasRiverInView) {
    const steps = 22;
    for (let s = 0; s <= steps; s++) {
      const lon = minGeoBounds.lon + (s / steps) * (maxGeoBounds.lon - minGeoBounds.lon);
      const rLat = sampleRiverSouthDeg(lon, riverBandCenterLat);
      const [rx, rz] = latLonToLocalMeters(rLat, lon, centerLat, centerLon);
      if (elevation.isCoastal && elevation.sampleRawElevation(rx, rz) <= 0.15) continue;
      riverPolyline.push([rx, rz]);
    }
    if (riverPolyline.length >= 2) {
      waterways.push({ points: riverPolyline, width: 15 });
    }
  }

  const riverZAtX = (xEast: number): number | null => {
    if (!hasRiverInView) return null;
    const { lon } = localMetersToLatLon(xEast, 0, centerLat, centerLon);
    const rLat = sampleRiverSouthDeg(lon, riverBandCenterLat);
    const [, rz] = latLonToLocalMeters(rLat, lon, centerLat, centerLon);
    return rz;
  };

  const addRoadWithRiverBridge = (
    p0: [number, number],
    p1: [number, number],
    tier: RoadTier,
    width: number,
  ) => {
    // Skip roads submerged deep in sea
    const mx = (p0[0] + p1[0]) * 0.5;
    const mz = (p0[1] + p1[1]) * 0.5;
    if (elevation.isCoastal && elevation.sampleRawElevation(mx, mz) <= 0.25) return;

    const rz = riverZAtX(mx);
    const isNS = Math.abs(p1[1] - p0[1]) > Math.abs(p1[0] - p0[0]);
    if (isNS && rz !== null && ((p0[1] < rz && p1[1] > rz) || (p1[1] < rz && p0[1] > rz))) {
      const zMin = Math.min(p0[1], p1[1]);
      const zMax = Math.max(p0[1], p1[1]);
      const bridgeHalf = 22;
      const b0 = Math.max(zMin, rz - bridgeHalf);
      const b1 = Math.min(zMax, rz + bridgeHalf);
      if (b0 - zMin > 6) roads.push({ points: [[mx, zMin], [mx, b0]], tier, width, isBridge: false });
      roads.push({ points: [[mx, b0], [mx, b1]], tier, width, isBridge: true });
      if (zMax - b1 > 6) roads.push({ points: [[mx, b1], [mx, zMax]], tier, width, isBridge: false });
      return;
    }

    roads.push({ points: [p0, p1], tier, width, isBridge: false });
  };

  // Generate each coordinate-locked 300m x 300m cell covering the visible region
  for (let cj = centerJ - cellSpan; cj <= centerJ + cellSpan; cj++) {
    for (let ci = centerI - cellSpan; ci <= centerI + cellSpan; ci++) {
      const cellLat = cj * degLatPerCell;
      const cellLon = ci * degLonPerCell;
      const [cx, cz] = latLonToLocalMeters(cellLat, cellLon, centerLat, centerLon);

      if (Math.abs(cx) > halfRadius + CELL_SIZE_M * 0.7 || Math.abs(cz) > halfRadius + CELL_SIZE_M * 0.7) {
        continue;
      }

      const rng = createRng(hashInt2D(ci, cj, 71));
      const halfC = CELL_SIZE_M * 0.5;
      const centerElev = elevation.sampleRawElevation(cx, cz);

      // Coastal beach / sea handling locked to true Terrarium/procedural shoreline
      const isDeepWaterCell = elevation.isCoastal && centerElev <= 0.12;
      if (isDeepWaterCell) {
        // Beachfront margin if adjacent land is slightly higher
        const eastElev = elevation.sampleRawElevation(cx + 85, cz);
        if (eastElev > 0.25) {
          polygons.push({ points: makeRectPoly(cx + 55, cz, 85, CELL_SIZE_M, 0), kind: 'beach' });
        }
        continue;
      }

      if (elevation.isCoastal && centerElev <= 1.2) {
        polygons.push({ points: makeRectPoly(cx - 40, cz, 90, CELL_SIZE_M, 0), kind: 'beach' });
      }

      // Deterministic edge-aligned major/secondary roads so adjacent cells connect seamlessly
      const hasMajorNS = ((ci % 3) + 3) % 3 === 0;
      const hasMajorEW = ((cj % 3) + 3) % 3 === 0;
      const nsOffset = (unitFloat2D(ci, 0, 11) - 0.5) * 44;
      const ewOffset = (unitFloat2D(0, cj, 23) - 0.5) * 44;
      const roadX = cx + nsOffset;
      const roadZ = cz + ewOffset;

      const nsTier: RoadTier = hasMajorNS ? 'highway' : 'secondary';
      const nsWidth = hasMajorNS ? 10.2 : 6.6;
      const ewTier: RoadTier = hasMajorEW ? 'highway' : 'secondary';
      const ewWidth = hasMajorEW ? 10.2 : 6.6;

      addRoadWithRiverBridge([roadX, cz - halfC], [roadX, cz + halfC], nsTier, nsWidth);
      addRoadWithRiverBridge([cx - halfC, roadZ], [cx + halfC, roadZ], ewTier, ewWidth);

      // Cell-unique interior local streets & footpaths
      const subLaneOffset = (rng() - 0.5) * 70 + (rng() > 0.5 ? 72 : -72);
      if (rng() > 0.25) {
        addRoadWithRiverBridge(
          [cx - halfC + 10, cz + subLaneOffset],
          [cx + halfC - 10, cz + subLaneOffset],
          'local',
          4.4,
        );
      }
      const crossLaneX = cx + (rng() > 0.5 ? 74 : -74) + (rng() - 0.5) * 26;
      if (rng() > 0.3) {
        addRoadWithRiverBridge([crossLaneX, cz - halfC + 12], [crossLaneX, cz + halfC - 12], 'local', 4.4);
      }

      // Coordinate-unique land-use character per cell (park, farmland, forest, grass, urban)
      const zoneRoll = rng();
      let cellKind: LandSurfaceKind = 'urban';
      if (zoneRoll < 0.16) cellKind = 'park';
      else if (zoneRoll < 0.32) cellKind = 'farmland';
      else if (zoneRoll < 0.44) cellKind = 'forest';
      else if (zoneRoll < 0.56) cellKind = 'grass';

      if (cellKind !== 'urban') {
        polygons.push({
          points: makeRectPoly(cx + (rng() - 0.5) * 30, cz + (rng() - 0.5) * 30, 130 + rng() * 60, 120 + rng() * 60, (rng() - 0.5) * 0.2),
          kind: cellKind,
        });
      }

      if (cellKind === 'park') {
        roads.push({
          points: [
            [cx - 48, cz - 36],
            [cx, cz + 8],
            [cx + 52, cz + 42],
          ],
          tier: 'footpath',
          width: 2.1,
          isBridge: false,
        });
        for (let t = 0; t < 12; t++) {
          treePoints.push([cx + (rng() - 0.5) * 140, cz + (rng() - 0.5) * 140]);
        }
      }

      // Check river proximity before placing structures
      const nearRiver = (x: number, z: number): boolean => {
        const rz = riverZAtX(x);
        return rz !== null && Math.abs(z - rz) < 22;
      };

      const nearCellRoad = (x: number, z: number): boolean => {
        if (Math.abs(x - roadX) < nsWidth * 0.65 + 7) return true;
        if (Math.abs(z - roadZ) < ewWidth * 0.65 + 7) return true;
        if (Math.abs(z - (cz + subLaneOffset)) < 8) return true;
        if (Math.abs(x - crossLaneX) < 8) return true;
        return false;
      };

      // Place varied sub-plots inside the cell's 4 quadrants
      const quadOffsets: [number, number][] = [
        [-68, -68],
        [68, -68],
        [-68, 68],
        [68, 68],
      ];

      // Occasional unique landmark in coordinate cells (~1 per few blocks, never duplicated identically!)
      const landmarkRoll = hashInt2D(ci, cj, 307) % 19;
      let cellLandmark: BuildingKind | null = null;
      if (landmarkRoll === 0) cellLandmark = 'mosque';
      else if (landmarkRoll === 2) cellLandmark = region.climate === 'tropical-kerala' ? 'temple' : 'church';
      else if (landmarkRoll === 5) cellLandmark = 'school';
      else if (landmarkRoll === 8) cellLandmark = 'hospital';
      else if (landmarkRoll === 11) cellLandmark = 'warehouse';
      else if (landmarkRoll === 14) cellLandmark = 'monument';
      else if (landmarkRoll === 16) cellLandmark = region.climate === 'tropical-kerala' ? 'mosque' : 'temple';

      quadOffsets.forEach(([qx, qz], qIdx) => {
        // Leave parks/forests sparser
        if ((cellKind === 'park' || cellKind === 'forest') && qIdx > 0 && rng() > 0.35) return;

        // Place unique landmark in quadrant 0 if chosen
        if (cellLandmark && qIdx === 0) {
          const lx = cx + qx + (rng() - 0.5) * 18;
          const lz = cz + qz + (rng() - 0.5) * 18;
          const elev = elevation.sampleRawElevation(lx, lz);
          if ((!elevation.isCoastal || elev > 1.0) && !nearRiver(lx, lz) && !nearCellRoad(lx, lz)) {
            const lw = cellLandmark === 'school' || cellLandmark === 'warehouse' ? 28 : 17;
            const ld = cellLandmark === 'hospital' || cellLandmark === 'church' ? 21 : 15;
            const lh = resolveBuildingHeight(cellLandmark, {}).height;
            buildings.push({
              points: cellLandmark === 'school' ? makeLPoly(lx, lz, lw, ld, 0.04) : makeRectPoly(lx, lz, lw, ld, (rng() - 0.5) * 0.1),
              height: lh,
              levels: Math.max(1, Math.round(lh / 3.1)),
              kind: cellLandmark,
              roofStyle: resolveRoofStyle(cellLandmark, region.residentialRoof),
              colorIndex: Math.floor(rng() * region.wallPalette.length),
            });
            return;
          }
        }

        // Fill quadrant with varied houses, shops & apartments
        for (let bx = -30; bx <= 30; bx += 30) {
          for (let bz = -28; bz <= 28; bz += 28) {
            if (rng() > 0.72) continue;
            const px = cx + qx + bx + (rng() - 0.5) * 10;
            const pz = cz + qz + bz + (rng() - 0.5) * 10;

            if (elevation.isCoastal && elevation.sampleRawElevation(px, pz) <= 1.0) continue;
            if (nearRiver(px, pz) || nearCellRoad(px, pz)) continue;

            const isNearHighway = hasMajorNS && Math.abs(px - roadX) < 32;
            const roll = rng();
            const kind: BuildingKind =
              isNearHighway && roll > 0.45
                ? roll > 0.8
                  ? 'apartments'
                  : 'commercial'
                : roll > 0.88
                  ? 'apartments'
                  : 'house';

            const w = kind === 'apartments' ? 14 + rng() * 6 : 9 + rng() * 5.5;
            const d = kind === 'apartments' ? 12 + rng() * 5 : 8 + rng() * 4.5;
            const h =
              kind === 'apartments'
                ? 11.5 + rng() * 9.5
                : kind === 'commercial'
                  ? 6.5 + rng() * 4.5
                  : 4.0 + rng() * 2.2;

            buildings.push({
              points: kind === 'house' && rng() > 0.68 ? makeLPoly(px, pz, w, d, (rng() - 0.5) * 0.18) : makeRectPoly(px, pz, w, d, (rng() - 0.5) * 0.16),
              height: h,
              levels: Math.max(1, Math.round(h / 3.1)),
              kind,
              roofStyle: resolveRoofStyle(kind, region.residentialRoof),
              colorIndex: Math.floor(rng() * region.wallPalette.length),
            });
          }
        }
      });

      // Tree hints along rural/coastal parcels
      if (cellKind === 'farmland' || cellKind === 'forest' || (elevation.isCoastal && centerElev <= 2.2)) {
        for (let t = 0; t < 10; t++) {
          treePoints.push([cx + (rng() - 0.5) * 240, cz + (rng() - 0.5) * 240]);
        }
      }
    }
  }

  return {
    centerLat,
    centerLon,
    radiusMeters: halfRadius,
    polygons,
    waterways,
    roads,
    buildings,
    treePoints,
    source: 'procedural',
    sourceMirror: 'Coordinate Procedural 3D',
  };
}

export async function fetchOsmStreetData(
  centerLat: number,
  centerLon: number,
  radiusMeters: number,
  region: RegionProfile,
  elevation: ElevationField,
  forceOffline = false,
  onStatus?: (message: string) => void,
): Promise<StreetWorldData> {
  if (forceOffline || !navigator.onLine) {
    onStatus?.('Generating offline coordinate 3D world...');
    return generateProceduralStreetWorld(centerLat, centerLon, radiusMeters, region, elevation);
  }

  const key = cacheKey(centerLat, centerLon);
  const cached = liveOsmCache.get(key);
  if (cached) {
    onStatus?.(`Loaded cached live OSM (${cached.sourceMirror || 'Overpass'})`);
    return cached;
  }

  // Tighter ~450m bbox for Overpass speed, full terrain extent for rendering
  const queryRadius = Math.min(radiusMeters, 460);
  const sw = localMetersToLatLon(-queryRadius, queryRadius, centerLat, centerLon);
  const ne = localMetersToLatLon(queryRadius, -queryRadius, centerLat, centerLon);
  const south = sw.lat.toFixed(6);
  const west = sw.lon.toFixed(6);
  const north = ne.lat.toFixed(6);
  const east = ne.lon.toFixed(6);

  const query = `[out:json][timeout:14][bbox:${south},${west},${north},${east}];(way["building"];way["amenity"="place_of_worship"];way["historic"];way["highway"];way["natural"];way["waterway"];way["landuse"];way["leisure"];relation["building"];relation["natural"="water"];node["natural"="tree"];);out body;>;out skel qt;`;

  for (let idx = 0; idx < OVERPASS_MIRRORS.length; idx++) {
    const mirror = OVERPASS_MIRRORS[idx];
    onStatus?.(`Querying ${mirror.name} (${idx + 1}/${OVERPASS_MIRRORS.length})...`);

    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 9500);

    try {
      const response = await fetch(mirror.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
          Accept: '*/*',
        },
        body: `data=${encodeURIComponent(query)}`,
        signal: controller.signal,
      });

      clearTimeout(timer);
      if (!response.ok) continue;

      const text = await response.text();
      if (!text.trim().startsWith('{')) continue;

      const json = JSON.parse(text) as { elements?: OverpassElement[] };
      const elements = json.elements || [];
      if (elements.length < 3) continue;

      const parsed = parseOverpassJson(elements, centerLat, centerLon, radiusMeters, region, mirror.name);
      if (parsed.roads.length + parsed.buildings.length + parsed.waterways.length >= 2) {
        liveOsmCache.set(key, parsed);
        return parsed;
      }
    } catch {
      clearTimeout(timer);
    }
  }

  // Fallback to official CORS-enabled OpenStreetMap v0.6 Map JSON API (smaller ~330m bbox)
  onStatus?.('Trying official OpenStreetMap API...');
  const osmController = new AbortController();
  const osmTimer = window.setTimeout(() => osmController.abort(), 9500);
  try {
    const osmSw = localMetersToLatLon(-330, 330, centerLat, centerLon);
    const osmNe = localMetersToLatLon(330, -330, centerLat, centerLon);
    const bboxUrl = `https://api.openstreetmap.org/api/0.6/map.json?bbox=${osmSw.lon.toFixed(6)},${osmSw.lat.toFixed(6)},${osmNe.lon.toFixed(6)},${osmNe.lat.toFixed(6)}`;
    const res = await fetch(bboxUrl, {
      headers: { Accept: 'application/json' },
      signal: osmController.signal,
    });
    clearTimeout(osmTimer);
    if (res.ok) {
      const json = (await res.json()) as { elements?: OverpassElement[] };
      const elements = json.elements || [];
      const parsed = parseOverpassJson(elements, centerLat, centerLon, radiusMeters, region, 'api.openstreetmap.org');
      if (parsed.roads.length + parsed.buildings.length >= 2) {
        liveOsmCache.set(key, parsed);
        return parsed;
      }
    }
  } catch {
    clearTimeout(osmTimer);
  }

  // Seamless coordinate-seeded procedural fallback (do NOT cache in liveOsmCache)
  onStatus?.('Live OSM busy — switched to procedural 3D world');
  return generateProceduralStreetWorld(centerLat, centerLon, radiusMeters, region, elevation);
}
