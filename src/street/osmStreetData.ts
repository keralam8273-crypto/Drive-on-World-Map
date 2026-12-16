import { ElevationField, latLonToLocalMeters, localMetersToLatLon } from './elevationProvider';
import {
  readCachedOsmJson,
  registerCacheResetListener,
  writeCachedOsmJson,
} from './offlineCache';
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
  | 'office'
  | 'airport'
  | 'yard'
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

export interface StreetAeroway {
  kind: 'runway' | 'taxiway' | 'apron';
  points: [number, number][];
  width: number;
  isClosed: boolean;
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
  name?: string;
  isCivicCompound?: boolean;
  nearRoadEdge?: boolean;
}

export interface StreetPlaceSign {
  name: string;
  localName?: string;
  x: number;
  z: number;
  isPanchayat: boolean;
}

export interface DriveAheadHint {
  localX: number;
  localZ: number;
  heading: number;
  active: boolean;
}

export interface StreetWorldData {
  centerLat: number;
  centerLon: number;
  radiusMeters: number;
  polygons: StreetPolygon[];
  waterways: StreetWaterway[];
  aeroways: StreetAeroway[];
  roads: StreetRoad[];
  buildings: StreetBuilding[];
  places: StreetPlaceSign[];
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
const reversePlaceCache = new Map<string, StreetPlaceSign | null>();

registerCacheResetListener(() => {
  liveOsmCache.clear();
  reversePlaceCache.clear();
});

function cacheKey(lat: number, lon: number): string {
  return `${Math.round(lat * 360)}:${Math.round(lon * 360)}`;
}

function pickDisplayName(tags?: Record<string, string>, preferLocal = false): string | undefined {
  if (!tags) return undefined;
  const candidates = preferLocal
    ? [tags['name:ml'], tags.name, tags['name:en'], tags.official_name, tags.short_name, tags.brand]
    : [tags.name, tags['name:en'], tags['name:ml'], tags.official_name, tags.short_name, tags.brand];
  for (const c of candidates) {
    const trimmed = c?.trim();
    if (trimmed) return trimmed;
  }
  return undefined;
}

function classifyBuildingKind(tags: Record<string, string>): BuildingKind {
  const b = (tags.building || '').toLowerCase();
  const amenity = (tags.amenity || '').toLowerCase();
  const religion = (tags.religion || '').toLowerCase();
  const historic = (tags.historic || '').toLowerCase();
  const tourism = (tags.tourism || '').toLowerCase();
  const nameBlob = [
    tags.name,
    tags['name:en'],
    tags['name:ml'],
    tags.alt_name,
    tags.short_name,
    tags.official_name,
    tags.brand,
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();

  // Explicit church tags or keywords first (to avoid misclassifying "St. Mary's Palli" as mosque)
  const hasChurchWord =
    /\b(church|chapel|cathedral|basilica|parish|st\.|saint|marthoma|jacobite|orthodox|catholic|csi)\b/i.test(
      nameBlob,
    ) || /ചർച്ച്|മാർത്തോമ്മാ|സെന്റ്/.test(nameBlob);

  if (
    b === 'church' ||
    b === 'cathedral' ||
    b === 'chapel' ||
    (amenity === 'place_of_worship' && religion === 'christian') ||
    hasChurchWord
  ) {
    return 'church';
  }

  // Mosque tags & local keywords (Masjid, Mosque, Juma, Palli, Madrassa masjid, Malayalam)
  const hasMosqueWord =
    /\b(mosque|masjid|musjid|juma|jumma|jamaat|dargah|makkam|islamic\s+cent(er|re)|palli)\b/i.test(nameBlob) ||
    /പള്ളി|മസ്ജിദ്|ജുമാ/.test(nameBlob);

  if (
    b === 'mosque' ||
    (amenity === 'place_of_worship' && religion === 'muslim') ||
    hasMosqueWord
  ) {
    return 'mosque';
  }

  // Hindu / Buddhist / regional temple tags & keywords
  const hasTempleWord =
    /\b(temple|ambalam|kshetram|kshethram|kavu|devalayam|bhagavathi|ayyappa|shiva|vishnu|krishna|ganapathi|murugan|devi|subramanya|kovil|mandir|shrine)\b/i.test(
      nameBlob,
    ) || /ക്ഷേത്രം|അമ്പലം|കാവ്|ദേവാലയം/.test(nameBlob);

  if (
    b === 'temple' ||
    b === 'shrine' ||
    (amenity === 'place_of_worship' && (religion === 'hindu' || religion === 'buddhist')) ||
    hasTempleWord
  ) {
    return 'temple';
  }

  if (amenity === 'place_of_worship' || b === 'place_of_worship') {
    return 'temple';
  }

  // Schools, madrasas, colleges, anganwadis
  const hasSchoolWord =
    /\b(school|vidyalaya|vidyalayam|madrasa|madrassa|college|academy|university|kindergarten|anganwadi|alp\s*s|aups|glps|gups|ghss|hss)\b/i.test(
      nameBlob,
    ) || /സ്കൂൾ|വിദ്യാലയം|മദ്രസ|അംഗൻവാടി|കോളേജ്/.test(nameBlob);

  if (
    b === 'school' ||
    b === 'university' ||
    b === 'college' ||
    b === 'kindergarten' ||
    amenity === 'school' ||
    amenity === 'college' ||
    amenity === 'university' ||
    amenity === 'kindergarten' ||
    hasSchoolWord
  ) {
    return 'school';
  }

  // Hospitals & clinics
  const hasHospitalWord =
    /\b(hospital|clinic|medical|dispensary|health\s*cent(er|re)|pharma|pharmacy|ayurveda|dental)\b/i.test(nameBlob) ||
    /ആശുപത്രി|ക്ലിനിക്ക്|മെഡിക്കൽ/.test(nameBlob);

  if (
    b === 'hospital' ||
    b === 'clinic' ||
    amenity === 'hospital' ||
    amenity === 'clinic' ||
    amenity === 'doctors' ||
    amenity === 'pharmacy' ||
    hasHospitalWord
  ) {
    return 'hospital';
  }

  // Airports & Terminals
  const aeroway = (tags.aeroway || '').toLowerCase();
  if (
    aeroway === 'terminal' ||
    aeroway === 'hangar' ||
    aeroway === 'tower' ||
    aeroway === 'control_tower' ||
    b === 'airport' ||
    /\b(airport|aerodrome|airfield|terminal)\b/i.test(nameBlob)
  ) {
    return 'airport';
  }

  // City yards, bus depots, municipal/transport yards
  if (
    amenity === 'bus_station' ||
    b === 'depot' ||
    b === 'transportation' ||
    tags.landuse === 'depot' ||
    /\b(depot|yard|ksrtc|municipal\s*yard|corporation\s*yard|city\s*yard|transport\s*yard|service\s*yard|container\s*yard|bus\s*stand)\b/i.test(
      nameBlob,
    ) ||
    /ഡിപ്പോ|യാർഡ്|ബസ്\s*സ്റ്റാൻഡ്/.test(nameBlob)
  ) {
    return 'yard';
  }

  if (
    b === 'warehouse' ||
    b === 'industrial' ||
    b === 'hangar' ||
    b === 'shed' ||
    /\b(warehouse|godown|factory|mill)\b/i.test(nameBlob)
  ) {
    return 'warehouse';
  }

  if (
    historic === 'monument' ||
    historic === 'memorial' ||
    historic === 'castle' ||
    tourism === 'attraction' ||
    tourism === 'museum' ||
    /\b(monument|memorial|lighthouse|fort|palace|museum)\b/i.test(nameBlob)
  ) {
    return 'monument';
  }

  const levels = parseFloat(tags['building:levels'] || '0');
  if (b === 'apartments' || b === 'dormitory' || levels >= 4) return 'apartments';

  // Offices, civic / panchayat / government buildings
  const hasOfficeWord =
    /\b(panchayat|municipality|corporation|townhall|secretariat|collectorate|taluk|village\s*office|post\s*office|police|office|akshaya|krishi\s*bhavan)\b/i.test(
      nameBlob,
    ) || /പഞ്ചായത്ത്|മുനിസിപ്പാലിറ്റി|കോർപ്പറേഷൻ|ഓഫീസ്|ഭവന/.test(nameBlob);

  if (
    b === 'office' ||
    b === 'public' ||
    b === 'civic' ||
    b === 'government' ||
    !!tags.office ||
    amenity === 'townhall' ||
    amenity === 'courthouse' ||
    amenity === 'police' ||
    amenity === 'post_office' ||
    amenity === 'public_building' ||
    amenity === 'community_centre' ||
    hasOfficeWord
  ) {
    return 'office';
  }

  const hasCommercialWord =
    /\b(shop|store|ration|ration\s*shop|fair\s*price|supplyco|maveli|neethi|provision|grocery|hardware|medicals|electronics|bakery|tea\s*shop|supermarket|market|mall|bank|hotel|restaurant|cafe|traders|textiles|jewellers)\b/i.test(
      nameBlob,
    ) || /സ്റ്റോർ|ഷോപ്പ്|റേഷൻ|ബേക്കറി|ഹോട്ടൽ|മെഡിക്കൽ|സപ്ലൈകോ|മാവേലി/.test(nameBlob);

  if (
    b === 'commercial' ||
    b === 'retail' ||
    b === 'kiosk' ||
    b === 'supermarket' ||
    !!tags.shop ||
    amenity === 'bank' ||
    amenity === 'restaurant' ||
    amenity === 'cafe' ||
    amenity === 'fuel' ||
    hasCommercialWord
  ) {
    return 'commercial';
  }

  return 'house';
}

function isCivicCompoundTag(kind: BuildingKind, tags?: Record<string, string>, name?: string): boolean {
  if (kind === 'mosque' || kind === 'temple' || kind === 'church' || kind === 'school' || kind === 'hospital') {
    return true;
  }
  if (kind === 'office') {
    const blob = `${tags?.amenity || ''} ${tags?.building || ''} ${tags?.office || ''} ${name || ''}`.toLowerCase();
    return /panchayat|municipality|corporation|townhall|civic|public|government|collectorate|taluk|police|court|പഞ്ചായത്ത്|മുനിസിപ്പാലിറ്റി|കോർപ്പറേഷൻ/.test(
      blob,
    );
  }
  return false;
}

function resolveBuildingHeight(
  kind: BuildingKind,
  tags: Record<string, string>,
  id = 0,
): { height: number; levels: number } {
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

  // Whenever floor count is unknown, strictly default to 1–2 floors only
  const seed = Math.abs(id);
  switch (kind) {
    case 'commercial':
    case 'office': {
      const levels = (seed % 2) + 1;
      return levels === 1 ? { height: 3.9, levels: 1 } : { height: 6.5, levels: 2 };
    }
    case 'airport':
      return { height: 7.4, levels: 2 };
    case 'yard':
    case 'warehouse':
      return { height: 5.5, levels: 1 };
    case 'apartments':
    case 'hospital':
    case 'school':
      return { height: 6.5, levels: 2 };
    case 'mosque':
      return { height: 6.6, levels: 2 };
    case 'temple':
      return { height: 6.2, levels: 2 };
    case 'church':
      return { height: 6.8, levels: 2 };
    case 'monument':
      return { height: 6.5, levels: 1 };
    default: {
      const levels = seed % 4 === 0 ? 2 : 1;
      return levels === 2 ? { height: 6.1, levels: 2 } : { height: 3.8, levels: 1 };
    }
  }
}

function resolveRoofStyle(kind: BuildingKind, residentialRoof: ResidentialRoofStyle): RoofStyle {
  switch (kind) {
    case 'house':
    case 'school':
      return residentialRoof;
    case 'commercial':
    case 'office':
      return residentialRoof === 'sloped-terracotta' ? 'sloped-terracotta' : 'flat';
    case 'warehouse':
    case 'yard':
    case 'airport':
      return 'industrial';
    case 'apartments':
    case 'hospital':
      return 'flat';
    case 'church':
      return 'steep-slate';
    default:
      return residentialRoof;
  }
}

function pointInPolygon(x: number, z: number, pts: [number, number][]): boolean {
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

function polygonCentroid(pts: [number, number][]): [number, number] {
  let cx = 0;
  let cz = 0;
  for (const [x, z] of pts) {
    cx += x;
    cz += z;
  }
  const n = pts.length || 1;
  return [cx / n, cz / n];
}

function nearestRoadSegmentDistance(
  x: number,
  z: number,
  roads: StreetRoad[],
): { dist: number; edgeDist: number; rx: number; rz: number } {
  let bestDist = Infinity;
  let bestEdgeDist = Infinity;
  let bestRx = x;
  let bestRz = z;
  for (const r of roads) {
    if (r.tier === 'footpath' || r.points.length < 2) continue;
    for (let i = 1; i < r.points.length; i++) {
      const [x0, z0] = r.points[i - 1];
      const [x1, z1] = r.points[i];
      const dx = x1 - x0;
      const dz = z1 - z0;
      const lenSq = dx * dx + dz * dz || 1;
      const t = Math.max(0, Math.min(1, ((x - x0) * dx + (z - z0) * dz) / lenSq));
      const px = x0 + t * dx;
      const pz = z0 + t * dz;
      const d = Math.hypot(x - px, z - pz);
      const edgeD = Math.max(0, d - r.width * 0.5);
      if (edgeD < bestEdgeDist) {
        bestDist = d;
        bestEdgeDist = edgeD;
        bestRx = px;
        bestRz = pz;
      }
    }
  }
  return { dist: bestDist, edgeDist: bestEdgeDist, rx: bestRx, rz: bestRz };
}

function adjustRoadsideOfficesAndFlags(buildings: StreetBuilding[], roads: StreetRoad[]): void {
  if (roads.length === 0) return;
  for (const b of buildings) {
    if (b.points.length < 3) continue;
    const [cx, cz] = polygonCentroid(b.points);
    let maxR = 0;
    for (const [px, pz] of b.points) {
      const r = Math.hypot(px - cx, pz - cz);
      if (r > maxR) maxR = r;
    }
    const nearest = nearestRoadSegmentDistance(cx, cz, roads);
    const roadEdgeClearance = nearest.edgeDist - maxR;
    b.nearRoadEdge = roadEdgeClearance < 4.2;

    // Set roadside non-civic offices back slightly from the road edge so no front wall blocks traffic
    if (b.kind === 'office' && !b.isCivicCompound && b.nearRoadEdge && nearest.dist > 0.2) {
      const awayX = (cx - nearest.rx) / nearest.dist;
      const awayZ = (cz - nearest.rz) / nearest.dist;
      const shift = Math.max(1.5, Math.min(3.0, 4.0 - Math.max(0, roadEdgeClearance)));
      b.points = b.points.map(([px, pz]) => [px + awayX * shift, pz + awayZ * shift]);
    }
  }
}

function pushWayFeatures(
  pts: [number, number][],
  tags: Record<string, string>,
  id: number,
  region: RegionProfile,
  polygons: StreetPolygon[],
  waterways: StreetWaterway[],
  aeroways: StreetAeroway[],
  roads: StreetRoad[],
  buildings: StreetBuilding[],
  places: StreetPlaceSign[],
) {
  const isClosed =
    pts.length >= 3 && Math.hypot(pts[0][0] - pts[pts.length - 1][0], pts[0][1] - pts[pts.length - 1][1]) < 4;

  // Airport runways, taxiways, aprons
  if (tags.aeroway === 'runway' || tags.aeroway === 'taxiway' || tags.aeroway === 'apron') {
    aeroways.push({
      kind: tags.aeroway as 'runway' | 'taxiway' | 'apron',
      points: pts,
      width: tags.aeroway === 'runway' ? 32 : tags.aeroway === 'taxiway' ? 14 : 24,
      isClosed: isClosed || tags.aeroway === 'apron',
    });
    return;
  }

  if (
    tags.building ||
    (isClosed &&
      (tags.amenity === 'place_of_worship' ||
        tags.amenity === 'school' ||
        tags.amenity === 'college' ||
        tags.amenity === 'hospital' ||
        tags.amenity === 'clinic' ||
        tags.amenity === 'bus_station' ||
        tags.aeroway === 'terminal' ||
        tags.aeroway === 'hangar' ||
        tags.historic === 'monument' ||
        !!tags.shop ||
        !!tags.office))
  ) {
    if (pts.length >= 3) {
      const kind = classifyBuildingKind(tags);
      const { height, levels } = resolveBuildingHeight(kind, tags, id);
      const name = pickDisplayName(tags, false);
      buildings.push({
        points: pts,
        height,
        levels,
        kind,
        roofStyle: resolveRoofStyle(kind, region.residentialRoof),
        colorIndex: Math.abs(id) % region.wallPalette.length,
        name,
        isCivicCompound: isCivicCompoundTag(kind, tags, name),
      });
    }
    return;
  }

  if (tags.place && pts.length >= 1) {
    const placeName = pickDisplayName(tags, region.climate === 'tropical-kerala');
    if (placeName) {
      const [cx, cz] = polygonCentroid(pts);
      places.push({
        name: placeName,
        localName: tags['name:ml'] || undefined,
        x: cx,
        z: cz,
        isPanchayat: /panchayat|municipality|പഞ്ചായത്ത്/i.test(placeName) || tags.place === 'village',
      });
    }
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
    else if (
      tags.natural === 'water' ||
      tags.natural === 'wetland' ||
      tags.waterway === 'riverbank' ||
      tags.landuse === 'reservoir' ||
      tags.landuse === 'basin' ||
      !!tags.water
    ) kind = 'water';
    else if (tags.leisure === 'park' || tags.leisure === 'garden' || tags.leisure === 'playground') kind = 'park';
    else if (tags.landuse === 'grass' || tags.landuse === 'meadow' || tags.natural === 'grassland' || tags.leisure === 'pitch') kind = 'grass';
    else if (tags.landuse === 'farmland' || tags.landuse === 'orchard' || tags.landuse === 'plantation') kind = 'farmland';
    else if (tags.landuse === 'forest' || tags.natural === 'wood') kind = 'forest';
    else if (tags.natural === 'rock' || tags.natural === 'bare_rock') kind = 'rock';
    else if (['residential', 'commercial', 'retail', 'industrial', 'depot', 'railway'].includes(tags.landuse || '')) {
    if (tags.landuse === 'depot') {
      buildings.push({
        points: pts,
        height: 5.5,
        levels: 1,
        kind: 'yard',
        roofStyle: 'industrial',
        colorIndex: Math.abs(id) % region.wallPalette.length,
        name: pickDisplayName(tags, false) || 'City Yard',
        isCivicCompound: true,
      });
    } else {
      kind = 'urban';
    }
  }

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
  const aeroways: StreetAeroway[] = [];
  const roads: StreetRoad[] = [];
  const buildings: StreetBuilding[] = [];
  const places: StreetPlaceSign[] = [];
  const treePoints: [number, number][] = [];
  const landmarkNodes: { x: number; z: number; tags: Record<string, string>; id: number }[] = [];

  for (const el of elements) {
    if (el.type === 'node' && el.lat !== undefined && el.lon !== undefined && el.tags) {
      const [nx, nz] = latLonToLocalMeters(el.lat, el.lon, centerLat, centerLon);
      if (el.tags.natural === 'tree') {
        treePoints.push([nx, nz]);
        continue;
      }

      if (el.tags.place && ['village', 'hamlet', 'town', 'suburb', 'neighbourhood', 'locality', 'quarter', 'city'].includes(el.tags.place)) {
        const placeName = pickDisplayName(el.tags, region.climate === 'tropical-kerala');
        if (placeName) {
          places.push({
            name: placeName,
            localName: el.tags['name:ml'] || undefined,
            x: nx,
            z: nz,
            isPanchayat:
              el.tags.place === 'village' ||
              el.tags.place === 'town' ||
              /panchayat|municipality|പഞ്ചായത്ത്/i.test(placeName),
          });
        }
        continue;
      }

      if (
        el.tags.amenity ||
        el.tags.shop ||
        el.tags.office ||
        el.tags.aeroway ||
        el.tags.historic ||
        el.tags.tourism ||
        el.tags.name
      ) {
        const kind = classifyBuildingKind(el.tags);
        if (
          kind !== 'house' ||
          !!el.tags.shop ||
          !!el.tags.office ||
          !!el.tags.amenity ||
          !!el.tags.aeroway ||
          !!el.tags.historic
        ) {
          landmarkNodes.push({ x: nx, z: nz, tags: el.tags, id: el.id });
        }
      }
      continue;
    }

    if (el.type === 'way' && el.nodes && el.tags && el.nodes.length >= 2) {
      const pts: [number, number][] = [];
      for (const nid of el.nodes) {
        const pt = nodes.get(nid);
        if (pt) pts.push(pt);
      }
      if (pts.length >= 2) {
        pushWayFeatures(pts, el.tags, el.id, region, polygons, waterways, aeroways, roads, buildings, places);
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
          pushWayFeatures(pts, el.tags, el.id, region, polygons, waterways, aeroways, roads, buildings, places);
        }
      }
    }
  }

  const buildingCentroids = buildings.map((b) => polygonCentroid(b.points));

  for (const ln of landmarkNodes) {
    const nodeKind = classifyBuildingKind(ln.tags);
    const nodeName = pickDisplayName(ln.tags, false);
    const { height: nodeH, levels: nodeLevels } = resolveBuildingHeight(nodeKind, ln.tags, ln.id);
    const civic = isCivicCompoundTag(nodeKind, ln.tags, nodeName);

    let matchedIdx = -1;
    let bestDist = Infinity;
    for (let i = 0; i < buildings.length; i++) {
      const b = buildings[i];
      if (pointInPolygon(ln.x, ln.z, b.points)) {
        matchedIdx = i;
        break;
      }
      const [cx, cz] = buildingCentroids[i];
      const d = Math.hypot(ln.x - cx, ln.z - cz);
      if (d < 8.5 && d < bestDist) {
        bestDist = d;
        matchedIdx = i;
      }
    }

    if (matchedIdx >= 0) {
      const target = buildings[matchedIdx];
      if (target.kind === 'house' && nodeKind !== 'house') {
        target.kind = nodeKind;
        target.roofStyle = resolveRoofStyle(nodeKind, region.residentialRoof);
        target.isCivicCompound = target.isCivicCompound || civic;
        if (nodeH > target.height) {
          target.height = nodeH;
          target.levels = nodeLevels;
        }
      }
      if (!target.name && nodeName) {
        target.name = nodeName;
      }
    } else if (nodeKind !== 'house' || nodeName) {
      const w =
        nodeKind === 'airport'
          ? 28
          : nodeKind === 'yard' || nodeKind === 'school'
            ? 20
            : nodeKind === 'mosque' || nodeKind === 'temple' || nodeKind === 'church' || nodeKind === 'hospital'
              ? 15
              : 10;
      const d =
        nodeKind === 'airport'
          ? 18
          : nodeKind === 'school' || nodeKind === 'hospital' || nodeKind === 'yard'
            ? 14
            : nodeKind === 'mosque' || nodeKind === 'temple' || nodeKind === 'church'
              ? 13
              : 9;
      buildings.push({
        points: makeRectPoly(ln.x, ln.z, w, d, 0.05),
        height: nodeH,
        levels: nodeLevels,
        kind: nodeKind,
        roofStyle: resolveRoofStyle(nodeKind, region.residentialRoof),
        colorIndex: Math.abs(ln.id) % region.wallPalette.length,
        name: nodeName,
        isCivicCompound: civic,
      });
      buildingCentroids.push([ln.x, ln.z]);
    }
  }

  adjustRoadsideOfficesAndFlags(buildings, roads);

  return {
    centerLat,
    centerLon,
    radiusMeters,
    polygons,
    waterways,
    aeroways,
    roads,
    buildings,
    places,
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

function makeTPoly(cx: number, cz: number, w: number, d: number, angle = 0): [number, number][] {
  const hw = w * 0.5;
  const hd = d * 0.5;
  const sw = w * 0.24;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const raw: [number, number][] = [
    [-hw, -hd],
    [hw, -hd],
    [hw, 0],
    [sw, 0],
    [sw, hd],
    [-sw, hd],
    [-sw, 0],
    [-hw, 0],
  ];
  return raw.map(([lx, lz]) => [cx + lx * cos - lz * sin, cz + lx * sin + lz * cos]);
}

function makeChamferedPoly(cx: number, cz: number, w: number, d: number, angle = 0): [number, number][] {
  const hw = w * 0.5;
  const hd = d * 0.5;
  const c = Math.min(w, d) * 0.22;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const raw: [number, number][] = [
    [-hw + c, -hd],
    [hw - c, -hd],
    [hw, -hd + c],
    [hw, hd - c],
    [hw - c, hd],
    [-hw + c, hd],
    [-hw, hd - c],
    [-hw, -hd + c],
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

function proceduralLandmarkName(kind: BuildingKind, region: RegionProfile, hashVal: number): string | undefined {
  const kerala = region.climate === 'tropical-kerala';
  switch (kind) {
    case 'mosque':
      return kerala ? ['Juma Masjid', 'Kadappuram Masjid', 'Darussalam Palli'][hashVal % 3] : 'Central Mosque';
    case 'temple':
      return kerala ? ['Sree Bhagavathi Kshetram', 'Subramanya Temple', 'Mahadeva Ambalam'][hashVal % 3] : 'Heritage Temple';
    case 'church':
      return kerala ? ["St. Joseph's Church", "St. Mary's Parish", 'Holy Cross Chapel'][hashVal % 3] : 'Parish Church';
    case 'school':
      return kerala ? ['Govt. High School', 'A.L.P. School', 'Hidayathul Islam Madrasa'][hashVal % 3] : 'Public High School';
    case 'hospital':
      return kerala ? ['Primary Health Centre', 'Coastal Medical Clinic'][hashVal % 2] : 'City Medical Clinic';
    case 'office':
      return kerala
        ? ['Grama Panchayat Office', 'Village Office', 'Akshaya Kendra', 'Krishi Bhavan'][hashVal % 4]
        : ['Municipal Office', 'Civic Annex', 'Service Office'][hashVal % 3];
    case 'yard':
      return kerala ? ['Municipal City Yard', 'KSRTC Transport Yard', 'Port Cargo Yard'][hashVal % 3] : 'City Transport Yard';
    case 'airport':
      return kerala ? 'Coastal Airstrip & Terminal' : 'Regional Airport Terminal';
    case 'commercial': {
      const keralaShops = [
        'Ration Shop',
        'Provision & Tea',
        'Maveli Store',
        'Bakery & Coolbar',
        'Janatha Medicals',
        'Hardware Mart',
        undefined,
      ];
      return kerala ? keralaShops[hashVal % keralaShops.length] : hashVal % 3 === 0 ? 'Corner Mart' : undefined;
    }
    case 'monument':
      return 'Town Heritage Memorial';
    default:
      return undefined;
  }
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
  const aeroways: StreetAeroway[] = [];
  const roads: StreetRoad[] = [];
  const buildings: StreetBuilding[] = [];
  const places: StreetPlaceSign[] = [];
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

      const isDeepWaterCell = elevation.isCoastal && centerElev <= 0.12;
      if (isDeepWaterCell) {
        const eastElev = elevation.sampleRawElevation(cx + 85, cz);
        if (eastElev > 0.25) {
          polygons.push({ points: makeRectPoly(cx + 55, cz, 85, CELL_SIZE_M, 0), kind: 'beach' });
        }
        continue;
      }

      if (elevation.isCoastal && centerElev <= 1.2) {
        polygons.push({ points: makeRectPoly(cx - 40, cz, 90, CELL_SIZE_M, 0), kind: 'beach' });
      }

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

      const quadOffsets: [number, number][] = [
        [-68, -68],
        [68, -68],
        [-68, 68],
        [68, 68],
      ];

      const landmarkRoll = hashInt2D(ci, cj, 307) % 23;
      let cellLandmark: BuildingKind | null = null;
      if (landmarkRoll === 0) cellLandmark = 'mosque';
      else if (landmarkRoll === 2) cellLandmark = region.climate === 'tropical-kerala' ? 'temple' : 'church';
      else if (landmarkRoll === 5) cellLandmark = 'school';
      else if (landmarkRoll === 8) cellLandmark = 'hospital';
      else if (landmarkRoll === 10) cellLandmark = 'office';
      else if (landmarkRoll === 12) cellLandmark = 'yard';
      else if (landmarkRoll === 14) cellLandmark = 'monument';
      else if (landmarkRoll === 16) cellLandmark = 'warehouse';
      else if (landmarkRoll === 18) cellLandmark = region.climate === 'tropical-kerala' ? 'mosque' : 'temple';
      else if (landmarkRoll === 20 && !elevation.isCoastal) cellLandmark = 'airport';

      // Periodic flat regional airstrip + apron + control tower on inland mega-cells
      if (
        cellLandmark === 'airport' &&
        (!elevation.isCoastal || centerElev > 1.8) &&
        !nearRiver(cx, cz) &&
        Math.hypot(cx, cz) > 190
      ) {
        const rwAngle = ((hashInt2D(ci, cj, 509) % 4) * Math.PI) / 4;
        const dx = Math.cos(rwAngle) * 125;
        const dz = Math.sin(rwAngle) * 125;
        aeroways.push({
          kind: 'runway',
          points: [
            [cx - dx, cz - dz],
            [cx + dx, cz + dz],
          ],
          width: 28,
          isClosed: false,
        });
        aeroways.push({
          kind: 'apron',
          points: makeRectPoly(cx + Math.sin(rwAngle) * 32, cz - Math.cos(rwAngle) * 32, 54, 28, rwAngle),
          width: 28,
          isClosed: true,
        });
        buildings.push({
          points: makeChamferedPoly(
            cx + Math.sin(rwAngle) * 54,
            cz - Math.cos(rwAngle) * 54,
            26,
            15,
            rwAngle,
          ),
          height: 7.5,
          levels: 2,
          kind: 'airport',
          roofStyle: 'industrial',
          colorIndex: hashInt2D(ci, cj, 99) % region.wallPalette.length,
          name: proceduralLandmarkName('airport', region, hashInt2D(ci, cj, 91)),
          isCivicCompound: true,
        });
        continue;
      }

      quadOffsets.forEach(([qx, qz], qIdx) => {
        if ((cellKind === 'park' || cellKind === 'forest') && qIdx > 0 && rng() > 0.35) return;

        if (cellLandmark && cellLandmark !== 'airport' && qIdx === 0) {
          const lx = cx + qx + (rng() - 0.5) * 18;
          const lz = cz + qz + (rng() - 0.5) * 18;
          const elev = elevation.sampleRawElevation(lx, lz);
          if ((!elevation.isCoastal || elev > 1.0) && !nearRiver(lx, lz) && !nearCellRoad(lx, lz)) {
            const lw = cellLandmark === 'school' || cellLandmark === 'warehouse' || cellLandmark === 'yard' ? 28 : 17;
            const ld = cellLandmark === 'hospital' || cellLandmark === 'church' || cellLandmark === 'yard' ? 21 : 15;
            const lh = resolveBuildingHeight(cellLandmark, {}).height;
            const lmShape =
              cellLandmark === 'school'
                ? makeLPoly(lx, lz, lw, ld, 0.04)
                : cellLandmark === 'hospital' || cellLandmark === 'office'
                  ? makeTPoly(lx, lz, lw, ld, (rng() - 0.5) * 0.12)
                  : makeRectPoly(lx, lz, lw, ld, (rng() - 0.5) * 0.1);
            const lmName = proceduralLandmarkName(cellLandmark, region, hashInt2D(ci, cj, 91));
            buildings.push({
              points: lmShape,
              height: lh,
              levels: Math.max(1, Math.round(lh / 3.1)),
              kind: cellLandmark,
              roofStyle: resolveRoofStyle(cellLandmark, region.residentialRoof),
              colorIndex: Math.floor(rng() * region.wallPalette.length),
              name: lmName,
              isCivicCompound: isCivicCompoundTag(cellLandmark, undefined, lmName),
            });
            return;
          }
        }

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
              isNearHighway && roll > 0.4
                ? roll > 0.82
                  ? 'apartments'
                  : roll > 0.66
                    ? 'office'
                    : 'commercial'
                : roll > 0.88
                  ? 'apartments'
                  : 'house';

            const w = kind === 'apartments' ? 13 + rng() * 5 : 8.5 + rng() * 5.2;
            const d = kind === 'apartments' ? 11 + rng() * 4.5 : 7.5 + rng() * 4.5;
            const isTwoFloor =
              kind === 'apartments' ||
              (kind === 'commercial' || kind === 'office' ? rng() > 0.55 : rng() > 0.72);
            const levels = isTwoFloor ? 2 : 1;
            const h =
              kind === 'commercial' || kind === 'office'
                ? levels === 1
                  ? 3.7 + rng() * 0.45
                  : 6.1 + rng() * 0.5
                : levels === 2
                  ? 6.0 + rng() * 0.65
                  : 3.6 + rng() * 0.6;

            const ang = (rng() - 0.5) * 0.18;
            const shapeRoll = rng();
            const pts =
              kind === 'house' || kind === 'office'
                ? shapeRoll > 0.76
                  ? makeTPoly(px, pz, w * 1.05, d * 1.05, ang)
                  : shapeRoll > 0.48
                    ? makeLPoly(px, pz, w, d, ang)
                    : shapeRoll > 0.34
                      ? makeChamferedPoly(px, pz, w, d, ang)
                      : makeRectPoly(px, pz, w, d, ang)
                : makeRectPoly(px, pz, w, d, ang * 0.8);

            const bName =
              kind === 'commercial' || kind === 'office'
                ? proceduralLandmarkName(kind, region, hashInt2D(ci, cj, bx * 7 + bz * 13))
                : undefined;

            buildings.push({
              points: pts,
              height: h,
              levels,
              kind,
              roofStyle: resolveRoofStyle(kind, region.residentialRoof),
              colorIndex: Math.floor(rng() * region.wallPalette.length),
              name: bName,
              isCivicCompound: kind === 'office' ? rng() > 0.7 : false,
            });
          }
        }
      });

      if (cellKind === 'farmland' || cellKind === 'forest' || (elevation.isCoastal && centerElev <= 2.2)) {
        for (let t = 0; t < 10; t++) {
          treePoints.push([cx + (rng() - 0.5) * 240, cz + (rng() - 0.5) * 240]);
        }
      }
    }
  }

  adjustRoadsideOfficesAndFlags(buildings, roads);

  // Place roadside welcome/farewell sign in procedural mode
  const isNearKadappuram = Math.abs(centerLat - 10.5424) < 0.035 && Math.abs(centerLon - 76.0278) < 0.035;
  places.push({
    name: isNearKadappuram ? 'കടപ്പുറം ഗ്രാമപഞ്ചായത്ത്' : region.label,
    x: 42,
    z: -38,
    isPanchayat: isNearKadappuram,
  });

  return {
    centerLat,
    centerLon,
    radiusMeters: halfRadius,
    polygons,
    waterways,
    aeroways,
    roads,
    buildings,
    places,
    treePoints,
    source: 'procedural',
    sourceMirror: 'Coordinate Procedural 3D',
  };
}

/**
 * Predicts and extends road continuation ahead along the car's heading/active road,
 * adding verge grass/tree points outside water and building footprints so the path ahead never stops abruptly.
 */
export function predictAndExtendAheadRoads(
  data: StreetWorldData,
  elevation: ElevationField,
  driveHint?: DriveAheadHint,
): StreetWorldData {
  if (!driveHint?.active) return data;

  const fwdX = -Math.sin(driveHint.heading);
  const fwdZ = -Math.cos(driveHint.heading);
  const limit = elevation.halfExtent - 34;

  // Find nearest non-footpath road near the car and see if its endpoints terminate early ahead
  let bestRoad: StreetRoad | null = null;
  let bestDist = Infinity;
  let bestTier: RoadTier = 'secondary';
  let bestWidth = 6.8;

  for (const r of data.roads) {
    if (r.tier === 'footpath' || r.points.length < 2) continue;
    for (let i = 1; i < r.points.length; i++) {
      const [x0, z0] = r.points[i - 1];
      const [x1, z1] = r.points[i];
      const dx = x1 - x0;
      const dz = z1 - z0;
      const lenSq = dx * dx + dz * dz || 1;
      const t = Math.max(0, Math.min(1, ((driveHint.localX - x0) * dx + (driveHint.localZ - z0) * dz) / lenSq));
      const px = x0 + t * dx;
      const pz = z0 + t * dz;
      const d = Math.hypot(driveHint.localX - px, driveHint.localZ - pz);
      if (d < 42 && d < bestDist) {
        bestDist = d;
        bestRoad = r;
        bestTier = r.tier;
        bestWidth = r.width;
      }
    }
  }

  let extStartX = driveHint.localX + fwdX * 14;
  let extStartZ = driveHint.localZ + fwdZ * 14;
  let dirX = fwdX;
  let dirZ = fwdZ;

  if (bestRoad) {
    const first = bestRoad.points[0];
    const last = bestRoad.points[bestRoad.points.length - 1];
    const fAhead = (first[0] - driveHint.localX) * fwdX + (first[1] - driveHint.localZ) * fwdZ;
    const lAhead = (last[0] - driveHint.localX) * fwdX + (last[1] - driveHint.localZ) * fwdZ;

    if (lAhead >= fAhead && bestRoad.points.length >= 2) {
      const prev = bestRoad.points[bestRoad.points.length - 2];
      const segDx = last[0] - prev[0];
      const segDz = last[1] - prev[1];
      const segLen = Math.hypot(segDx, segDz) || 1;
      if ((segDx * fwdX + segDz * fwdZ) / segLen > 0.35) {
        extStartX = last[0];
        extStartZ = last[1];
        dirX = segDx / segLen;
        dirZ = segDz / segLen;
      }
    } else if (fAhead > lAhead && bestRoad.points.length >= 2) {
      const next = bestRoad.points[1];
      const segDx = first[0] - next[0];
      const segDz = first[1] - next[1];
      const segLen = Math.hypot(segDx, segDz) || 1;
      if ((segDx * fwdX + segDz * fwdZ) / segLen > 0.35) {
        extStartX = first[0];
        extStartZ = first[1];
        dirX = segDx / segLen;
        dirZ = segDz / segLen;
      }
    }
  }

  // Only extend if start point doesn't already reach near chunk horizon
  const distToStart = Math.hypot(extStartX - driveHint.localX, extStartZ - driveHint.localZ);
  if (Math.max(Math.abs(extStartX), Math.abs(extStartZ)) > limit - 45 || distToStart > 280) {
    return data;
  }

  const extPts: [number, number][] = [[extStartX, extStartZ]];
  const extraTrees: [number, number][] = [];
  const nx = -dirZ;
  const nz = dirX;

  for (let d = 28; d <= 260; d += 28) {
    const px = extStartX + dirX * d;
    const pz = extStartZ + dirZ * d;
    if (Math.abs(px) > limit || Math.abs(pz) > limit) break;
    if (elevation.isCoastal && elevation.sampleRawElevation(px, pz) <= 0.45) break;

    extPts.push([px, pz]);
    const treePad = bestWidth * 0.5 + 5.2;
    extraTrees.push([px + nx * treePad, pz + nz * treePad]);
    extraTrees.push([px - nx * treePad, pz - nz * treePad]);
  }

  if (extPts.length < 2) return data;

  return {
    ...data,
    roads: [
      ...data.roads,
      {
        points: extPts,
        tier: bestTier,
        width: bestWidth,
        isBridge: false,
      },
    ],
    treePoints: [...data.treePoints, ...extraTrees],
  };
}

async function fetchReversePanchayatSign(
  centerLat: number,
  centerLon: number,
  region: RegionProfile,
): Promise<StreetPlaceSign | null> {
  if (!navigator.onLine) return null;
  const rKey = `${Math.round(centerLat * 65)}:${Math.round(centerLon * 65)}`;
  if (reversePlaceCache.has(rKey)) {
    return reversePlaceCache.get(rKey) ?? null;
  }

  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 3200);
  try {
    const langParam = region.climate === 'tropical-kerala' ? 'ml,en' : 'en';
    const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${centerLat.toFixed(5)}&lon=${centerLon.toFixed(5)}&zoom=14&addressdetails=1&accept-language=${langParam}`;
    const res = await fetch(url, {
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!res.ok) {
      reversePlaceCache.set(rKey, null);
      return null;
    }
    const json = (await res.json()) as {
      name?: string;
      address?: Record<string, string>;
    };
    const addr = json.address || {};
    const rawPlace =
      addr.village ||
      addr.hamlet ||
      addr.suburb ||
      addr.town ||
      addr.municipality ||
      addr.city_district ||
      addr.city ||
      addr.county ||
      json.name;
    if (!rawPlace) {
      reversePlaceCache.set(rKey, null);
      return null;
    }

    let formatted = rawPlace.trim();
    const isPanchayat =
      Boolean(addr.village || addr.municipality) || /panchayat|municipality|പഞ്ചായത്ത്/i.test(formatted);
    if (region.climate === 'tropical-kerala' && addr.village && !/പഞ്ചായത്ത്|panchayat/i.test(formatted)) {
      const hasMalayalam = /[\u0D00-\u0D7F]/.test(formatted);
      formatted = hasMalayalam ? `${formatted} ഗ്രാമപഞ്ചായത്ത്` : `${formatted} Grama Panchayat`;
    }

    const sign: StreetPlaceSign = {
      name: formatted,
      x: 34,
      z: -48,
      isPanchayat,
    };
    reversePlaceCache.set(rKey, sign);
    return sign;
  } catch {
    clearTimeout(timer);
    return null;
  }
}

export async function fetchOsmStreetData(
  centerLat: number,
  centerLon: number,
  radiusMeters: number,
  region: RegionProfile,
  elevation: ElevationField,
  forceOffline = false,
  onStatus?: (message: string) => void,
  driveHint?: DriveAheadHint,
): Promise<StreetWorldData> {
  const key = cacheKey(centerLat, centerLon);
  const memCached = liveOsmCache.get(key);
  if (memCached) {
    onStatus?.(`Loaded cached live OSM (${memCached.sourceMirror || 'Overpass'})`);
    return predictAndExtendAheadRoads(memCached, elevation, driveHint);
  }

  // Check persistent browser storage cache (IndexedDB) first — accelerates revisits & offline play
  const diskCached = await readCachedOsmJson<StreetWorldData>(key);
  if (diskCached && diskCached.roads) {
    if (!diskCached.aeroways) diskCached.aeroways = [];
    liveOsmCache.set(key, diskCached);
    onStatus?.(`Loaded browser-cached OSM (${diskCached.sourceMirror || 'Saved'})`);
    return predictAndExtendAheadRoads(diskCached, elevation, driveHint);
  }

  if (forceOffline || !navigator.onLine) {
    onStatus?.('Generating offline coordinate 3D world...');
    const proc = generateProceduralStreetWorld(centerLat, centerLon, radiusMeters, region, elevation);
    return predictAndExtendAheadRoads(proc, elevation, driveHint);
  }

  // Kick off fast non-blocking reverse geocoding in parallel so local Grama Panchayat / village names are ready
  const reversePromise = fetchReversePanchayatSign(centerLat, centerLon, region);

  // Tighter ~460m bbox for Overpass speed, full terrain extent for rendering
  const queryRadius = Math.min(radiusMeters, 460);
  const sw = localMetersToLatLon(-queryRadius, queryRadius, centerLat, centerLon);
  const ne = localMetersToLatLon(queryRadius, -queryRadius, centerLat, centerLon);
  const south = sw.lat.toFixed(6);
  const west = sw.lon.toFixed(6);
  const north = ne.lat.toFixed(6);
  const east = ne.lon.toFixed(6);

  const query = `[out:json][timeout:14][bbox:${south},${west},${north},${east}];(way["building"];node["amenity"];way["amenity"];node["shop"];way["shop"];node["office"];way["office"];way["aeroway"];node["aeroway"];node["historic"];way["historic"];node["tourism"];way["tourism"];node["place"];way["place"];way["highway"];way["natural"];way["waterway"];way["landuse"];way["leisure"];relation["building"];relation["natural"="water"];relation["aeroway"];node["natural"="tree"];);out body;>;out skel qt;`;

  const attachReversePlace = async (parsed: StreetWorldData): Promise<StreetWorldData> => {
    const hasPanchayat = parsed.places.some((p) => p.isPanchayat);
    if (!hasPanchayat) {
      const revSign = await reversePromise;
      if (revSign && !parsed.places.some((p) => p.name.toLowerCase() === revSign.name.toLowerCase())) {
        parsed.places.unshift(revSign);
      }
    }
    return parsed;
  };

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

      const parsed = await attachReversePlace(
        parseOverpassJson(elements, centerLat, centerLon, radiusMeters, region, mirror.name),
      );
      if (parsed.roads.length + parsed.buildings.length + parsed.waterways.length + parsed.aeroways.length >= 2) {
        liveOsmCache.set(key, parsed);
        void writeCachedOsmJson(key, parsed);
        return predictAndExtendAheadRoads(parsed, elevation, driveHint);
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
      const parsed = await attachReversePlace(
        parseOverpassJson(elements, centerLat, centerLon, radiusMeters, region, 'api.openstreetmap.org'),
      );
      if (parsed.roads.length + parsed.buildings.length >= 2) {
        liveOsmCache.set(key, parsed);
        void writeCachedOsmJson(key, parsed);
        return predictAndExtendAheadRoads(parsed, elevation, driveHint);
      }
    }
  } catch {
    clearTimeout(osmTimer);
  }

  // Seamless coordinate-seeded procedural fallback
  onStatus?.('Live OSM busy — switched to procedural 3D world');
  const proc = generateProceduralStreetWorld(centerLat, centerLon, radiusMeters, region, elevation);
  return predictAndExtendAheadRoads(proc, elevation, driveHint);
}

export async function precacheOsmChunk(
  centerLat: number,
  centerLon: number,
  region: RegionProfile,
  elevation: ElevationField,
): Promise<number> {
  const data = await fetchOsmStreetData(centerLat, centerLon, 680, region, elevation, false);
  try {
    const bytes = JSON.stringify(data).length;
    if (data.source !== 'overpass') {
      await writeCachedOsmJson(cacheKey(centerLat, centerLon), data);
    }
    return bytes;
  } catch {
    return 0;
  }
}

