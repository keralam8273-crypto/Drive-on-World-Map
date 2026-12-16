import { useCallback, useState } from 'react';
import GlobeCanvas, { FlyToTarget, TelemetryState } from './components/GlobeCanvas';
import GlobeOverlay from './components/GlobeOverlay';
import { OSM_LAYERS, OsmLayerConfig } from './globe/osmLayers';
import { KADAPPURAM_PRESET } from './street/regionProfile';

export default function App() {
  const [activeLayer, setActiveLayer] = useState<OsmLayerConfig>(OSM_LAYERS[0]);
  const [showGraticule, setShowGraticule] = useState(true);
  const [showAtmosphere, setShowAtmosphere] = useState(true);
  const [solarLighting, setSolarLighting] = useState(false);
  const [autoSpin, setAutoSpin] = useState(false);
  const [forceOffline, setForceOffline] = useState(false);
  const [flyTo, setFlyTo] = useState<FlyToTarget | null>(null);
  const [pinnedLabel, setPinnedLabel] = useState<string | null>(
    `${KADAPPURAM_PRESET.name} (${KADAPPURAM_PRESET.localLabel})`,
  );
  const [zoomCommand, setZoomCommand] = useState<{ delta: number; nonce: number } | null>(null);
  const [resetNonce, setResetNonce] = useState(0);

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
  });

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
    [],
  );

  const handleZoomIn = useCallback(() => {
    setZoomCommand((prev) => ({ delta: 0.52, nonce: (prev?.nonce ?? 0) + 1 }));
  }, []);

  const handleZoomOut = useCallback(() => {
    setZoomCommand((prev) => ({ delta: 1.85, nonce: (prev?.nonce ?? 0) + 1 }));
  }, []);

  const handleResetView = useCallback(() => {
    setPinnedLabel(`${KADAPPURAM_PRESET.name} (${KADAPPURAM_PRESET.localLabel})`);
    setResetNonce((n) => n + 1);
  }, []);

  return (
    <main className="relative w-screen h-screen overflow-hidden bg-[#060913]">
      <GlobeCanvas
        layer={activeLayer}
        showGraticule={showGraticule}
        showAtmosphere={showAtmosphere}
        solarLighting={solarLighting}
        autoSpin={autoSpin}
        forceOffline={forceOffline}
        flyTo={flyTo}
        zoomCommand={zoomCommand}
        resetNonce={resetNonce}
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
        onFlyTo={handleFlyTo}
        onZoomIn={handleZoomIn}
        onZoomOut={handleZoomOut}
        onResetView={handleResetView}
        telemetry={telemetry}
        pinnedLabel={pinnedLabel}
      />
    </main>
  );
}
