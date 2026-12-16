export type RegionClimate = 'tropical-kerala' | 'tropical' | 'arid' | 'cold' | 'temperate';
export type ResidentialRoofStyle = 'sloped-terracotta' | 'flat' | 'steep-slate' | 'pitched-slate';

export interface RegionProfile {
  climate: RegionClimate;
  label: string;
  residentialRoof: ResidentialRoofStyle;
  groundBaseColor: string;
  grassColor: string;
  parkColor: string;
  farmlandColor: string;
  sandColor: string;
  rockColor: string;
  waterColor: string;
  treeType: 'coconut-palm' | 'date-palm' | 'conifer' | 'broadleaf';
  wallPalette: string[];
  roofPalette: string[];
}

export const KADAPPURAM_PRESET = {
  name: 'Kadappuram',
  localLabel: 'കടപ്പുറം',
  country: 'Kerala, India',
  lat: 10.5424302,
  lon: 76.027758,
};

export function classifyRegion(lat: number, lon: number, meanElevationM = 20): RegionProfile {
  const absLat = Math.abs(lat);

  // Tropical Kerala & South/Southeast Asian monsoon coast
  const isSouthIndiaCoast = lat >= 6 && lat <= 18 && lon >= 72 && lon <= 84;
  const isMonsoonTropics =
    absLat <= 23.5 &&
    ((lon >= 68 && lon <= 155) || (lon >= -95 && lon <= -34) || (lon >= -18 && lon <= 45 && absLat < 12));

  // Desert / Arid belt (Sahara, Arabian Peninsula, Levant, SW US, Outback)
  const isAridBelt =
    (lat >= 14 && lat <= 35 && lon >= -16 && lon <= 63) ||
    (lat >= 23 && lat <= 37 && lon >= -118 && lon <= -103) ||
    (lat >= -30 && lat <= -19 && lon >= 116 && lon <= 141);

  // Cold / Alpine / High-Latitude
  const isCold = absLat >= 50 || meanElevationM >= 1100;

  if (isSouthIndiaCoast) {
    return {
      climate: 'tropical-kerala',
      label: 'Tropical Coastal (Kerala)',
      residentialRoof: 'sloped-terracotta',
      groundBaseColor: '#cfc4af',
      grassColor: '#4c8e42',
      parkColor: '#5da44e',
      farmlandColor: '#6ca346',
      sandColor: '#ead5a7',
      rockColor: '#7c7b78',
      waterColor: '#1979a9',
      treeType: 'coconut-palm',
      wallPalette: ['#f4ecdd', '#efe2ce', '#f8f2e7', '#e7d5be', '#f1e4d4'],
      roofPalette: ['#b84c33', '#c85b3f', '#a6412b', '#c15238'],
    };
  }

  if (isAridBelt) {
    return {
      climate: 'arid',
      label: 'Arid / Desert',
      residentialRoof: 'flat',
      groundBaseColor: '#dfd0b4',
      grassColor: '#8ba15e',
      parkColor: '#6c9652',
      farmlandColor: '#89a354',
      sandColor: '#ead8ae',
      rockColor: '#9c8b76',
      waterColor: '#1e7fa8',
      treeType: 'date-palm',
      wallPalette: ['#ebe0cc', '#e3d2b8', '#f2e8d6', '#dac7aa'],
      roofPalette: ['#d8cbb5', '#cbbba3', '#e0d5c1'],
    };
  }

  if (isCold) {
    return {
      climate: 'cold',
      label: 'Cold / Alpine',
      residentialRoof: 'steep-slate',
      groundBaseColor: '#aeb5b0',
      grassColor: '#547f4d',
      parkColor: '#5e8e54',
      farmlandColor: '#6c8d55',
      sandColor: '#cbbda0',
      rockColor: '#757d87',
      waterColor: '#1f6c96',
      treeType: 'conifer',
      wallPalette: ['#e9e6df', '#d9d3c9', '#dfd9ce', '#cbd2d9'],
      roofPalette: ['#394452', '#475361', '#5c4638', '#2f3844'],
    };
  }

  if (isMonsoonTropics) {
    return {
      climate: 'tropical',
      label: 'Tropical',
      residentialRoof: 'sloped-terracotta',
      groundBaseColor: '#cdc4b1',
      grassColor: '#4e9144',
      parkColor: '#5da650',
      farmlandColor: '#6aa148',
      sandColor: '#ead8ad',
      rockColor: '#7e7d79',
      waterColor: '#1b7da8',
      treeType: 'coconut-palm',
      wallPalette: ['#f3ebd9', '#eae0cd', '#f7f2e8', '#e3d6c1'],
      roofPalette: ['#ba4e35', '#c95c3f', '#a8452e'],
    };
  }

  return {
    climate: 'temperate',
    label: 'Temperate Urban',
    residentialRoof: 'pitched-slate',
    groundBaseColor: '#c4c2bc',
    grassColor: '#5a8f4d',
    parkColor: '#68a258',
    farmlandColor: '#7c9f52',
    sandColor: '#e4d5ad',
    rockColor: '#7d828a',
    waterColor: '#1d75a0',
    treeType: 'broadleaf',
    wallPalette: ['#eae5dc', '#dcd5ca', '#e3ddd4', '#d5c4b4', '#eff1f5'],
    roofPalette: ['#4a5360', '#5d504a', '#7c4e3e', '#3c4552'],
  };
}
