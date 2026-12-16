import { useCallback, useEffect, useRef, useState } from 'react';
import GlobeCanvas, { FlyToTarget, TelemetryState } from './components/GlobeCanvas';
import GlobeOverlay from './components/GlobeOverlay';
import { OSM_LAYERS, OsmLayerConfig } from './globe/osmLayers';
import { precacheElevationChunk, sampleLocalElevationGrid } from './street/elevationProvider';
import { precacheOsmChunk } from './street/osmStreetData';
import {
  CacheStats,
  clearAllBrowserCache,
  clearRegionSetupFlag,
  downloadInitialRegionPack,
  getCacheStats,
  getSavedRegionSetup,
  PackDownloadProgress,
  REGION_PACK_OPTIONS,
  saveRegionSetup,
} from './street/offlineCache';
import { classifyRegion, KADAPPURAM_PRESET } from './street/regionProfile';
import { DriveInputState } from './street/testCar';

export default function App() {
  const savedSetup = getSavedRegionSetup();
  const [activeLayer, setActiveLayer] = useState<OsmLayerConfig>(OSM_LAYERS[0]);
  const [showGraticule, setShowGraticule] = useState(true);
  const [showAtmosphere, setShowAtmosphere] = useState(true);
  const [solarLighting, setSolarLighting] = useState(false);
  const [autoSpin, setAutoSpin] = useState(false);
  const [forceOffline, setForceOffline] = useState(false);

  const [driveMode, setDriveMode] = useState(false);
  const [followCar, setFollowCar] = useState(true);
  const [driveWakeNonce, setDriveWakeNonce] = useState(0);
  const [recenterCarNonce, setRecenterCarNonce] = useState(0);
  const driveInputRef = useRef<DriveInputState>({
    forward: false,
    backward: false,
    left: false,
    right: false,
    brake: false,
  });

  const [flyTo, setFlyTo] = useState<FlyToTarget | null>(null);
  const [pinnedLabel, setPinnedLabel] = useState<string | null>(
    `${KADAPPURAM_PRESET.name} (${KADAPPURAM_PRESET.localLabel})`,
  );
  const [zoomCommand, setZoomCommand] = useState<{ delta: number; nonce: number } | null>(null);
  const [resetNonce, setResetNonce] = useState(0);
  const [cacheClearNonce, setCacheClearNonce] = useState(0);

  const [regionSetupOpen, setRegionSetupOpen] = useState(() => savedSetup === null);
  const [selectedRegionId, setSelectedRegionId] = useState(() => savedSetup?.regionId || 'kadappuram');
  const [packSizeMb, setPackSizeMb] = useState<number>(() => (savedSetup && savedSetup.packMb > 0 ? savedSetup.packMb : 6));
  const [cacheStats, setCacheStats] = useState<CacheStats | null>(null);
  const [downloadingPack, setDownloadingPack] = useState(false);
  const [packProgress, setPackProgress] = useState<PackDownloadProgress | null>(null);
  const packAbortRef = useRef<AbortController | null>(null);

  const [telemetry, setTelemetry] = useState<TelemetryState>({
    cursorLat: null,
    cursorLon: null,
    cursorTile: null,
    centerLat: 14,
    centerLon: 72,
    altitudeKm: 10512,
    activeZoom: 2,
    loadedTiles: 0,
    loadingTiles: 0,
    viewMode: 'orbital',
    streetStatus: 'idle',
    streetStatusDetail: null,
    elevationSource: null,
    regionLabel: null,
    buildingCount: 0,
    carSpeedKmh: 0,
  });

  const refreshCacheStats = useCallback(async () => {
    const stats = await getCacheStats();
    setCacheStats(stats);
  }, []);

  useEffect(() => {
    void refreshCacheStats();
    const id = window.setInterval(() => {
      void refreshCacheStats();
    }, 4500);
    return () => window.clearInterval(id);
  }, [refreshCacheStats]);

  const resetDriveInputs = useCallback(() => {
    driveInputRef.current.forward = false;
    driveInputRef.current.backward = false;
    driveInputRef.current.left = false;
    driveInputRef.current.right = false;
    driveInputRef.current.brake = false;
  }, []);

  const handleSetDriveInput = useCallback((key: keyof DriveInputState, active: boolean) => {
    if (driveInputRef.current[key] !== active) {
      driveInputRef.current[key] = active;
      if (active) {
        setDriveWakeNonce((n) => n + 1);
      }
    }
  }, []);

  const handleToggleDriveMode = useCallback(() => {
    resetDriveInputs();
    setDriveMode((prev) => !prev);
  }, [resetDriveInputs]);

  const handleExitDriveMode = useCallback(() => {
    resetDriveInputs();
    setDriveMode(false);
  }, [resetDriveInputs]);

  const handleFlyTo = useCallback(
    (
      lat: number,
      lon: number,
      altitudeRatio: number,
      showMarker = true,
      label?: string,
      localLabel?: string,
    ) => {
      setAutoSpin(false);
      resetDriveInputs();
      setDriveMode(false);
      setPinnedLabel(showMarker && label ? label : null);
      setFlyTo((prev) => ({
        lat,
        lon,
        altitudeRatio,
        showMarker,
        label,
        localLabel,
        nonce: (prev?.nonce ?? 0) + 1,
      }));
    },
    [resetDriveInputs],
  );

  const handleZoomIn = useCallback(() => {
    setZoomCommand((prev) => ({ delta: 0.52, nonce: (prev?.nonce ?? 0) + 1 }));
  }, []);

  const handleZoomOut = useCallback(() => {
    setZoomCommand((prev) => ({ delta: 1.85, nonce: (prev?.nonce ?? 0) + 1 }));
  }, []);

  const handleResetView = useCallback(() => {
    packAbortRef.current?.abort();
    setDownloadingPack(false);
    setPackProgress(null);
    resetDriveInputs();
    setDriveMode(false);
    setFollowCar(true);
    setForceOffline(false);
    setAutoSpin(false);
    setSolarLighting(false);
    setShowGraticule(true);
    setShowAtmosphere(true);
    setActiveLayer(OSM_LAYERS[0]);
    clearRegionSetupFlag();
    setPinnedLabel(`${KADAPPURAM_PRESET.name} (${KADAPPURAM_PRESET.localLabel})`);
    setResetNonce((n) => n + 1);
  }, [resetDriveInputs]);

  const handleClearCache = useCallback(async () => {
    packAbortRef.current?.abort();
    setDownloadingPack(false);
    setPackProgress(null);
    await clearAllBrowserCache();
    await refreshCacheStats();
    setCacheClearNonce((n) => n + 1);
  }, [refreshCacheStats]);

  const handleDismissRegionSetup = useCallback(() => {
    packAbortRef.current?.abort();
    setDownloadingPack(false);
    saveRegionSetup(selectedRegionId, 0);
    setRegionSetupOpen(false);
  }, [selectedRegionId]);

  const handleDownloadRegionPack = useCallback(
    async (regionId: string, mb: number) => {
      const regionOpt = REGION_PACK_OPTIONS.find((r) => r.id === regionId) || REGION_PACK_OPTIONS[0];
      setSelectedRegionId(regionOpt.id);
      setPackSizeMb(mb);
      packAbortRef.current?.abort();
      const ctrl = new AbortController();
      packAbortRef.current = ctrl;
      setDownloadingPack(true);

      try {
        await downloadInitialRegionPack(
          regionOpt,
          activeLayer,
          mb * 1024 * 1024,
          async (lat, lon) => {
            const elev = await sampleLocalElevationGrid(lat, lon, 680, 76, false);
            const prof = classifyRegion(lat, lon, elev.meanRawElev);
            return precacheOsmChunk(lat, lon, prof, elev);
          },
          (lat, lon) => precacheElevationChunk(lat, lon),
          (prog) => {
            if (!ctrl.signal.aborted) {
              setPackProgress(prog);
            }
          },
          ctrl.signal,
        );
        if (!ctrl.signal.aborted) {
          saveRegionSetup(regionOpt.id, mb);
          await refreshCacheStats();
          setRegionSetupOpen(false);
          const label = regionOpt.localLabel
            ? `${regionOpt.name} (${regionOpt.localLabel})`
            : `${regionOpt.name}, ${regionOpt.country}`;
          handleFlyTo(regionOpt.lat, regionOpt.lon, regionOpt.altitudeRatio, true, label, regionOpt.localLabel);
        }
      } finally {
        if (!ctrl.signal.aborted) {
          setDownloadingPack(false);
        }
      }
    },
    [activeLayer, handleFlyTo, refreshCacheStats],
  );

  return (
    <main className="relative w-screen h-screen overflow-hidden bg-[#060913]">
      <GlobeCanvas
        layer={activeLayer}
        showGraticule={showGraticule}
        showAtmosphere={showAtmosphere}
        solarLighting={solarLighting}
        autoSpin={autoSpin}
        forceOffline={forceOffline}
        driveMode={driveMode}
        followCar={followCar}
        driveInputRef={driveInputRef}
        driveWakeNonce={driveWakeNonce}
        recenterCarNonce={recenterCarNonce}
        onExitDriveMode={handleExitDriveMode}
        flyTo={flyTo}
        zoomCommand={zoomCommand}
        resetNonce={resetNonce}
        cacheClearNonce={cacheClearNonce}
        onTelemetry={setTelemetry}
      />

      <GlobeOverlay
        activeLayer={activeLayer}
        onSelectLayer={setActiveLayer}
        showGraticule={showGraticule}
        onToggleGraticule={() => setShowGraticule((v) => !v)}
        showAtmosphere={showAtmosphere}
        onToggleAtmosphere={() => setShowAtmosphere((v) => !v)}
        solarLighting={solarLighting}
        onToggleSolarLighting={() => setSolarLighting((v) => !v)}
        autoSpin={autoSpin}
        onToggleAutoSpin={() => setAutoSpin((v) => !v)}
        forceOffline={forceOffline}
        onToggleForceOffline={() => setForceOffline((v) => !v)}
        driveMode={driveMode}
        onToggleDriveMode={handleToggleDriveMode}
        followCar={followCar}
        onToggleFollowCar={() => setFollowCar((v) => !v)}
        onRecenterCar={() => setRecenterCarNonce((n) => n + 1)}
        onSetDriveInput={handleSetDriveInput}
        onResetDriveInputs={resetDriveInputs}
        onFlyTo={handleFlyTo}
        onZoomIn={handleZoomIn}
        onZoomOut={handleZoomOut}
        onResetView={handleResetView}
        cacheStats={cacheStats}
        onClearCache={() => void handleClearCache()}
        regionSetupOpen={regionSetupOpen}
        onOpenRegionSetup={() => setRegionSetupOpen(true)}
        onDismissRegionSetup={handleDismissRegionSetup}
        selectedRegionId={selectedRegionId}
        packSizeMb={packSizeMb}
        downloadingPack={downloadingPack}
        packProgress={packProgress}
        onDownloadRegionPack={(regionId, mb) => void handleDownloadRegionPack(regionId, mb)}
        telemetry={telemetry}
        pinnedLabel={pinnedLabel}
      />
    </main>
  );
}
