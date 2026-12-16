import { FormEvent, useEffect, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Car,
  ChevronDown,
  ChevronUp,
  Compass,
  Download,
  Globe2,
  Grid,
  HardDrive,
  Info,
  MapPin,
  Minus,
  Plus,
  RotateCcw,
  Search,
  Sparkles,
  Sun,
  Trash2,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react';
import { LANDMARK_PRESETS, OSM_LAYERS, OsmLayerConfig } from '../globe/osmLayers';
import { formatCoord } from '../globe/projection';
import {
  CacheStats,
  PackDownloadProgress,
  REGION_PACK_OPTIONS,
} from '../street/offlineCache';
import { KADAPPURAM_PRESET } from '../street/regionProfile';
import { DriveInputState } from '../street/testCar';
import { TelemetryState } from './GlobeCanvas';

interface NominatimResult {
  place_id: number;
  display_name: string;
  lat: string;
  lon: string;
  type?: string;
}

interface GlobeOverlayProps {
  activeLayer: OsmLayerConfig;
  onSelectLayer: (layer: OsmLayerConfig) => void;
  showGraticule: boolean;
  onToggleGraticule: () => void;
  showAtmosphere: boolean;
  onToggleAtmosphere: () => void;
  solarLighting: boolean;
  onToggleSolarLighting: () => void;
  autoSpin: boolean;
  onToggleAutoSpin: () => void;
  forceOffline: boolean;
  onToggleForceOffline: () => void;
  driveMode: boolean;
  onToggleDriveMode: () => void;
  followCar: boolean;
  onToggleFollowCar: () => void;
  onRecenterCar: () => void;
  onSetDriveInput: (key: keyof DriveInputState, active: boolean) => void;
  onResetDriveInputs: () => void;
  onFlyTo: (
    lat: number,
    lon: number,
    altitudeRatio: number,
    showMarker?: boolean,
    label?: string,
    localLabel?: string,
  ) => void;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onResetView: () => void;
  cacheStats: CacheStats | null;
  onClearCache: () => void;
  regionSetupOpen: boolean;
  onOpenRegionSetup: () => void;
  onDismissRegionSetup: () => void;
  selectedRegionId: string;
  packSizeMb: number;
  downloadingPack: boolean;
  packProgress: PackDownloadProgress | null;
  onDownloadRegionPack: (regionId: string, packMb: number) => void;
  telemetry: TelemetryState;
  pinnedLabel: string | null;
}

export default function GlobeOverlay({
  activeLayer,
  onSelectLayer,
  showGraticule,
  onToggleGraticule,
  showAtmosphere,
  onToggleAtmosphere,
  solarLighting,
  onToggleSolarLighting,
  autoSpin,
  onToggleAutoSpin,
  forceOffline,
  onToggleForceOffline,
  driveMode,
  onToggleDriveMode,
  followCar,
  onToggleFollowCar,
  onRecenterCar,
  onSetDriveInput,
  onResetDriveInputs,
  onFlyTo,
  onZoomIn,
  onZoomOut,
  onResetView,
  cacheStats,
  onClearCache,
  regionSetupOpen,
  onOpenRegionSetup,
  onDismissRegionSetup,
  selectedRegionId,
  packSizeMb,
  downloadingPack,
  packProgress,
  onDownloadRegionPack,
  telemetry,
  pinnedLabel,
}: GlobeOverlayProps) {
  const [dockCollapsed, setDockCollapsed] = useState(false);
  const [activeTab, setActiveTab] = useState<'explore' | 'styles'>('explore');
  const [draftRegionId, setDraftRegionId] = useState(selectedRegionId);
  const [draftPackMb, setDraftPackMb] = useState(packSizeMb);
  const [cacheJustCleared, setCacheJustCleared] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searchResults, setSearchResults] = useState<NominatimResult[]>([]);
  const [showAttributionInfo, setShowAttributionInfo] = useState(false);
  const [activeKeys, setActiveKeys] = useState<DriveInputState>({
    forward: false,
    backward: false,
    left: false,
    right: false,
    brake: false,
  });
  const searchPanelRef = useRef<HTMLDivElement | null>(null);

  const setDriveControl = (key: keyof DriveInputState, active: boolean) => {
    onSetDriveInput(key, active);
    setActiveKeys((prev) => (prev[key] === active ? prev : { ...prev, [key]: active }));
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return;

      if (e.key === 'h' || e.key === 'H') {
        setDockCollapsed((prev) => !prev);
        return;
      }

      if (!driveMode || telemetry.viewMode !== 'street') return;

      const k = e.key.toLowerCase();
      if (k === 'w' || e.key === 'ArrowUp') {
        e.preventDefault();
        setDriveControl('forward', true);
      } else if (k === 's' || e.key === 'ArrowDown') {
        e.preventDefault();
        setDriveControl('backward', true);
      } else if (k === 'a' || e.key === 'ArrowLeft') {
        e.preventDefault();
        setDriveControl('left', true);
      } else if (k === 'd' || e.key === 'ArrowRight') {
        e.preventDefault();
        setDriveControl('right', true);
      } else if (e.code === 'Space') {
        e.preventDefault();
        setDriveControl('brake', true);
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      if (!driveMode || telemetry.viewMode !== 'street') return;
      const k = e.key.toLowerCase();
      if (k === 'w' || e.key === 'ArrowUp') setDriveControl('forward', false);
      else if (k === 's' || e.key === 'ArrowDown') setDriveControl('backward', false);
      else if (k === 'a' || e.key === 'ArrowLeft') setDriveControl('left', false);
      else if (k === 'd' || e.key === 'ArrowRight') setDriveControl('right', false);
      else if (e.code === 'Space') setDriveControl('brake', false);
    };

    const onBlur = () => {
      onResetDriveInputs();
      setActiveKeys({ forward: false, backward: false, left: false, right: false, brake: false });
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
    };
  }, [driveMode, telemetry.viewMode, onSetDriveInput, onResetDriveInputs]);

  useEffect(() => {
    if (!driveMode) {
      setActiveKeys({ forward: false, backward: false, left: false, right: false, brake: false });
    }
  }, [driveMode]);

  useEffect(() => {
    setDraftRegionId(selectedRegionId);
  }, [selectedRegionId]);

  useEffect(() => {
    setDraftPackMb(packSizeMb);
  }, [packSizeMb]);

  useEffect(() => {
    const onPointerDown = (e: MouseEvent) => {
      if (searchPanelRef.current && !searchPanelRef.current.contains(e.target as Node)) {
        setSearchResults([]);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, []);

  void followCar;
  void onToggleFollowCar;
  void onRecenterCar;

  const cachedMbText = cacheStats
    ? `${(cacheStats.totalBytes / (1024 * 1024)).toFixed(1)} MB`
    : '0.0 MB';

  const handleSearch = async (e: FormEvent) => {
    e.preventDefault();
    const q = searchQuery.trim();
    if (!q) return;

    if (forceOffline || !navigator.onLine) {
      setSearchError('Offline mode is active. Pick a quick destination or switch back online.');
      setSearchResults([]);
      return;
    }

    setSearching(true);
    setSearchError(null);

    try {
      const url = `https://nominatim.openstreetmap.org/search?format=json&limit=5&q=${encodeURIComponent(q)}`;
      const res = await fetch(url, {
        headers: {
          Accept: 'application/json',
        },
      });
      if (!res.ok) {
        throw new Error(`Search unavailable (${res.status})`);
      }
      const data: NominatimResult[] = await res.json();
      setSearchResults(data);
      if (data.length === 0) {
        setSearchError('No matching places found on OpenStreetMap.');
      }
    } catch {
      setSearchError('Could not reach OpenStreetMap Nominatim search.');
      setSearchResults([]);
    } finally {
      setSearching(false);
    }
  };

  const selectSearchResult = (item: NominatimResult) => {
    const lat = parseFloat(item.lat);
    const lon = parseFloat(item.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
    const shortLabel = item.display_name.split(',')[0].trim();
    // Land in street-level 3D (~320m altitude)
    onFlyTo(lat, lon, 0.00005, true, shortLabel);
    setSearchResults([]);
    setSearchQuery(shortLabel);
  };

  const displayLat = telemetry.cursorLat ?? telemetry.centerLat;
  const displayLon = telemetry.cursorLon ?? telemetry.centerLon;
  const coordSource = telemetry.cursorLat !== null ? 'Cursor' : 'Center';

  const altitudeText =
    telemetry.altitudeKm >= 100
      ? `${Math.round(telemetry.altitudeKm).toLocaleString()} km`
      : telemetry.altitudeKm >= 1
        ? `${telemetry.altitudeKm.toFixed(1)} km`
        : `${Math.round(telemetry.altitudeKm * 1000)} m`;

  const streetSourceLabel =
    telemetry.streetStatusDetail ||
    (telemetry.streetStatus === 'loading'
      ? 'Streaming live OSM 3D...'
      : telemetry.streetStatus === 'overpass'
        ? 'Live OSM 3D'
        : telemetry.streetStatus === 'procedural'
          ? 'Coordinate Procedural 3D'
          : null);

  const nearKadappuram =
    Math.abs(telemetry.centerLat - KADAPPURAM_PRESET.lat) < 0.03 &&
    Math.abs(telemetry.centerLon - KADAPPURAM_PRESET.lon) < 0.03;
  const visiblePinnedLabel =
    pinnedLabel && telemetry.viewMode === 'street' && pinnedLabel.includes(KADAPPURAM_PRESET.name) && !nearKadappuram
      ? null
      : pinnedLabel;

  const isCleanDriveHud = driveMode && telemetry.viewMode === 'street';

  return (
    <div className="pointer-events-none fixed inset-0 z-10 flex flex-col justify-between p-4 sm:p-5">
      {/* Top Row: Clean single Return button during Drive mode, or Telemetry + Actions in Map/Globe */}
      <div className={`flex items-start gap-4 ${isCleanDriveHud ? 'justify-end' : 'justify-between'}`}>
        {!isCleanDriveHud && (
          <div className="pointer-events-auto rounded-xl border border-white/10 bg-[#0a101f]/90 px-4 py-3 shadow-lg max-w-[calc(100vw-2rem)]">
            <div className="flex items-center gap-2.5">
              <Globe2 className="h-4 w-4 text-sky-400 shrink-0" aria-hidden="true" />
              <h1 className="text-sm font-semibold tracking-tight text-slate-100 whitespace-nowrap">
                TerraOSM
              </h1>
              <span className="text-slate-600" aria-hidden="true">
                ·
              </span>
              <span className="text-xs text-slate-300 truncate">
                {telemetry.viewMode === 'street' ? 'Street 3D World' : activeLayer.name}
              </span>
            </div>

            <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-300 font-mono-tabular">
              <span className="text-slate-400">{coordSource}:</span>
              <span>{formatCoord(displayLat, 'N', 'S')}</span>
              <span>{formatCoord(displayLon, 'E', 'W')}</span>
              <span className="text-slate-600" aria-hidden="true">
                ·
              </span>
              <span>Zoom {telemetry.activeZoom}</span>
              <span className="text-slate-600" aria-hidden="true">
                ·
              </span>
              <span>{altitudeText}</span>
              {telemetry.cursorTile && (
                <>
                  <span className="text-slate-600 hidden sm:inline" aria-hidden="true">
                    ·
                  </span>
                  <span className="text-slate-400 hidden sm:inline">
                    Tile {telemetry.cursorTile.z}/{telemetry.cursorTile.x}/{telemetry.cursorTile.y}
                  </span>
                </>
              )}
            </div>

            {telemetry.viewMode === 'street' && (
              <div className="mt-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-slate-300">
                {streetSourceLabel && (
                  <span className={telemetry.streetStatus === 'loading' ? 'text-sky-300 font-medium' : ''}>
                    {streetSourceLabel}
                  </span>
                )}
                {telemetry.regionLabel && (
                  <>
                    <span className="text-slate-600" aria-hidden="true">
                      ·
                    </span>
                    <span className="text-slate-400">{telemetry.regionLabel}</span>
                  </>
                )}
                {telemetry.buildingCount > 0 && (
                  <>
                    <span className="text-slate-600" aria-hidden="true">
                      ·
                    </span>
                    <span className="text-slate-400 font-mono-tabular">
                      {telemetry.buildingCount} buildings
                    </span>
                  </>
                )}
              </div>
            )}

            {visiblePinnedLabel && (
              <div className="mt-1.5 flex items-center gap-1.5 text-xs text-amber-300">
                <MapPin className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span className="truncate max-w-[280px]">{visiblePinnedLabel}</span>
              </div>
            )}
          </div>
        )}

        {/* Top-Right Action: Single Return button in Drive mode; Region Pack / Clear Cache / Reset / Test Drive otherwise */}
        <div className="pointer-events-auto flex flex-wrap items-center justify-end gap-2 shrink-0">
          {isCleanDriveHud ? (
            <button
              type="button"
              onClick={onToggleDriveMode}
              className="h-10 rounded-xl border border-white/20 bg-[#0a101f]/88 px-4 text-xs font-semibold text-slate-100 hover:bg-[#131d36] transition-colors whitespace-nowrap shadow-lg flex items-center gap-1.5"
            >
              <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Return</span>
            </button>
          ) : (
            <>
              <button
                type="button"
                onClick={onOpenRegionSetup}
                title="Download surrounding region pack for offline play"
                className="h-10 rounded-xl border border-white/15 bg-[#0a101f]/90 px-3 text-xs font-medium text-slate-200 hover:bg-[#131d36] transition-colors whitespace-nowrap shadow-lg flex items-center gap-1.5"
              >
                <Download className="h-3.5 w-3.5 text-sky-400 shrink-0" aria-hidden="true" />
                <span className="hidden sm:inline">Offline Pack</span>
                <span className="font-mono-tabular text-[11px] text-slate-400">({cachedMbText})</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  onClearCache();
                  setCacheJustCleared(true);
                  window.setTimeout(() => setCacheJustCleared(false), 1800);
                }}
                title="Wipe stored OSM chunks, elevation grids, and cached tiles"
                className="h-10 rounded-xl border border-white/15 bg-[#0a101f]/90 px-3 text-xs font-medium text-slate-200 hover:border-amber-400/45 hover:text-amber-200 transition-colors whitespace-nowrap shadow-lg flex items-center gap-1.5"
              >
                <Trash2 className="h-3.5 w-3.5 text-amber-400 shrink-0" aria-hidden="true" />
                <span>{cacheJustCleared ? 'Cleared' : 'Clear Cache'}</span>
              </button>

              <button
                type="button"
                onClick={onResetView}
                title="Reset session, view, and controls"
                className="h-10 rounded-xl border border-white/15 bg-[#0a101f]/90 px-3 text-xs font-medium text-slate-200 hover:bg-[#131d36] transition-colors whitespace-nowrap shadow-lg flex items-center gap-1.5"
              >
                <RotateCcw className="h-3.5 w-3.5 text-slate-300 shrink-0" aria-hidden="true" />
                <span>Reset</span>
              </button>

              {telemetry.viewMode === 'street' ? (
                <>
                  <button
                    type="button"
                    onClick={onToggleDriveMode}
                    aria-pressed={driveMode}
                    className="h-10 rounded-xl border border-emerald-400/45 bg-[#0a101f]/92 px-3.5 text-xs font-medium text-emerald-200 hover:bg-emerald-500/20 transition-colors whitespace-nowrap shadow-lg flex items-center gap-1.5"
                  >
                    <Car className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span>Test Drive</span>
                  </button>
                  <button
                    type="button"
                    onClick={onResetView}
                    className="h-10 rounded-xl border border-white/15 bg-[#0a101f]/90 px-3.5 text-xs font-medium text-slate-100 hover:bg-[#131d36] transition-colors whitespace-nowrap shadow-lg"
                  >
                    Return to Globe
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  onClick={() =>
                    onFlyTo(
                      KADAPPURAM_PRESET.lat,
                      KADAPPURAM_PRESET.lon,
                      0.000048,
                      true,
                      `${KADAPPURAM_PRESET.name} (${KADAPPURAM_PRESET.localLabel})`,
                      KADAPPURAM_PRESET.localLabel,
                    )
                  }
                  className="h-10 rounded-xl border border-sky-400/40 bg-[#0a101f]/92 px-3 sm:px-3.5 text-xs font-medium text-sky-200 hover:bg-sky-500/20 transition-colors whitespace-nowrap shadow-lg flex items-center gap-2"
                >
                  <MapPin className="h-3.5 w-3.5 text-amber-400 shrink-0" aria-hidden="true" />
                  <span className="hidden sm:inline">
                    Street 3D: {KADAPPURAM_PRESET.name} · {KADAPPURAM_PRESET.localLabel}
                  </span>
                  <span className="sm:hidden">{KADAPPURAM_PRESET.name}</span>
                </button>
              )}
            </>
          )}
        </div>
      </div>

      {/* Country / Region Offline Pack Setup Modal (hidden during active Drive HUD) */}
      {!isCleanDriveHud && regionSetupOpen && (
        <div className="pointer-events-auto fixed inset-0 z-40 flex items-center justify-center bg-black/60 p-4">
          <div className="w-full max-w-md rounded-2xl border border-white/15 bg-[#0a101f] p-5 shadow-2xl text-slate-100">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <HardDrive className="h-5 w-5 text-sky-400 shrink-0" aria-hidden="true" />
                <div>
                  <h2 className="text-sm font-semibold text-white">Select Country / Region Pack</h2>
                  <p className="text-xs text-slate-400 mt-0.5">
                    Pre-download nearby roads, terrain &amp; map tiles into browser storage.
                  </p>
                </div>
              </div>
              {!downloadingPack && (
                <button
                  type="button"
                  onClick={onDismissRegionSetup}
                  aria-label="Close region selector"
                  className="p-1 text-slate-400 hover:text-white"
                >
                  <X className="h-4 w-4" aria-hidden="true" />
                </button>
              )}
            </div>

            <div className="mt-4">
              <label htmlFor="region-select" className="block text-xs font-medium text-slate-300 mb-1.5">
                Starting Country &amp; Area
              </label>
              <select
                id="region-select"
                disabled={downloadingPack}
                value={draftRegionId}
                onChange={(e) => setDraftRegionId(e.target.value)}
                className="h-10 w-full rounded-lg border border-white/15 bg-[#060913] px-3 text-xs text-slate-100 focus:border-sky-400 focus:outline-none"
              >
                {REGION_PACK_OPTIONS.map((opt) => (
                  <option key={opt.id} value={opt.id}>
                    {opt.country} — {opt.name}
                    {opt.localLabel ? ` (${opt.localLabel})` : ''}
                  </option>
                ))}
              </select>
            </div>

            <div className="mt-4">
              <div className="flex items-center justify-between text-xs text-slate-300 mb-1.5">
                <span>Initial Download Limit</span>
                <span className="font-mono-tabular text-sky-300">Up to {draftPackMb} MB</span>
              </div>
              <div className="grid grid-cols-3 gap-2">
                {[2, 5, 10].map((mb) => (
                  <button
                    key={mb}
                    type="button"
                    disabled={downloadingPack}
                    onClick={() => setDraftPackMb(mb)}
                    className={`h-9 rounded-lg border text-xs font-medium transition-colors ${
                      draftPackMb === mb
                        ? 'border-sky-400 bg-sky-500/20 text-white'
                        : 'border-white/10 bg-[#060913] text-slate-300 hover:border-white/25'
                    }`}
                  >
                    {mb} MB
                  </button>
                ))}
              </div>
            </div>

            {packProgress && (
              <div className="mt-4 rounded-lg border border-white/10 bg-[#060913] p-3">
                <div className="flex items-center justify-between text-xs text-slate-300">
                  <span className="truncate">{packProgress.statusText}</span>
                  <span className="font-mono-tabular shrink-0 ml-2 text-sky-300">
                    {(packProgress.downloadedBytes / (1024 * 1024)).toFixed(1)} MB
                  </span>
                </div>
                <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-slate-800">
                  <div
                    className="h-full bg-sky-400 transition-all duration-200"
                    style={{
                      width: `${Math.min(
                        100,
                        Math.round(
                          (packProgress.completedItems / Math.max(1, packProgress.totalItems)) * 100,
                        ),
                      )}%`,
                    }}
                  />
                </div>
              </div>
            )}

            <div className="mt-5 flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={onDismissRegionSetup}
                className="h-10 rounded-lg border border-white/10 px-3.5 text-xs font-medium text-slate-300 hover:text-white hover:bg-white/5 transition-colors"
              >
                {downloadingPack ? 'Cancel' : 'Skip for now'}
              </button>
              <button
                type="button"
                disabled={downloadingPack}
                onClick={() => onDownloadRegionPack(draftRegionId, draftPackMb)}
                className="h-10 rounded-lg bg-sky-500 px-4 text-xs font-semibold text-slate-950 hover:bg-sky-400 disabled:opacity-60 transition-colors flex items-center gap-1.5"
              >
                <Download className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{downloadingPack ? 'Downloading...' : 'Download & Start'}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Bottom Area: Clean Driving Controls OR Collapsible Dock + Attribution */}
      <div className="relative flex flex-col items-center justify-end gap-2">
        {isCleanDriveHud ? (
          <div className="pointer-events-none w-full flex items-end justify-between gap-3 px-1">
            <div className="pointer-events-auto flex items-center gap-2">
              <button
                type="button"
                aria-label="Steer left"
                onPointerDown={(e) => {
                  e.currentTarget.setPointerCapture(e.pointerId);
                  setDriveControl('left', true);
                }}
                onPointerUp={() => setDriveControl('left', false)}
                onPointerCancel={() => setDriveControl('left', false)}
                onLostPointerCapture={() => setDriveControl('left', false)}
                className={`touch-none select-none h-14 w-14 rounded-2xl border flex items-center justify-center shadow-xl transition-colors ${
                  activeKeys.left
                    ? 'border-sky-300 bg-sky-500/40 text-white'
                    : 'border-white/20 bg-[#0a101f]/85 text-slate-100 hover:bg-[#131d36]'
                }`}
              >
                <ArrowLeft className="h-6 w-6" aria-hidden="true" />
              </button>
              <button
                type="button"
                aria-label="Steer right"
                onPointerDown={(e) => {
                  e.currentTarget.setPointerCapture(e.pointerId);
                  setDriveControl('right', true);
                }}
                onPointerUp={() => setDriveControl('right', false)}
                onPointerCancel={() => setDriveControl('right', false)}
                onLostPointerCapture={() => setDriveControl('right', false)}
                className={`touch-none select-none h-14 w-14 rounded-2xl border flex items-center justify-center shadow-xl transition-colors ${
                  activeKeys.right
                    ? 'border-sky-300 bg-sky-500/40 text-white'
                    : 'border-white/20 bg-[#0a101f]/85 text-slate-100 hover:bg-[#131d36]'
                }`}
              >
                <ArrowRight className="h-6 w-6" aria-hidden="true" />
              </button>
            </div>

            <div className="pointer-events-auto flex items-center gap-2">
              <button
                type="button"
                aria-label="Reverse"
                onPointerDown={(e) => {
                  e.currentTarget.setPointerCapture(e.pointerId);
                  setDriveControl('backward', true);
                }}
                onPointerUp={() => setDriveControl('backward', false)}
                onPointerCancel={() => setDriveControl('backward', false)}
                onLostPointerCapture={() => setDriveControl('backward', false)}
                className={`touch-none select-none h-14 w-14 rounded-2xl border flex items-center justify-center shadow-xl transition-colors ${
                  activeKeys.backward || activeKeys.brake
                    ? 'border-amber-300 bg-amber-500/40 text-white'
                    : 'border-amber-400/40 bg-[#0a101f]/85 text-amber-200 hover:bg-amber-500/20'
                }`}
              >
                <ArrowDown className="h-6 w-6" aria-hidden="true" />
              </button>
              <button
                type="button"
                aria-label="Drive forward"
                onPointerDown={(e) => {
                  e.currentTarget.setPointerCapture(e.pointerId);
                  setDriveControl('forward', true);
                }}
                onPointerUp={() => setDriveControl('forward', false)}
                onPointerCancel={() => setDriveControl('forward', false)}
                onLostPointerCapture={() => setDriveControl('forward', false)}
                className={`touch-none select-none h-14 w-14 rounded-2xl border flex items-center justify-center shadow-xl transition-colors ${
                  activeKeys.forward
                    ? 'border-emerald-300 bg-emerald-500/45 text-white'
                    : 'border-emerald-400/45 bg-[#0a101f]/85 text-emerald-200 hover:bg-emerald-500/25'
                }`}
              >
                <ArrowUp className="h-6 w-6" aria-hidden="true" />
              </button>
            </div>
          </div>
        ) : (
          <>
            <div className="pointer-events-auto flex items-center">
              <button
                type="button"
                onClick={() => setDockCollapsed((v) => !v)}
                aria-expanded={!dockCollapsed}
                title="Toggle controls (H)"
                className="flex items-center gap-1.5 rounded-t-lg border border-b-0 border-white/10 bg-[#0a101f]/92 px-3 py-1.5 text-xs font-medium text-slate-300 hover:text-white hover:bg-[#11192e] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 whitespace-nowrap"
              >
                {dockCollapsed ? (
                  <>
                    <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Show Controls</span>
                  </>
                ) : (
                  <>
                    <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Hide Controls</span>
                  </>
                )}
              </button>
            </div>

            {!dockCollapsed && (
              <div className="pointer-events-auto w-full max-w-[940px] rounded-2xl border border-white/10 bg-[#0a101f]/92 p-3 shadow-2xl transition-opacity">
            <div className="flex flex-wrap items-center justify-between gap-2.5">
              {/* Place Search */}
              <div ref={searchPanelRef} className="relative flex-1 min-w-[210px] max-w-[330px]">
                <form onSubmit={handleSearch} className="flex items-center">
                  <div className="relative flex-1">
                    <Search
                      className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-slate-400"
                      aria-hidden="true"
                    />
                    <input
                      type="text"
                      value={searchQuery}
                      onChange={(e) => {
                        setSearchQuery(e.target.value);
                        if (searchError) setSearchError(null);
                      }}
                      placeholder="Search any city or street on OSM..."
                      aria-label="Search OpenStreetMap places"
                      className="h-10 w-full rounded-lg border border-white/10 bg-[#060913]/90 pl-8 pr-8 text-xs text-slate-100 placeholder:text-slate-500 focus:border-sky-400 focus:outline-none"
                    />
                    {searchQuery && (
                      <button
                        type="button"
                        onClick={() => {
                          setSearchQuery('');
                          setSearchResults([]);
                          setSearchError(null);
                        }}
                        aria-label="Clear search"
                        className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-slate-200"
                      >
                        <X className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                    )}
                  </div>
                  <button
                    type="submit"
                    disabled={searching}
                    className="ml-1.5 h-10 rounded-lg bg-sky-500 px-3.5 text-xs font-semibold text-slate-950 hover:bg-sky-400 disabled:opacity-60 transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-300"
                  >
                    {searching ? 'Finding...' : 'Go'}
                  </button>
                </form>

                {(searchResults.length > 0 || searchError) && (
                  <div className="absolute bottom-full left-0 right-0 mb-2 rounded-xl border border-white/10 bg-[#0a101f] p-1.5 shadow-2xl max-h-60 overflow-y-auto thin-scroll z-30">
                    {searchError ? (
                      <p className="px-3 py-2 text-xs text-amber-300">{searchError}</p>
                    ) : (
                      searchResults.map((item) => (
                        <button
                          key={item.place_id}
                          type="button"
                          onClick={() => selectSearchResult(item)}
                          className="w-full text-left flex items-start gap-2 rounded-lg px-2.5 py-2 text-xs text-slate-200 hover:bg-white/8 transition-colors"
                        >
                          <MapPin className="h-3.5 w-3.5 text-sky-400 mt-0.5 shrink-0" aria-hidden="true" />
                          <span className="line-clamp-2">{item.display_name}</span>
                        </button>
                      ))
                    )}
                  </div>
                )}
              </div>

              {/* Segmented Tab Switcher */}
              <div
                className="flex items-center gap-1 rounded-lg bg-[#060913]/90 p-1 border border-white/5"
                role="tablist"
                aria-label="Dock sections"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'explore'}
                  onClick={() => setActiveTab('explore')}
                  className={`h-8 rounded-md px-3 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                    activeTab === 'explore'
                      ? 'bg-slate-800 text-white'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  Destinations
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'styles'}
                  onClick={() => setActiveTab('styles')}
                  className={`h-8 rounded-md px-3 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                    activeTab === 'styles'
                      ? 'bg-slate-800 text-white'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  Map Style
                </button>
              </div>

              {/* Scene Toggles, Offline Mode & Zoom */}
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={onToggleForceOffline}
                  aria-pressed={forceOffline}
                  title="Switch between live OSM data and instant offline procedural 3D world"
                  className={`h-10 px-2.5 rounded-lg border text-xs font-medium flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0 ${
                    forceOffline
                      ? 'border-amber-400/50 bg-amber-500/15 text-amber-200'
                      : 'border-white/10 bg-[#060913]/80 text-slate-300 hover:text-white'
                  }`}
                >
                  {forceOffline ? (
                    <WifiOff className="h-3.5 w-3.5" aria-hidden="true" />
                  ) : (
                    <Wifi className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
                  )}
                  <span className="hidden md:inline">{forceOffline ? 'Offline 3D' : 'Online'}</span>
                </button>

                <button
                  type="button"
                  onClick={onToggleGraticule}
                  aria-pressed={showGraticule}
                  title="Toggle Latitude/Longitude Grid"
                  className={`h-10 px-2.5 rounded-lg border text-xs font-medium flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0 ${
                    showGraticule
                      ? 'border-sky-400/50 bg-sky-500/15 text-sky-300'
                      : 'border-white/10 bg-[#060913]/80 text-slate-300 hover:text-white'
                  }`}
                >
                  <Grid className="h-3.5 w-3.5" aria-hidden="true" />
                  <span className="hidden lg:inline">Grid</span>
                </button>

                <button
                  type="button"
                  onClick={onToggleAtmosphere}
                  aria-pressed={showAtmosphere}
                  title="Toggle Atmospheric Halo"
                  className={`h-10 px-2.5 rounded-lg border text-xs font-medium flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0 ${
                    showAtmosphere
                      ? 'border-sky-400/50 bg-sky-500/15 text-sky-300'
                      : 'border-white/10 bg-[#060913]/80 text-slate-300 hover:text-white'
                  }`}
                >
                  <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                  <span className="hidden lg:inline">Atmosphere</span>
                </button>

                <button
                  type="button"
                  onClick={onToggleSolarLighting}
                  aria-pressed={solarLighting}
                  title="Toggle Directional Solar Shading"
                  className={`h-10 px-2.5 rounded-lg border text-xs font-medium flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0 ${
                    solarLighting
                      ? 'border-amber-400/50 bg-amber-500/15 text-amber-300'
                      : 'border-white/10 bg-[#060913]/80 text-slate-300 hover:text-white'
                  }`}
                >
                  <Sun className="h-3.5 w-3.5" aria-hidden="true" />
                  <span className="hidden lg:inline">Solar</span>
                </button>

                <button
                  type="button"
                  onClick={onToggleAutoSpin}
                  aria-pressed={autoSpin}
                  title="Toggle Earth Rotation"
                  className={`h-10 px-2.5 rounded-lg border text-xs font-medium flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0 ${
                    autoSpin
                      ? 'border-sky-400/50 bg-sky-500/15 text-sky-300'
                      : 'border-white/10 bg-[#060913]/80 text-slate-300 hover:text-white'
                  }`}
                >
                  <Compass className="h-3.5 w-3.5" aria-hidden="true" />
                  <span className="hidden lg:inline">Spin</span>
                </button>

                <div className="flex items-center rounded-lg border border-white/10 bg-[#060913]/80 overflow-hidden">
                  <button
                    type="button"
                    onClick={onZoomIn}
                    aria-label="Zoom in"
                    title="Zoom in"
                    className="h-10 w-9 flex items-center justify-center text-slate-300 hover:text-white hover:bg-white/5 transition-colors"
                  >
                    <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                  <div className="h-5 w-px bg-white/10" aria-hidden="true" />
                  <button
                    type="button"
                    onClick={onZoomOut}
                    aria-label="Zoom out"
                    title="Zoom out"
                    className="h-10 w-9 flex items-center justify-center text-slate-300 hover:text-white hover:bg-white/5 transition-colors"
                  >
                    <Minus className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                  <div className="h-5 w-px bg-white/10" aria-hidden="true" />
                  <button
                    type="button"
                    onClick={onResetView}
                    aria-label="Reset globe view"
                    title="Reset globe view"
                    className="h-10 w-9 flex items-center justify-center text-slate-300 hover:text-white hover:bg-white/5 transition-colors"
                  >
                    <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                </div>
              </div>
            </div>

            {/* Row 2: Active Tab Content */}
            <div className="mt-2.5 pt-2.5 border-t border-white/8 flex items-center gap-1.5 overflow-x-auto thin-scroll">
              {activeTab === 'styles' ? (
                OSM_LAYERS.map((layer) => {
                  const selected = layer.id === activeLayer.id;
                  return (
                    <button
                      key={layer.id}
                      type="button"
                      onClick={() => onSelectLayer(layer)}
                      className={`h-9 px-3.5 rounded-lg text-xs font-medium transition-colors whitespace-nowrap shrink-0 border ${
                        selected
                          ? 'border-sky-400/60 bg-sky-500/20 text-white'
                          : 'border-white/8 bg-[#060913]/60 text-slate-300 hover:text-white hover:border-white/20'
                      }`}
                    >
                      {layer.shortName}
                    </button>
                  );
                })
              ) : (
                LANDMARK_PRESETS.map((city) => (
                  <button
                    key={city.id}
                    type="button"
                    onClick={() =>
                      onFlyTo(
                        city.lat,
                        city.lon,
                        city.altitudeRatio,
                        true,
                        city.localLabel ? `${city.name} (${city.localLabel})` : `${city.name}, ${city.country}`,
                        city.localLabel,
                      )
                    }
                    className={`h-9 px-3 rounded-lg border text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                      city.id === 'kadappuram'
                        ? 'border-amber-400/45 bg-amber-500/15 text-amber-200 hover:bg-amber-500/25'
                        : 'border-white/8 bg-[#060913]/60 text-slate-300 hover:text-white hover:border-sky-400/40'
                    }`}
                  >
                    {city.localLabel ? `${city.name} · ${city.localLabel}` : city.name}
                  </button>
                ))
              )}
            </div>
          </div>
            )}
          </>
        )}

        {/* Always-Visible Proper OpenStreetMap Attribution (Bottom-Right) */}
        <div className="pointer-events-auto self-end relative">
          {showAttributionInfo && (
            <div className="absolute bottom-full right-0 mb-2 w-80 max-w-[calc(100vw-2rem)] rounded-xl border border-white/15 bg-[#0a101f] p-3.5 text-xs text-slate-300 shadow-2xl z-30">
              <div className="flex items-center justify-between gap-2">
                <h2 className="font-semibold text-slate-100">Map Data &amp; Attribution</h2>
                <button
                  type="button"
                  onClick={() => setShowAttributionInfo(false)}
                  aria-label="Close attribution details"
                  className="p-1 text-slate-400 hover:text-white"
                >
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </div>
              <p className="mt-2 leading-relaxed text-slate-300">
                Geographic map data, roads, land use, and buildings are provided by{' '}
                <a
                  href="https://www.openstreetmap.org/copyright"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-sky-400 underline hover:text-sky-300"
                >
                  OpenStreetMap contributors
                </a>{' '}
                under the Open Database License (ODbL).
              </p>
              <p className="mt-2 leading-relaxed text-slate-400">
                Terrain elevation tiles from AWS Mapzen / NASA SRTM Terrarium.{' '}
                {activeLayer.styleCreditName && (
                  <>
                    Globe style:{' '}
                    <a
                      href={activeLayer.styleCreditUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-slate-200 underline hover:text-white"
                    >
                      {activeLayer.styleCreditName}
                    </a>
                    .
                  </>
                )}
              </p>
              <p className="mt-2 leading-relaxed text-slate-400">
                Drag to orbit &amp; tilt, right-drag to pan streets, scroll to zoom between space and ground level.
              </p>
            </div>
          )}

          <div className="flex items-center gap-2 rounded-lg border border-white/10 bg-[#0a101f]/90 px-3 py-1.5 text-[11px] text-slate-300 shadow-lg">
            <span>
              {activeLayer.attributionPrefix}{' '}
              <a
                href="https://www.openstreetmap.org/copyright"
                target="_blank"
                rel="noopener noreferrer"
                className="font-medium text-sky-400 underline hover:text-sky-300"
              >
                &copy; OpenStreetMap contributors
              </a>
              {activeLayer.styleCreditName && (
                <>
                  {' '}
                  <span aria-hidden="true">·</span>{' '}
                  <a
                    href={activeLayer.styleCreditUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-slate-200 underline hover:text-white"
                  >
                    {activeLayer.styleCreditName}
                  </a>
                </>
              )}
            </span>
            <button
              type="button"
              onClick={() => setShowAttributionInfo((v) => !v)}
              aria-label="OpenStreetMap license and attribution details"
              aria-expanded={showAttributionInfo}
              className="p-0.5 text-slate-400 hover:text-white transition-colors"
            >
              <Info className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
