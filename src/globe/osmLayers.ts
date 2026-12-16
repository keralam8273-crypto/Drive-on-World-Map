export interface OsmLayerConfig {
  id: string;
  name: string;
  shortName: string;
  description: string;
  urlTemplate: string;
  subdomains?: string[];
  maxZoom: number;
  polarColor: string;
  oceanFallbackColor: string;
  atmosphereColor: string;
  attributionPrefix: string;
  styleCreditName?: string;
  styleCreditUrl?: string;
}

export interface LandmarkPreset {
  id: string;
  name: string;
  localLabel?: string;
  country: string;
  lat: number;
  lon: number;
  altitudeRatio: number;
}

export const OSM_LAYERS: OsmLayerConfig[] = [
  {
    id: 'osm-de',
    name: 'OpenStreetMap Classic',
    shortName: 'OSM Classic',
    description: 'Full OpenStreetMap street, building, park, and landmark cartography up to Zoom 19.',
    urlTemplate: 'https://tile.openstreetmap.de/{z}/{x}/{y}.png',
    maxZoom: 19,
    polarColor: '#aad3df',
    oceanFallbackColor: '#aad3df',
    atmosphereColor: '#56a8f5',
    attributionPrefix: 'Map data',
    styleCreditName: 'openstreetmap.de',
    styleCreditUrl: 'https://www.openstreetmap.de/',
  },
  {
    id: 'osm-fr',
    name: 'OpenStreetMap France',
    shortName: 'OSM France',
    description: 'Detailed OpenStreetMap Carto rendering with building footprints, trees, and walkways up to Zoom 19.',
    urlTemplate: 'https://{s}.tile.openstreetmap.fr/osmfr/{z}/{x}/{y}.png',
    subdomains: ['a', 'b', 'c'],
    maxZoom: 19,
    polarColor: '#aad3df',
    oceanFallbackColor: '#aad3df',
    atmosphereColor: '#56a8f5',
    attributionPrefix: 'Map data',
    styleCreditName: 'OpenStreetMap France',
    styleCreditUrl: 'https://www.openstreetmap.fr/',
  },
  {
    id: 'osm-hot',
    name: 'Humanitarian (HOT)',
    shortName: 'Humanitarian',
    description: 'High-contrast Humanitarian OpenStreetMap Team street and building layout up to Zoom 19.',
    urlTemplate: 'https://{s}.tile.openstreetmap.fr/hot/{z}/{x}/{y}.png',
    subdomains: ['a', 'b', 'c'],
    maxZoom: 19,
    polarColor: '#b3d8e6',
    oceanFallbackColor: '#b3d8e6',
    atmosphereColor: '#60a5fa',
    attributionPrefix: 'Map data',
    styleCreditName: 'Humanitarian OpenStreetMap Team',
    styleCreditUrl: 'https://www.hotosm.org/',
  },
  {
    id: 'cyclosm',
    name: 'CyclOSM Street & Bike',
    shortName: 'CyclOSM',
    description: 'Urban street crossings, cycle lanes, footpaths, and local amenities up to Zoom 19.',
    urlTemplate: 'https://{s}.tile-cyclosm.openstreetmap.fr/cyclosm/{z}/{x}/{y}.png',
    subdomains: ['a', 'b', 'c'],
    maxZoom: 19,
    polarColor: '#aad3df',
    oceanFallbackColor: '#aad3df',
    atmosphereColor: '#38bdf8',
    attributionPrefix: 'Map data',
    styleCreditName: 'CyclOSM',
    styleCreditUrl: 'https://www.cyclosm.org/',
  },
  {
    id: 'opentopomap',
    name: 'OpenTopoMap',
    shortName: 'Topo',
    description: 'Topographic relief contours and elevation shading powered by OSM & SRTM (up to Zoom 17).',
    urlTemplate: 'https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png',
    subdomains: ['a', 'b', 'c'],
    maxZoom: 17,
    polarColor: '#9cc8e2',
    oceanFallbackColor: '#9cc8e2',
    atmosphereColor: '#38bdf8',
    attributionPrefix: 'Map data',
    styleCreditName: 'OpenTopoMap (CC-BY-SA)',
    styleCreditUrl: 'https://opentopomap.org/',
  },
];

export const LANDMARK_PRESETS: LandmarkPreset[] = [
  {
    id: 'kadappuram',
    name: 'Kadappuram',
    localLabel: 'കടപ്പുറം',
    country: 'Kerala, India',
    lat: 10.5424302,
    lon: 76.027758,
    altitudeRatio: 0.000048,
  },
  { id: 'london', name: 'London', country: 'UK', lat: 51.5074, lon: -0.1278, altitudeRatio: 0.000055 },
  { id: 'tokyo', name: 'Tokyo', country: 'Japan', lat: 35.6812, lon: 139.7671, altitudeRatio: 0.000055 },
  { id: 'nyc', name: 'New York', country: 'USA', lat: 40.758, lon: -73.9855, altitudeRatio: 0.00006 },
  { id: 'paris', name: 'Paris', country: 'France', lat: 48.8584, lon: 2.2945, altitudeRatio: 0.000055 },
  { id: 'cairo', name: 'Cairo', country: 'Egypt', lat: 30.0444, lon: 31.2357, altitudeRatio: 0.00006 },
  { id: 'rio', name: 'Rio de Janeiro', country: 'Brazil', lat: -22.9519, lon: -43.2105, altitudeRatio: 0.00007 },
  { id: 'sydney', name: 'Sydney', country: 'Australia', lat: -33.8568, lon: 151.2153, altitudeRatio: 0.00006 },
  { id: 'alps', name: 'Matterhorn', country: 'Switzerland', lat: 45.9766, lon: 7.6585, altitudeRatio: 0.00018 },
];

export function resolveTileUrl(layer: OsmLayerConfig, z: number, x: number, y: number): string {
  let url = layer.urlTemplate
    .replace('{z}', String(z))
    .replace('{x}', String(x))
    .replace('{y}', String(y));

  if (layer.subdomains && layer.subdomains.length > 0) {
    const idx = Math.abs(x + y) % layer.subdomains.length;
    url = url.replace('{s}', layer.subdomains[idx]);
  }
  return url;
}
