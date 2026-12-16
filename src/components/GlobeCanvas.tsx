import { MutableRefObject, useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { OsmLayerConfig } from '../globe/osmLayers';
import {
  EARTH_RADIUS_KM,
  GLOBE_RADIUS,
  latLonToTile,
  latLonToVector3,
  TileCoord,
  vector3ToLatLon,
} from '../globe/projection';
import {
  createAtmosphereMesh,
  createGlobeCore,
  createGraticuleGroup,
  createLocationMarker,
  createStarfield,
} from '../globe/sceneParts';
import { OsmTileManager, TileStats } from '../globe/tileManager';
import { ElevationField, latLonToLocalMeters, localMetersToLatLon, sampleLocalElevationGrid } from '../street/elevationProvider';
import { fetchOsmStreetData, StreetWorldData } from '../street/osmStreetData';
import { classifyRegion, KADAPPURAM_PRESET } from '../street/regionProfile';
import { buildStreetWorld, createProvisionalGround, StreetBeaconSpec, StreetWorldHandle } from '../street/streetWorldBuilder';
import { prefetchStreetTiles } from '../street/streetTileUnderlay';
import { createTestCar, DriveInputState, findNearestRoadSpawn } from '../street/testCar';

export interface FlyToTarget {
  lat: number;
  lon: number;
  altitudeRatio: number;
  showMarker?: boolean;
  label?: string;
  localLabel?: string;
  nonce: number;
}

export interface TelemetryState {
  cursorLat: number | null;
  cursorLon: number | null;
  cursorTile: TileCoord | null;
  centerLat: number;
  centerLon: number;
  altitudeKm: number;
  activeZoom: number;
  loadedTiles: number;
  loadingTiles: number;
  viewMode: 'orbital' | 'street';
  streetStatus: 'idle' | 'loading' | 'overpass' | 'procedural';
  streetStatusDetail: string | null;
  elevationSource: 'terrarium' | 'procedural' | null;
  regionLabel: string | null;
  buildingCount: number;
  carSpeedKmh: number;
}

interface GlobeCanvasProps {
  layer: OsmLayerConfig;
  showGraticule: boolean;
  showAtmosphere: boolean;
  solarLighting: boolean;
  autoSpin: boolean;
  forceOffline: boolean;
  driveMode: boolean;
  followCar: boolean;
  driveInputRef: MutableRefObject<DriveInputState>;
  driveWakeNonce: number;
  recenterCarNonce: number;
  onExitDriveMode: () => void;
  flyTo: FlyToTarget | null;
  zoomCommand: { delta: number; nonce: number } | null;
  resetNonce: number;
  cacheClearNonce: number;
  onTelemetry: (telemetry: TelemetryState) => void;
}

const MIN_ORBITAL_ALTITUDE = GLOBE_RADIUS * 0.00024; // ~1.53 km handoff threshold
const MAX_ORBITAL_ALTITUDE = GLOBE_RADIUS * 4.2; // ~26,750 km orbital view
const STREET_HANDOFF_KM = 1.85;
const STREET_EXIT_METERS = 1950;
const STREET_MIN_DIST = 10;
const STREET_MAX_DIST = 2050;

const _raycaster = new THREE.Raycaster();
const _ndc = new THREE.Vector2();
const _globeSphere = new THREE.Sphere(new THREE.Vector3(0, 0, 0), GLOBE_RADIUS);
const _groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
const _hitPoint = new THREE.Vector3();
const _targetDir = new THREE.Vector3();
const _currentDir = new THREE.Vector3();
const _quat = new THREE.Quaternion();
const _prevCamPos = new THREE.Vector3();
const _spaceColor = new THREE.Color(0x060913);
const _skyHorizonColor = new THREE.Color(0xcce7fc);
const _bgColorWork = new THREE.Color();

function createDaySkyDome(): {
  mesh: THREE.Mesh<THREE.SphereGeometry, THREE.ShaderMaterial>;
  dispose: () => void;
} {
  const geom = new THREE.SphereGeometry(2600, 32, 20);
  const mat = new THREE.ShaderMaterial({
    uniforms: {
      topColor: { value: new THREE.Color(0x4b91dc) },
      horizonColor: { value: new THREE.Color(0xcce7fc) },
      groundColor: { value: new THREE.Color(0x4e8b44) },
    },
    vertexShader: `
      varying vec3 vLocalPos;
      void main() {
        vLocalPos = position;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      uniform vec3 topColor;
      uniform vec3 horizonColor;
      uniform vec3 groundColor;
      varying vec3 vLocalPos;
      void main() {
        float h = normalize(vLocalPos).y;
        vec3 col = h >= 0.0
          ? mix(horizonColor, topColor, pow(clamp(h, 0.0, 1.0), 0.55))
          : mix(horizonColor, groundColor, clamp(-h * 3.0, 0.0, 1.0));
        gl_FragColor = vec4(col, 1.0);
      }
    `,
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
  });
  const mesh = new THREE.Mesh(geom, mat);
  mesh.name = 'DaytimeSkyDome';
  mesh.renderOrder = -10;
  return {
    mesh,
    dispose: () => {
      geom.dispose();
      mat.dispose();
    },
  };
}

export default function GlobeCanvas({
  layer,
  showGraticule,
  showAtmosphere,
  solarLighting,
  autoSpin,
  forceOffline,
  driveMode,
  followCar,
  driveInputRef,
  driveWakeNonce,
  recenterCarNonce,
  onExitDriveMode,
  flyTo,
  zoomCommand,
  resetNonce,
  cacheClearNonce,
  onTelemetry,
}: GlobeCanvasProps) {
  const mountRef = useRef<HTMLDivElement | null>(null);
  const [contextLost, setContextLost] = useState(false);

  const layerRef = useRef(layer);
  const showGraticuleRef = useRef(showGraticule);
  const showAtmosphereRef = useRef(showAtmosphere);
  const solarLightingRef = useRef(solarLighting);
  const autoSpinRef = useRef(autoSpin);
  const forceOfflineRef = useRef(forceOffline);
  const driveModeRef = useRef(driveMode);
  const followCarRef = useRef(followCar);
  const onExitDriveModeRef = useRef(onExitDriveMode);
  const onTelemetryRef = useRef(onTelemetry);

  layerRef.current = layer;
  showGraticuleRef.current = showGraticule;
  showAtmosphereRef.current = showAtmosphere;
  solarLightingRef.current = solarLighting;
  autoSpinRef.current = autoSpin;
  forceOfflineRef.current = forceOffline;
  driveModeRef.current = driveMode;
  followCarRef.current = followCar;
  onExitDriveModeRef.current = onExitDriveMode;
  onTelemetryRef.current = onTelemetry;

  const engineRef = useRef<{
    setLayer: (next: OsmLayerConfig) => void;
    setGraticule: (v: boolean) => void;
    setAtmosphere: (v: boolean) => void;
    setSolarLighting: (v: boolean) => void;
    setAutoSpin: (v: boolean) => void;
    setDriveMode: (v: boolean) => void;
    recenterCar: () => void;
    wakeLoop: () => void;
    reloadStreetIfActive: () => void;
    startFlyTo: (target: FlyToTarget) => void;
    nudgeZoom: (factor: number) => void;
    resetView: () => void;
  } | null>(null);

  useEffect(() => {
    const container = mountRef.current;
    if (!container) return;

    const isSoftwareGl = (() => {
      const probe = document.createElement('canvas').getContext('webgl2');
      if (!probe) return true;
      const ext = probe.getExtension('WEBGL_debug_renderer_info');
      const param = ext ? ext.UNMASKED_RENDERER_WEBGL : probe.RENDERER;
      const gpu = String(probe.getParameter(param));
      probe.getExtension('WEBGL_lose_context')?.loseContext();
      return /SwiftShader|llvmpipe|softpipe|Software|Basic Render/i.test(gpu);
    })();

    const width = container.clientWidth || window.innerWidth;
    const height = container.clientHeight || window.innerHeight;

    const renderer = new THREE.WebGLRenderer({
      antialias: !isSoftwareGl,
      powerPreference: 'high-performance',
    });
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.05;
    renderer.setPixelRatio(isSoftwareGl ? 1 : Math.min(window.devicePixelRatio, 2));
    renderer.setSize(width, height);
    renderer.shadowMap.enabled = !isSoftwareGl;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    container.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    scene.background = _spaceColor.clone();

    const streetFog = new THREE.FogExp2(0xcce7fc, 0.00265);

    const pmremGenerator = new THREE.PMREMGenerator(renderer);
    const envTexture = pmremGenerator.fromScene(new RoomEnvironment(), 0.04).texture;
    scene.environment = envTexture;
    scene.environmentIntensity = 0.35;
    pmremGenerator.dispose();

    const camera = new THREE.PerspectiveCamera(44, width / height, 1.0, 12000);
    // Start facing South Asia / Indian Ocean so Kadappuram pin is centered in orbital view
    latLonToVector3(14, 72, GLOBE_RADIUS * 2.65, camera.position);
    camera.lookAt(0, 0, 0);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = !isSoftwareGl;
    controls.dampingFactor = 0.08;
    controls.enablePan = false;
    controls.minDistance = GLOBE_RADIUS + MIN_ORBITAL_ALTITUDE;
    controls.maxDistance = GLOBE_RADIUS + MAX_ORBITAL_ALTITUDE;
    controls.rotateSpeed = 0.6;
    controls.zoomSpeed = 0.25;
    controls.autoRotate = !isSoftwareGl && autoSpinRef.current;
    controls.autoRotateSpeed = 0.35;

    // Lighting rig: dual-purpose orbital + daytime street sunlight with soft shadows
    const hemiLight = new THREE.HemisphereLight(0xdbeafe, 0x3b483d, 2.25);
    scene.add(hemiLight);

    const keyLight = new THREE.DirectionalLight(0xfff4dc, 0.7);
    keyLight.position.set(3200, 1600, 3600);
    keyLight.shadow.mapSize.set(isSoftwareGl ? 1024 : 2048, isSoftwareGl ? 1024 : 2048);
    keyLight.shadow.camera.near = 10;
    keyLight.shadow.camera.far = 960;
    keyLight.shadow.camera.left = -260;
    keyLight.shadow.camera.right = 260;
    keyLight.shadow.camera.top = 260;
    keyLight.shadow.camera.bottom = -260;
    keyLight.shadow.bias = -0.0004;
    keyLight.shadow.normalBias = 0.06;
    scene.add(keyLight);
    scene.add(keyLight.target);

    const rimLight = new THREE.DirectionalLight(0x60a5fa, 0.35);
    rimLight.position.set(-2800, -1200, -2400);
    scene.add(rimLight);

    // Orbital Globe Root
    const starfield = createStarfield();
    scene.add(starfield.points);

    const globeGroup = new THREE.Group();
    globeGroup.name = 'EarthGlobeRoot';
    scene.add(globeGroup);

    const core = createGlobeCore(layerRef.current.polarColor);
    globeGroup.add(core.group);

    const atmosphere = createAtmosphereMesh(layerRef.current.atmosphereColor);
    atmosphere.mesh.visible = showAtmosphereRef.current;
    globeGroup.add(atmosphere.mesh);

    const graticule = createGraticuleGroup();
    graticule.group.visible = showGraticuleRef.current;
    globeGroup.add(graticule.group);

    const marker = createLocationMarker();
    // Pre-mark Kadappuram on globe launch
    marker.setLatLon(KADAPPURAM_PRESET.lat, KADAPPURAM_PRESET.lon);
    globeGroup.add(marker.group);

    // Street-Level World Root
    const streetRoot = new THREE.Group();
    streetRoot.name = 'StreetWorldRoot';
    streetRoot.visible = false;
    scene.add(streetRoot);

    const skyDome = createDaySkyDome();
    streetRoot.add(skyDome.mesh);

    // Permanent green loading ground surface so chunk edges or loading patches never flash white/blue
    const greenApronGeom = new THREE.CircleGeometry(2800, 36);
    greenApronGeom.rotateX(-Math.PI / 2);
    const greenApronMat = new THREE.MeshStandardMaterial({
      color: 0x4d8a43,
      roughness: 0.96,
      metalness: 0.0,
    });
    const greenApronMesh = new THREE.Mesh(greenApronGeom, greenApronMat);
    greenApronMesh.name = 'GreenLoadingGroundApron';
    greenApronMesh.position.y = -0.22;
    greenApronMesh.receiveShadow = true;
    streetRoot.add(greenApronMesh);

    const testCar = createTestCar();
    testCar.group.visible = false;
    streetRoot.add(testCar.group);

    let frameId = 0;
    let renderBusy = false;
    let renderDirty = false;
    let disposed = false;

    const maxAnisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
    const tileManager = new OsmTileManager(layerRef.current, maxAnisotropy, () => {
      requestRender();
    });
    globeGroup.add(tileManager.group);

    if (!isSoftwareGl) {
      renderer.compile(scene, camera);
    }

    // View mode & street streaming state (fixed session origin so chunks mount seamlessly without moving the player)
    let viewMode: 'orbital' | 'street' = 'orbital';
    let streetAnchorLat = KADAPPURAM_PRESET.lat;
    let streetAnchorLon = KADAPPURAM_PRESET.lon;
    let sessionBaseElev: number | undefined;
    let activeChunkOffsetX = 0;
    let activeChunkOffsetZ = 0;
    let streetLoadId = 0;
    let activeStreetWorld: StreetWorldHandle | null = null;
    let provisionalGround: StreetWorldHandle | null = null;
    let activeStreetData: StreetWorldData | null = null;
    let activeElevation: ElevationField | null = null;
    let activeStreetMarker: { title: string; subtitle?: string; lat: number; lon: number } | null = null;

    interface AheadPreloadState {
      gen: number;
      targetLat: number;
      targetLon: number;
      dirX: number;
      dirZ: number;
      ready: boolean;
      built: StreetWorldHandle | null;
      data: StreetWorldData | null;
      elevation: ElevationField | null;
    }
    let preloadGen = 0;
    let aheadPreload: AheadPreloadState | null = null;

    const clearProvisionalGround = () => {
      if (provisionalGround) {
        streetRoot.remove(provisionalGround.group);
        provisionalGround.dispose();
        provisionalGround = null;
      }
    };

    const clearAheadPreload = (disposeBuilt = true) => {
      preloadGen += 1;
      if (aheadPreload) {
        if (disposeBuilt && aheadPreload.built) {
          aheadPreload.built.dispose();
        }
        aheadPreload = null;
      }
    };

    let streetStatus: TelemetryState['streetStatus'] = 'idle';
    let streetStatusDetail: string | null = null;
    let elevationSource: TelemetryState['elevationSource'] = null;
    let regionLabel: string | null = null;
    let buildingCount = 0;
    let carSpeedKmh = 0;
    let pendingCarRoadSnap = false;
    let carPlacedInStreet = false;
    let chunkRevealProgress = 1;
    let chunkRevealIsSwap = false;
    let usingCatchupLoad = false;
    let userOrbiting = false;
    let lastOrbitDragMs = 0;

    const applyLightingForMode = (mode: 'orbital' | 'street', solar: boolean, altKm: number) => {
      if (mode === 'street') {
        hemiLight.color.setHex(0xbbe1ff);
        hemiLight.groundColor.setHex(0x5b6a54);
        hemiLight.intensity = 1.2;
        keyLight.color.setHex(0xfff4dc);
        keyLight.intensity = 2.25;
        keyLight.castShadow = !isSoftwareGl;
        rimLight.intensity = 0.2;
        scene.environmentIntensity = 0.25;
        scene.background = _skyHorizonColor;
        scene.fog = streetFog;
        starfield.points.visible = false;
        return;
      }

      // Orbital mode
      keyLight.castShadow = false;
      keyLight.position.set(3200, 1600, 3600);
      keyLight.target.position.set(0, 0, 0);
      scene.fog = null;
      starfield.points.visible = altKm > 2.2;

      const skyBlend = THREE.MathUtils.clamp((3.4 - altKm) / 1.6, 0, 1);
      _bgColorWork.copy(_spaceColor).lerp(_skyHorizonColor, skyBlend);
      scene.background = _bgColorWork;

      if (solar) {
        hemiLight.color.setHex(0xdbeafe);
        hemiLight.groundColor.setHex(0x1e293b);
        hemiLight.intensity = 0.45;
        keyLight.intensity = 2.6;
        rimLight.intensity = 0.45;
        scene.environmentIntensity = 0.15;
      } else {
        hemiLight.color.setHex(0xdbeafe);
        hemiLight.groundColor.setHex(0x1e293b);
        hemiLight.intensity = 2.35;
        keyLight.intensity = 0.65;
        rimLight.intensity = 0.25;
        scene.environmentIntensity = 0.35;
      }
    };
    applyLightingForMode('orbital', solarLightingRef.current, 10500);

    const flyState = {
      active: false,
      targetDir: new THREE.Vector3(),
      targetDist: GLOBE_RADIUS * 2.65,
      pendingStreetAltMeters: null as number | null,
      pendingStreetTilt: false,
    };

    const zoomState = {
      active: false,
      targetDist: camera.position.length(),
    };

    let cursorLat: number | null = null;
    let cursorLon: number | null = null;
    let lastTelemetryPush = 0;

    const focusChaseCameraOnCar = (smoothResetDist = true) => {
      const { x, y, z, heading } = testCar.state;
      controls.target.set(x, y + 1.4, z);
      if (smoothResetDist) {
        const rearX = Math.sin(heading);
        const rearZ = Math.cos(heading);
        camera.position.set(x + rearX * 22, y + 9.2, z + rearZ * 22);
      }
      controls.update();
      zoomState.active = false;
      zoomState.targetDist = camera.position.distanceTo(controls.target);
    };

    const snapCarToNearestRoad = (repositionChaseCam: boolean) => {
      const spawn = findNearestRoadSpawn(
        controls.target.x,
        controls.target.z,
        activeStreetData?.roads || [],
        activeElevation,
        activeChunkOffsetX,
        activeChunkOffsetZ,
      );
      testCar.placeAt(spawn.x, spawn.z, spawn.heading, spawn.y);
      testCar.group.visible = true;
      carPlacedInStreet = true;
      pendingCarRoadSnap = false;
      carSpeedKmh = 0;
      if (repositionChaseCam && followCarRef.current) {
        focusChaseCameraOnCar(true);
      }
    };

    const computeBeaconsForCenter = (lat: number, lon: number, halfExtent: number): StreetBeaconSpec[] => {
      const beacons: StreetBeaconSpec[] = [];
      const [kx, kz] = latLonToLocalMeters(KADAPPURAM_PRESET.lat, KADAPPURAM_PRESET.lon, lat, lon);
      if (Math.hypot(kx, kz) <= halfExtent - 35) {
        beacons.push({
          title: KADAPPURAM_PRESET.name,
          subtitle: KADAPPURAM_PRESET.localLabel,
          x: kx,
          z: kz,
        });
      }

      if (activeStreetMarker) {
        const isKadappuramMarker =
          Math.abs(activeStreetMarker.lat - KADAPPURAM_PRESET.lat) < 0.002 &&
          Math.abs(activeStreetMarker.lon - KADAPPURAM_PRESET.lon) < 0.002;
        if (!isKadappuramMarker) {
          const [mx, mz] = latLonToLocalMeters(activeStreetMarker.lat, activeStreetMarker.lon, lat, lon);
          if (Math.hypot(mx, mz) <= halfExtent - 35) {
            beacons.push({
              title: activeStreetMarker.title,
              subtitle: activeStreetMarker.subtitle,
              x: mx,
              z: mz,
            });
          }
        }
      }
      return beacons;
    };

    const swapStreetWorldInstance = (
      built: StreetWorldHandle,
      data: StreetWorldData,
      elevation: ElevationField,
      regionLabelText: string,
      newLat: number,
      newLon: number,
      isChunkSwap: boolean,
    ) => {
      if (sessionBaseElev === undefined) {
        sessionBaseElev = elevation.baseElevUsed;
      }

      // Position new chunk at its metric offset from the fixed street session origin
      // so the car, player, heading, and camera never jump or shift when chunks stream in
      const [gx, gz] = isChunkSwap
        ? latLonToLocalMeters(newLat, newLon, streetAnchorLat, streetAnchorLon)
        : [0, 0];
      activeChunkOffsetX = gx;
      activeChunkOffsetZ = gz;
      built.group.position.set(gx, 0, gz);

      clearProvisionalGround();
      if (activeStreetWorld) {
        streetRoot.remove(activeStreetWorld.group);
        activeStreetWorld.dispose();
        activeStreetWorld = null;
      }

      activeStreetWorld = built;
      activeStreetData = data;
      activeElevation = elevation;
      chunkRevealProgress = 0;
      chunkRevealIsSwap = isChunkSwap;
      built.setRevealProgress?.(0, isChunkSwap);
      streetRoot.add(built.group);

      usingCatchupLoad = false;
      streetStatus = data.source;
      streetStatusDetail =
        data.source === 'overpass'
          ? `Live OSM · ${data.sourceMirror || 'Overpass'}`
          : forceOfflineRef.current || !navigator.onLine
            ? 'Offline · Coordinate 3D World'
            : 'Fallback · Coordinate 3D World';
      elevationSource = elevation.source;
      regionLabel = regionLabelText;
      buildingCount = data.buildings.length;

      // Never teleport or re-spawn the car once already placed in the street session
      if (
        driveModeRef.current &&
        pendingCarRoadSnap &&
        !carPlacedInStreet &&
        Math.abs(testCar.state.speedMps) < 0.3 &&
        Math.hypot(testCar.state.x, testCar.state.z) < 1.0
      ) {
        pendingCarRoadSnap = false;
        snapCarToNearestRoad(true);
      } else if (!driveModeRef.current && !isChunkSwap) {
        const groundY = Math.max(
          0.1,
          elevation.sampleHeight(controls.target.x - activeChunkOffsetX, controls.target.z - activeChunkOffsetZ),
        );
        controls.target.y = groundY;
      }

      requestRender();
      pushTelemetry(true);
    };

    const startAheadPreload = async (
      targetLat: number,
      targetLon: number,
      dirX: number,
      dirZ: number,
    ) => {
      const gen = ++preloadGen;
      if (aheadPreload) {
        if (aheadPreload.built) aheadPreload.built.dispose();
      }
      const state: AheadPreloadState = {
        gen,
        targetLat,
        targetLon,
        dirX,
        dirZ,
        ready: false,
        built: null,
        data: null,
        elevation: null,
      };
      aheadPreload = state;

      const offlineNow = forceOfflineRef.current || !navigator.onLine;
      prefetchStreetTiles(targetLat, targetLon, 680, layerRef.current, offlineNow);

      const elevation = await sampleLocalElevationGrid(
        targetLat,
        targetLon,
        680,
        76,
        offlineNow,
        sessionBaseElev,
      );
      if (disposed || gen !== preloadGen || viewMode !== 'street') return;

      const region = classifyRegion(targetLat, targetLon, elevation.meanRawElev);
      const [targetOffX, targetOffZ] = latLonToLocalMeters(targetLat, targetLon, streetAnchorLat, streetAnchorLon);
      const driveHint = driveModeRef.current
        ? {
            localX: testCar.state.x - targetOffX,
            localZ: testCar.state.z - targetOffZ,
            heading: testCar.state.heading,
            active: true,
          }
        : undefined;
      const data = await fetchOsmStreetData(
        targetLat,
        targetLon,
        680,
        region,
        elevation,
        offlineNow,
        undefined,
        driveHint,
      );
      if (disposed || gen !== preloadGen || viewMode !== 'street') return;

      const beacons = computeBeaconsForCenter(targetLat, targetLon, elevation.halfExtent);
      const built = buildStreetWorld(data, elevation, region, {
        layer: layerRef.current,
        tileLookup: tileManager,
        forceOffline: offlineNow,
        onTextureUpdate: requestRender,
        beacons,
      });

      if (disposed || gen !== preloadGen || viewMode !== 'street') {
        built.dispose();
        return;
      }

      state.elevation = elevation;
      state.data = data;
      state.built = built;
      state.ready = true;
    };

    const loadStreetArea = async (
      lat: number,
      lon: number,
      isChunkSwap = false,
      bypassOverpassCatchup = false,
    ) => {
      const reqId = ++streetLoadId;
      clearAheadPreload(true);
      usingCatchupLoad = bypassOverpassCatchup;

      if (!isChunkSwap) {
        streetAnchorLat = lat;
        streetAnchorLon = lon;
        sessionBaseElev = undefined;
        activeChunkOffsetX = 0;
        activeChunkOffsetZ = 0;
      }

      const offlineNow = forceOfflineRef.current || !navigator.onLine || bypassOverpassCatchup;
      streetStatus = 'loading';
      streetStatusDetail = offlineNow
        ? 'Generating coordinate 3D terrain...'
        : 'Sampling elevation & querying Overpass...';
      pushTelemetry(true);

      const elevation = await sampleLocalElevationGrid(
        lat,
        lon,
        680,
        76,
        offlineNow,
        isChunkSwap ? sessionBaseElev : undefined,
      );
      if (disposed || reqId !== streetLoadId) return;

      const region = classifyRegion(lat, lon, elevation.meanRawElev);
      const [targetOffX, targetOffZ] = isChunkSwap
        ? latLonToLocalMeters(lat, lon, streetAnchorLat, streetAnchorLon)
        : [0, 0];
      const driveHint = driveModeRef.current
        ? {
            localX: testCar.state.x - targetOffX,
            localZ: testCar.state.z - targetOffZ,
            heading: testCar.state.heading,
            active: true,
          }
        : undefined;
      const data = await fetchOsmStreetData(
        lat,
        lon,
        680,
        region,
        elevation,
        offlineNow,
        (statusMsg) => {
          if (disposed || reqId !== streetLoadId) return;
          streetStatusDetail = statusMsg;
          pushTelemetry(true);
        },
        driveHint,
      );
      if (disposed || reqId !== streetLoadId) return;

      const beacons = computeBeaconsForCenter(lat, lon, elevation.halfExtent);
      const built = buildStreetWorld(data, elevation, region, {
        layer: layerRef.current,
        tileLookup: tileManager,
        forceOffline: offlineNow,
        onTextureUpdate: requestRender,
        beacons,
      });

      if (disposed || reqId !== streetLoadId) {
        built.dispose();
        return;
      }

      swapStreetWorldInstance(built, data, elevation, region.label, lat, lon, isChunkSwap);
    };

    const enterStreetMode = (lat: number, lon: number, targetAltMeters: number, tilted = true) => {
      viewMode = 'street';
      streetAnchorLat = lat;
      streetAnchorLon = lon;
      sessionBaseElev = undefined;
      activeChunkOffsetX = 0;
      activeChunkOffsetZ = 0;
      carPlacedInStreet = false;
      pendingCarRoadSnap = false;
      globeGroup.visible = false;
      streetRoot.visible = true;

      clearAheadPreload(true);
      if (activeStreetWorld) {
        streetRoot.remove(activeStreetWorld.group);
        activeStreetWorld.dispose();
        activeStreetWorld = null;
      }
      activeStreetData = null;
      activeElevation = null;

      // Immediately mount live 2D OSM tile ground so transitions never show blank sky/void
      clearProvisionalGround();
      const regionGuess = classifyRegion(lat, lon, 15);
      provisionalGround = createProvisionalGround(
        lat,
        lon,
        680,
        layerRef.current,
        regionGuess,
        tileManager,
        forceOfflineRef.current || !navigator.onLine,
        requestRender,
      );
      streetRoot.add(provisionalGround.group);

      controls.enablePan = true;
      controls.screenSpacePanning = false;
      controls.autoRotate = false;
      controls.minDistance = STREET_MIN_DIST;
      controls.maxDistance = STREET_MAX_DIST;
      controls.minPolarAngle = 0.06;
      controls.maxPolarAngle = Math.PI * 0.465;
      controls.rotateSpeed = 0.55;
      controls.zoomSpeed = 0.7;
      controls.panSpeed = 0.85;

      const dist = THREE.MathUtils.clamp(targetAltMeters, STREET_MIN_DIST, STREET_MAX_DIST - 80);
      controls.target.set(0, 1.5, 0);

      if (tilted) {
        // Cinematic ~46° oblique street-level camera looking North-West across town & coast
        camera.position.set(dist * 0.38, dist * 0.68, dist * 0.62);
      } else {
        camera.position.set(0, dist, dist * 0.28);
      }

      camera.near = 1.2;
      camera.far = 4200;
      camera.updateProjectionMatrix();
      controls.enableDamping = false;
      controls.update();
      controls.enableDamping = !isSoftwareGl;

      zoomState.active = false;
      zoomState.targetDist = camera.position.distanceTo(controls.target);

      applyLightingForMode('street', solarLightingRef.current, dist / 1000);
      void loadStreetArea(lat, lon, false);
      requestRender();
    };

    const exitStreetMode = (exitAltKm = 2.35) => {
      if (viewMode === 'orbital') return;
      const centerGeo = localMetersToLatLon(
        controls.target.x,
        controls.target.z,
        streetAnchorLat,
        streetAnchorLon,
      );

      clearAheadPreload(true);
      clearProvisionalGround();
      viewMode = 'orbital';
      streetRoot.visible = false;
      globeGroup.visible = true;
      testCar.group.visible = false;
      carPlacedInStreet = false;
      pendingCarRoadSnap = false;
      testCar.state.speedMps = 0;
      carSpeedKmh = 0;
      if (driveModeRef.current) {
        onExitDriveModeRef.current();
      }

      controls.enablePan = false;
      controls.minDistance = GLOBE_RADIUS + MIN_ORBITAL_ALTITUDE;
      controls.maxDistance = GLOBE_RADIUS + MAX_ORBITAL_ALTITUDE;
      controls.minPolarAngle = 0;
      controls.maxPolarAngle = Math.PI;
      controls.target.set(0, 0, 0);
      controls.autoRotate = !isSoftwareGl && autoSpinRef.current;

      const altUnits = (exitAltKm / EARTH_RADIUS_KM) * GLOBE_RADIUS;
      latLonToVector3(centerGeo.lat, centerGeo.lon, GLOBE_RADIUS + altUnits, camera.position);
      camera.lookAt(0, 0, 0);
      controls.enableDamping = false;
      controls.update();
      controls.enableDamping = !isSoftwareGl;

      zoomState.active = false;
      zoomState.targetDist = camera.position.length();
      applyLightingForMode('orbital', solarLightingRef.current, exitAltKm);
      requestRender();
      pushTelemetry(true);
    };

    const pushTelemetry = (force = false) => {
      const now = performance.now();
      if (!force && now - lastTelemetryPush < 65) return;
      lastTelemetryPush = now;

      if (viewMode === 'street') {
        const dist = camera.position.distanceTo(controls.target);
        const altitudeKm = dist / 1000;
        const centerGeo = localMetersToLatLon(
          driveModeRef.current ? testCar.state.x : controls.target.x,
          driveModeRef.current ? testCar.state.z : controls.target.z,
          streetAnchorLat,
          streetAnchorLon,
        );
        // Compute Zoom 16-19 equivalent from camera ground distance
        const approxZoom = THREE.MathUtils.clamp(
          Math.round(Math.log2(140000 / Math.max(10, dist)) + 8.5),
          16,
          19,
        );
        const cursorTile =
          cursorLat !== null && cursorLon !== null
            ? latLonToTile(cursorLat, cursorLon, Math.min(approxZoom, layerRef.current.maxZoom))
            : null;

        onTelemetryRef.current({
          cursorLat,
          cursorLon,
          cursorTile,
          centerLat: centerGeo.lat,
          centerLon: centerGeo.lon,
          altitudeKm,
          activeZoom: Math.min(approxZoom, layerRef.current.maxZoom),
          loadedTiles: tileManager.getStats().loadedTiles,
          loadingTiles: 0,
          viewMode: 'street',
          streetStatus,
          streetStatusDetail,
          elevationSource,
          regionLabel,
          buildingCount,
          carSpeedKmh,
        });
        return;
      }

      const camDist = camera.position.length();
      const altitudeKm = Math.max(0, ((camDist - GLOBE_RADIUS) / GLOBE_RADIUS) * EARTH_RADIUS_KM);
      const centerGeo = vector3ToLatLon(camera.position);
      const stats: TileStats = tileManager.getStats();

      const cursorTile =
        cursorLat !== null && cursorLon !== null
          ? latLonToTile(cursorLat, cursorLon, stats.activeZoom)
          : null;

      onTelemetryRef.current({
        cursorLat,
        cursorLon,
        cursorTile,
        centerLat: centerGeo.lat,
        centerLon: centerGeo.lon,
        altitudeKm,
        activeZoom: stats.activeZoom,
        loadedTiles: stats.loadedTiles,
        loadingTiles: stats.loadingTiles,
        viewMode: 'orbital',
        streetStatus: 'idle',
        streetStatusDetail: null,
        elevationSource: null,
        regionLabel: null,
        buildingCount: 0,
        carSpeedKmh: 0,
      });
    };

    const clock = new THREE.Clock();

    function afterDraw(cb: () => void) {
      const gl = renderer.getContext() as WebGL2RenderingContext;
      const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      gl.flush();
      const poll = () => {
        if (disposed) {
          if (sync) gl.deleteSync(sync);
          return;
        }
        const state = sync && gl.getSyncParameter(sync, gl.SYNC_STATUS);
        if (state === gl.UNSIGNALED) {
          frameId = window.setTimeout(poll, 5);
        } else {
          if (sync) gl.deleteSync(sync);
          frameId = window.setTimeout(cb, 80);
        }
      };
      frameId = window.setTimeout(poll, 5);
    }

    function requestRender() {
      if (disposed) return;
      if (renderBusy) {
        renderDirty = true;
        return;
      }
      renderBusy = true;
      frameId = requestAnimationFrame(() => {
        if (disposed) return;
        renderDirty = false;
        const delta = Math.min(clock.getDelta(), 0.1);

        _prevCamPos.copy(camera.position);

        if (viewMode === 'street') {
          let drivingActive = false;
          if (driveModeRef.current && testCar.group.visible) {
            const inp = driveInputRef.current;
            const move = testCar.step(
              delta,
              inp,
              activeElevation,
              activeStreetData?.roads || [],
              activeChunkOffsetX,
              activeChunkOffsetZ,
            );
            carSpeedKmh = move.speedKmh;
            drivingActive =
              inp.forward ||
              inp.backward ||
              inp.left ||
              inp.right ||
              inp.brake ||
              Math.abs(testCar.state.speedMps) > 0.08;

            if (followCarRef.current) {
              controls.target.x += move.dx;
              controls.target.y += move.dy;
              controls.target.z += move.dz;
              camera.position.x += move.dx;
              camera.position.y += move.dy;
              camera.position.z += move.dz;

              // Gently glide behind the moving car when user isn't manually orbiting
              if (!userOrbiting && performance.now() - lastOrbitDragMs > 2000 && testCar.state.speedMps > 2.0) {
                const ox = camera.position.x - controls.target.x;
                const oz = camera.position.z - controls.target.z;
                const curYaw = Math.atan2(ox, oz);
                let diff = ((testCar.state.heading - curYaw + Math.PI) % (Math.PI * 2)) - Math.PI;
                if (diff < -Math.PI) diff += Math.PI * 2;
                const rotStep = diff * (1 - Math.exp(-1.55 * delta));
                const cosR = Math.cos(rotStep);
                const sinR = Math.sin(rotStep);
                camera.position.x = controls.target.x + ox * cosR + oz * sinR;
                camera.position.z = controls.target.z - ox * sinR + oz * cosR;
              }
            }
          }

          controls.update();

          if (zoomState.active) {
            const curDist = camera.position.distanceTo(controls.target);
            const nextDist = THREE.MathUtils.damp(curDist, zoomState.targetDist, 10.0, delta);
            _currentDir.subVectors(camera.position, controls.target).normalize();
            camera.position.copy(controls.target).addScaledVector(_currentDir, nextDist);

            if (Math.abs(nextDist - zoomState.targetDist) < Math.max(0.4, zoomState.targetDist * 0.004)) {
              camera.position.copy(controls.target).addScaledVector(_currentDir, zoomState.targetDist);
              zoomState.active = false;
            }
          }

          // Predictive ahead-of-car & pan-triggered progressive chunk preloading measured relative to current chunk center
          const focusX = driveModeRef.current ? testCar.state.x : controls.target.x;
          const focusZ = driveModeRef.current ? testCar.state.z : controls.target.z;
          const relX = focusX - activeChunkOffsetX;
          const relZ = focusZ - activeChunkOffsetZ;
          const anchorOffset = Math.hypot(relX, relZ);

          if (driveModeRef.current && streetStatus !== 'loading') {
            const fwdX = -Math.sin(testCar.state.heading);
            const fwdZ = -Math.cos(testCar.state.heading);
            const movingForward = testCar.state.speedMps > 0.45;
            if ((movingForward || anchorOffset > 22) && !aheadPreload) {
              const predCenter = localMetersToLatLon(
                focusX + fwdX * 340,
                focusZ + fwdZ * 340,
                streetAnchorLat,
                streetAnchorLon,
              );
              void startAheadPreload(predCenter.lat, predCenter.lon, fwdX, fwdZ);
            } else if (
              aheadPreload &&
              movingForward &&
              anchorOffset < 195 &&
              fwdX * aheadPreload.dirX + fwdZ * aheadPreload.dirZ < 0.4
            ) {
              const predCenter = localMetersToLatLon(
                focusX + fwdX * 340,
                focusZ + fwdZ * 340,
                streetAnchorLat,
                streetAnchorLon,
              );
              void startAheadPreload(predCenter.lat, predCenter.lon, fwdX, fwdZ);
            }
          } else if (!driveModeRef.current && anchorOffset > 110 && !aheadPreload && streetStatus !== 'loading') {
            const dirLen = anchorOffset || 1;
            const dirX = relX / dirLen;
            const dirZ = relZ / dirLen;
            const predCenter = localMetersToLatLon(
              focusX + dirX * 220,
              focusZ + dirZ * 220,
              streetAnchorLat,
              streetAnchorLon,
            );
            void startAheadPreload(predCenter.lat, predCenter.lon, dirX, dirZ);
          }

          if (anchorOffset > 205 && aheadPreload?.ready && aheadPreload.built && aheadPreload.data && aheadPreload.elevation) {
            // Instant <1ms swap with already preloaded chunk ahead
            const preBuilt = aheadPreload.built;
            const preData = aheadPreload.data;
            const preElev = aheadPreload.elevation;
            const preLat = aheadPreload.targetLat;
            const preLon = aheadPreload.targetLon;
            aheadPreload = null;
            preloadGen += 1;
            const preRegion = classifyRegion(preLat, preLon, preElev.meanRawElev);
            swapStreetWorldInstance(
              preBuilt,
              preData,
              preElev,
              preRegion.label,
              preLat,
              preLon,
              true,
            );
          } else if (anchorOffset > 520 && streetStatus === 'loading' && !usingCatchupLoad) {
            // Emergency instant coordinate chunk catch-up so fast driving never hits world boundary
            const aheadX = driveModeRef.current
              ? focusX - Math.sin(testCar.state.heading) * 180
              : focusX;
            const aheadZ = driveModeRef.current
              ? focusZ - Math.cos(testCar.state.heading) * 180
              : focusZ;
            const nextCenter = localMetersToLatLon(aheadX, aheadZ, streetAnchorLat, streetAnchorLon);
            void loadStreetArea(nextCenter.lat, nextCenter.lon, true, true);
          } else if (anchorOffset > 205 && streetStatus !== 'loading' && !aheadPreload) {
            const aheadX = driveModeRef.current
              ? focusX - Math.sin(testCar.state.heading) * 170
              : focusX;
            const aheadZ = driveModeRef.current
              ? focusZ - Math.cos(testCar.state.heading) * 170
              : focusZ;
            const nextCenter = localMetersToLatLon(aheadX, aheadZ, streetAnchorLat, streetAnchorLon);
            void loadStreetArea(nextCenter.lat, nextCenter.lon, true, false);
          }

          // Smooth GTA San Andreas-style chunk fade/settle progress
          if (chunkRevealProgress < 1) {
            chunkRevealProgress = Math.min(1, chunkRevealProgress + delta * 1.65);
            activeStreetWorld?.setRevealProgress?.(chunkRevealProgress, chunkRevealIsSwap);
          }

          // Keep sky dome & green apron centered cleanly on camera / ground & sun shadows centered on target
          skyDome.mesh.position.copy(camera.position);
          greenApronMesh.position.set(controls.target.x, -0.22, controls.target.z);
          keyLight.target.position.copy(controls.target);
          keyLight.position.set(
            controls.target.x + 220,
            controls.target.y + 340,
            controls.target.z + 180,
          );

          const curStreetDist = camera.position.distanceTo(controls.target);
          if (curStreetDist > STREET_EXIT_METERS && !zoomState.active && !driveModeRef.current) {
            exitStreetMode(2.25);
          } else {
            renderer.render(scene, camera);
            pushTelemetry(false);
          }

          const camMoved = _prevCamPos.distanceToSquared(camera.position) > 1e-4;
          const needsNext = zoomState.active || camMoved || drivingActive || chunkRevealProgress < 1;
          const done = () => {
            renderBusy = false;
            if (renderDirty || needsNext) requestRender();
          };
          if (isSoftwareGl) afterDraw(done);
          else done();
          return;
        }

        // Orbital Globe Mode
        if (flyState.active) {
          const curDist = camera.position.length();
          _currentDir.copy(camera.position).normalize();
          const t = 1 - Math.exp(-5.8 * delta);

          const angle = _currentDir.angleTo(flyState.targetDir);
          if (angle > 1e-6) {
            _quat.setFromUnitVectors(_currentDir, flyState.targetDir);
            const stepQuat = new THREE.Quaternion().slerp(_quat, t);
            _currentDir.applyQuaternion(stepQuat).normalize();
          } else {
            _currentDir.copy(flyState.targetDir);
          }

          const curAlt = Math.max(MIN_ORBITAL_ALTITUDE, curDist - GLOBE_RADIUS);
          const targetAlt = Math.max(MIN_ORBITAL_ALTITUDE, flyState.targetDist - GLOBE_RADIUS);
          const nextLogAlt = THREE.MathUtils.damp(Math.log(curAlt), Math.log(targetAlt), 5.2, delta);
          const nextDist = GLOBE_RADIUS + Math.exp(nextLogAlt);

          camera.position.copy(_currentDir).multiplyScalar(nextDist);
          camera.lookAt(0, 0, 0);

          const angleTol = Math.min(0.001, Math.max(0.00004, (targetAlt / GLOBE_RADIUS) * 0.04));
          if (angle < angleTol && Math.abs(nextLogAlt - Math.log(targetAlt)) < 0.025) {
            camera.position.copy(flyState.targetDir).multiplyScalar(flyState.targetDist);
            camera.lookAt(0, 0, 0);
            flyState.active = false;
            zoomState.targetDist = flyState.targetDist;

            if (flyState.pendingStreetAltMeters !== null) {
              const targetGeo = vector3ToLatLon(flyState.targetDir);
              const altM = flyState.pendingStreetAltMeters;
              const tilted = flyState.pendingStreetTilt;
              flyState.pendingStreetAltMeters = null;
              enterStreetMode(targetGeo.lat, targetGeo.lon, altM, tilted);
            }
          }
        } else {
          controls.update();

          if (zoomState.active) {
            const curDist = camera.position.length();
            const curAlt = Math.max(MIN_ORBITAL_ALTITUDE, curDist - GLOBE_RADIUS);
            const targetAlt = Math.max(MIN_ORBITAL_ALTITUDE, zoomState.targetDist - GLOBE_RADIUS);
            const nextLogAlt = THREE.MathUtils.damp(Math.log(curAlt), Math.log(targetAlt), 10.5, delta);
            const nextDist = GLOBE_RADIUS + Math.exp(nextLogAlt);

            camera.position.normalize().multiplyScalar(nextDist);
            camera.lookAt(0, 0, 0);

            if (Math.abs(nextLogAlt - Math.log(targetAlt)) < 0.004) {
              camera.position.normalize().multiplyScalar(zoomState.targetDist);
              camera.lookAt(0, 0, 0);
              zoomState.active = false;
            }
          }
        }

        const camDist = camera.position.length();
        const h = Math.max(MIN_ORBITAL_ALTITUDE * 0.5, camDist - GLOBE_RADIUS);
        const altRatio = h / GLOBE_RADIUS;
        const altKm = altRatio * EARTH_RADIUS_KM;

        // Seamless transition into Street Mode when zooming below 1.85 km
        if (viewMode === 'orbital' && !flyState.active && altKm <= STREET_HANDOFF_KM) {
          const geo = vector3ToLatLon(camera.position);
          enterStreetMode(geo.lat, geo.lon, Math.max(650, altKm * 1000 * 0.85), false);
          const done = () => {
            renderBusy = false;
            requestRender();
          };
          if (isSoftwareGl) afterDraw(done);
          else done();
          return;
        }

        const desiredNear = Math.max(0.01, h * 0.06);
        const desiredFar = Math.max(8500, camDist + 8000);
        if (
          Math.abs(camera.near - desiredNear) / camera.near > 0.12 ||
          Math.abs(camera.far - desiredFar) > 50
        ) {
          camera.near = desiredNear;
          camera.far = desiredFar;
          camera.updateProjectionMatrix();
        }

        controls.rotateSpeed = THREE.MathUtils.clamp(altRatio * 0.38, 0.00012, 0.75);
        controls.zoomSpeed = THREE.MathUtils.clamp(altRatio * 2.5, 0.001, 0.8);

        applyLightingForMode('orbital', solarLightingRef.current, altKm);
        graticule.updateOpacity(altRatio);
        marker.updateScale(camDist);

        const vpHeight = container?.clientHeight || window.innerHeight;
        tileManager.update(camera, vpHeight);

        renderer.render(scene, camera);
        pushTelemetry(false);

        const camMoved = _prevCamPos.distanceToSquared(camera.position) > 1e-8;
        const keepSpinning = !isSoftwareGl && autoSpinRef.current;
        const needsNext = flyState.active || zoomState.active || camMoved || keepSpinning;

        const done = () => {
          renderBusy = false;
          if (renderDirty || needsNext) {
            requestRender();
          }
        };

        if (isSoftwareGl) afterDraw(done);
        else done();
      });
    }

    const onControlStart = () => {
      userOrbiting = true;
      flyState.active = false;
      flyState.pendingStreetAltMeters = null;
      requestRender();
    };
    const onControlEnd = () => {
      userOrbiting = false;
      lastOrbitDragMs = performance.now();
    };
    const onControlChange = () => {
      requestRender();
    };
    controls.addEventListener('start', onControlStart);
    controls.addEventListener('end', onControlEnd);
    controls.addEventListener('change', onControlChange);

    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      e.stopPropagation();
      flyState.active = false;
      flyState.pendingStreetAltMeters = null;

      const deltaY = THREE.MathUtils.clamp(e.deltaY, -180, 180);
      const factor = Math.exp(deltaY * 0.002);

      if (viewMode === 'street') {
        const baseDist = zoomState.active
          ? zoomState.targetDist
          : camera.position.distanceTo(controls.target);
        const nextDist = baseDist * factor;
        if (nextDist > STREET_EXIT_METERS && !driveModeRef.current) {
          exitStreetMode(2.3);
          return;
        }
        const maxStreetCap = driveModeRef.current ? 450 : STREET_MAX_DIST;
        zoomState.targetDist = THREE.MathUtils.clamp(nextDist, STREET_MIN_DIST, maxStreetCap);
        zoomState.active = true;
        requestRender();
        return;
      }

      const baseDist = zoomState.active ? zoomState.targetDist : camera.position.length();
      const baseAlt = Math.max(MIN_ORBITAL_ALTITUDE, baseDist - GLOBE_RADIUS);
      const nextAlt = baseAlt * factor;

      if ((nextAlt / GLOBE_RADIUS) * EARTH_RADIUS_KM < STREET_HANDOFF_KM) {
        const geo = vector3ToLatLon(camera.position);
        enterStreetMode(geo.lat, geo.lon, 1150, false);
        return;
      }

      zoomState.targetDist = GLOBE_RADIUS + THREE.MathUtils.clamp(nextAlt, MIN_ORBITAL_ALTITUDE, MAX_ORBITAL_ALTITUDE);
      zoomState.active = true;
      requestRender();
    };
    renderer.domElement.addEventListener('wheel', onWheel, { passive: false, capture: true });

    let lastPointerRay = 0;
    const onPointerMove = (e: PointerEvent) => {
      const now = performance.now();
      if (now - lastPointerRay < 32) return;
      lastPointerRay = now;

      const rect = renderer.domElement.getBoundingClientRect();
      _ndc.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
      _ndc.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;

      _raycaster.setFromCamera(_ndc, camera);

      if (viewMode === 'street') {
        const hit = _raycaster.ray.intersectPlane(_groundPlane, _hitPoint);
        if (hit) {
          const geo = localMetersToLatLon(hit.x, hit.z, streetAnchorLat, streetAnchorLon);
          cursorLat = geo.lat;
          cursorLon = geo.lon;
        } else {
          cursorLat = null;
          cursorLon = null;
        }
        pushTelemetry(true);
        return;
      }

      const hit = _raycaster.ray.intersectSphere(_globeSphere, _hitPoint);
      if (hit) {
        const geo = vector3ToLatLon(hit);
        cursorLat = geo.lat;
        cursorLon = geo.lon;
      } else {
        cursorLat = null;
        cursorLon = null;
      }
      pushTelemetry(true);
    };

    const onPointerLeave = () => {
      cursorLat = null;
      cursorLon = null;
      pushTelemetry(true);
    };

    const onDoubleClick = (e: MouseEvent) => {
      const rect = renderer.domElement.getBoundingClientRect();
      _ndc.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
      _ndc.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
      _raycaster.setFromCamera(_ndc, camera);

      if (viewMode === 'street') {
        const hit = _raycaster.ray.intersectPlane(_groundPlane, _hitPoint);
        if (hit) {
          const groundY = activeElevation
            ? activeElevation.sampleHeight(hit.x - activeChunkOffsetX, hit.z - activeChunkOffsetZ)
            : 0.5;
          const offset = _currentDir.subVectors(camera.position, controls.target);
          offset.multiplyScalar(0.55);
          if (offset.length() < STREET_MIN_DIST) offset.setLength(STREET_MIN_DIST);
          controls.target.set(hit.x, groundY, hit.z);
          camera.position.copy(controls.target).add(offset);
          zoomState.active = false;
          requestRender();
        }
        return;
      }

      const hit = _raycaster.ray.intersectSphere(_globeSphere, _hitPoint);
      if (hit) {
        const geo = vector3ToLatLon(hit);
        const curAlt = Math.max(MIN_ORBITAL_ALTITUDE, camera.position.length() - GLOBE_RADIUS);
        const nextAlt = curAlt * 0.35;
        zoomState.active = false;
        latLonToVector3(geo.lat, geo.lon, 1, flyState.targetDir).normalize();
        if ((nextAlt / GLOBE_RADIUS) * EARTH_RADIUS_KM <= STREET_HANDOFF_KM) {
          flyState.targetDist = GLOBE_RADIUS + MIN_ORBITAL_ALTITUDE;
          flyState.pendingStreetAltMeters = 420;
          flyState.pendingStreetTilt = true;
        } else {
          flyState.targetDist = GLOBE_RADIUS + nextAlt;
          flyState.pendingStreetAltMeters = null;
        }
        flyState.active = true;
        requestRender();
      }
    };

    renderer.domElement.addEventListener('pointermove', onPointerMove);
    renderer.domElement.addEventListener('pointerleave', onPointerLeave);
    renderer.domElement.addEventListener('dblclick', onDoubleClick);

    const onContextLost = (e: Event) => {
      e.preventDefault();
      setContextLost(true);
    };
    const onContextRestored = () => {
      setContextLost(false);
      requestRender();
    };
    renderer.domElement.addEventListener('webglcontextlost', onContextLost);
    renderer.domElement.addEventListener('webglcontextrestored', onContextRestored);

    const onResize = () => {
      if (!container) return;
      const w = container.clientWidth || window.innerWidth;
      const h = container.clientHeight || window.innerHeight;
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h);
      requestRender();
    };
    window.addEventListener('resize', onResize);

    engineRef.current = {
      setLayer: (next: OsmLayerConfig) => {
        core.coreMaterial.color.set(next.polarColor);
        atmosphere.setColor(next.atmosphereColor);
        tileManager.setLayer(next);
        if (viewMode === 'street') {
          const geo = localMetersToLatLon(
            driveModeRef.current ? testCar.state.x : controls.target.x,
            driveModeRef.current ? testCar.state.z : controls.target.z,
            streetAnchorLat,
            streetAnchorLon,
          );
          void loadStreetArea(geo.lat, geo.lon, true, false);
        }
        requestRender();
      },
      setGraticule: (v: boolean) => {
        graticule.group.visible = v;
        requestRender();
      },
      setAtmosphere: (v: boolean) => {
        atmosphere.mesh.visible = v;
        requestRender();
      },
      setSolarLighting: (v: boolean) => {
        const altKm =
          viewMode === 'street'
            ? camera.position.distanceTo(controls.target) / 1000
            : ((camera.position.length() - GLOBE_RADIUS) / GLOBE_RADIUS) * EARTH_RADIUS_KM;
        applyLightingForMode(viewMode, v, altKm);
        requestRender();
      },
      setAutoSpin: (v: boolean) => {
        controls.autoRotate = viewMode === 'orbital' && !isSoftwareGl && v;
        requestRender();
      },
      setDriveMode: (enabled: boolean) => {
        if (!enabled || viewMode !== 'street') {
          testCar.group.visible = false;
          testCar.state.speedMps = 0;
          carSpeedKmh = 0;
          pendingCarRoadSnap = false;
          pushTelemetry(true);
          requestRender();
          return;
        }

        if (carPlacedInStreet) {
          // Preserve car's exact current world position and heading
          pendingCarRoadSnap = false;
          testCar.group.visible = true;
          if (followCarRef.current) focusChaseCameraOnCar(false);
        } else if (activeStreetData && activeElevation) {
          snapCarToNearestRoad(true);
        } else {
          pendingCarRoadSnap = true;
          testCar.placeAt(0, 0, 0, 0.25);
          testCar.group.visible = true;
          if (followCarRef.current) focusChaseCameraOnCar(true);
        }
        pushTelemetry(true);
        requestRender();
      },
      recenterCar: () => {
        if (viewMode === 'street' && driveModeRef.current) {
          focusChaseCameraOnCar(true);
          requestRender();
        }
      },
      wakeLoop: () => {
        requestRender();
      },
      reloadStreetIfActive: () => {
        if (viewMode === 'street') {
          const geo = localMetersToLatLon(
            driveModeRef.current ? testCar.state.x : controls.target.x,
            driveModeRef.current ? testCar.state.z : controls.target.z,
            streetAnchorLat,
            streetAnchorLon,
          );
          void loadStreetArea(geo.lat, geo.lon, true, false);
        }
      },
      startFlyTo: (target: FlyToTarget) => {
        zoomState.active = false;
        if (target.showMarker) {
          marker.setLatLon(target.lat, target.lon);
          activeStreetMarker = {
            title: target.label || 'Selected Location',
            subtitle: target.localLabel,
            lat: target.lat,
            lon: target.lon,
          };
        } else {
          activeStreetMarker = null;
        }

        const targetAltKm = target.altitudeRatio * EARTH_RADIUS_KM;
        if (targetAltKm <= STREET_HANDOFF_KM) {
          const targetMeters = Math.max(120, targetAltKm * 1000);
          if (viewMode === 'street') {
            enterStreetMode(target.lat, target.lon, targetMeters, true);
            return;
          }
          // Fly smoothly across the globe down to the handoff point, then enter tilted street 3D
          latLonToVector3(target.lat, target.lon, 1, flyState.targetDir).normalize();
          flyState.targetDist = GLOBE_RADIUS + MIN_ORBITAL_ALTITUDE * 1.15;
          flyState.pendingStreetAltMeters = targetMeters;
          flyState.pendingStreetTilt = true;
          flyState.active = true;
          requestRender();
          return;
        }

        if (viewMode === 'street') {
          exitStreetMode(targetAltKm);
        }
        latLonToVector3(target.lat, target.lon, 1, _targetDir).normalize();
        flyState.targetDir.copy(_targetDir);
        flyState.pendingStreetAltMeters = null;
        flyState.targetDist =
          GLOBE_RADIUS +
          THREE.MathUtils.clamp(GLOBE_RADIUS * target.altitudeRatio, MIN_ORBITAL_ALTITUDE, MAX_ORBITAL_ALTITUDE);
        flyState.active = true;
        requestRender();
      },
      nudgeZoom: (factor: number) => {
        flyState.active = false;
        flyState.pendingStreetAltMeters = null;

        if (viewMode === 'street') {
          const baseDist = zoomState.active
            ? zoomState.targetDist
            : camera.position.distanceTo(controls.target);
          const nextDist = baseDist * factor;
          if (nextDist > STREET_EXIT_METERS && !driveModeRef.current) {
            exitStreetMode(2.4);
            return;
          }
          const maxStreetCap = driveModeRef.current ? 450 : STREET_MAX_DIST;
          zoomState.targetDist = THREE.MathUtils.clamp(nextDist, STREET_MIN_DIST, maxStreetCap);
          zoomState.active = true;
          requestRender();
          return;
        }

        const baseDist = zoomState.active ? zoomState.targetDist : camera.position.length();
        const curAlt = Math.max(MIN_ORBITAL_ALTITUDE, baseDist - GLOBE_RADIUS);
        const nextAlt = curAlt * factor;
        if ((nextAlt / GLOBE_RADIUS) * EARTH_RADIUS_KM < STREET_HANDOFF_KM) {
          const geo = vector3ToLatLon(camera.position);
          enterStreetMode(geo.lat, geo.lon, 750, true);
          return;
        }
        zoomState.targetDist =
          GLOBE_RADIUS + THREE.MathUtils.clamp(nextAlt, MIN_ORBITAL_ALTITUDE, MAX_ORBITAL_ALTITUDE);
        zoomState.active = true;
        requestRender();
      },
      resetView: () => {
        flyState.pendingStreetAltMeters = null;
        zoomState.active = false;
        activeStreetMarker = null;
        carPlacedInStreet = false;
        pendingCarRoadSnap = false;
        testCar.placeAt(0, 0, 0, 0.25);
        marker.setLatLon(KADAPPURAM_PRESET.lat, KADAPPURAM_PRESET.lon);
        if (viewMode === 'street') {
          exitStreetMode(10500);
        }
        latLonToVector3(14, 72, 1, flyState.targetDir).normalize();
        flyState.targetDist = GLOBE_RADIUS * 2.65;
        flyState.active = true;
        requestRender();
      },
    };

    requestRender();

    return () => {
      disposed = true;
      cancelAnimationFrame(frameId);
      clearTimeout(frameId);

      window.removeEventListener('resize', onResize);
      controls.removeEventListener('start', onControlStart);
      controls.removeEventListener('end', onControlEnd);
      controls.removeEventListener('change', onControlChange);
      renderer.domElement.removeEventListener('wheel', onWheel, { capture: true });
      renderer.domElement.removeEventListener('pointermove', onPointerMove);
      renderer.domElement.removeEventListener('pointerleave', onPointerLeave);
      renderer.domElement.removeEventListener('dblclick', onDoubleClick);
      renderer.domElement.removeEventListener('webglcontextlost', onContextLost);
      renderer.domElement.removeEventListener('webglcontextrestored', onContextRestored);

      clearAheadPreload(true);
      clearProvisionalGround();
      if (activeStreetWorld) {
        activeStreetWorld.dispose();
        activeStreetWorld = null;
      }
      testCar.dispose();
      greenApronGeom.dispose();
      greenApronMat.dispose();
      skyDome.dispose();
      controls.dispose();
      tileManager.dispose();
      marker.dispose();
      starfield.dispose();
      graticule.dispose();
      atmosphere.mesh.geometry.dispose();
      atmosphere.mesh.material.dispose();
      core.group.traverse((obj) => {
        if (obj instanceof THREE.Mesh) {
          obj.geometry.dispose();
          if (Array.isArray(obj.material)) obj.material.forEach((m) => m.dispose());
          else obj.material.dispose();
        }
      });
      envTexture.dispose();
      renderer.dispose();

      if (renderer.domElement.parentNode === container) {
        container.removeChild(renderer.domElement);
      }
      engineRef.current = null;
    };
  }, []);

  useEffect(() => {
    engineRef.current?.setLayer(layer);
  }, [layer]);

  useEffect(() => {
    engineRef.current?.setGraticule(showGraticule);
  }, [showGraticule]);

  useEffect(() => {
    engineRef.current?.setAtmosphere(showAtmosphere);
  }, [showAtmosphere]);

  useEffect(() => {
    engineRef.current?.setSolarLighting(solarLighting);
  }, [solarLighting]);

  useEffect(() => {
    engineRef.current?.setAutoSpin(autoSpin);
  }, [autoSpin]);

  useEffect(() => {
    engineRef.current?.setDriveMode(driveMode);
  }, [driveMode]);

  useEffect(() => {
    if (driveWakeNonce > 0) {
      engineRef.current?.wakeLoop();
    }
  }, [driveWakeNonce]);

  useEffect(() => {
    if (recenterCarNonce > 0) {
      engineRef.current?.recenterCar();
    }
  }, [recenterCarNonce]);

  useEffect(() => {
    engineRef.current?.reloadStreetIfActive();
  }, [forceOffline]);

  useEffect(() => {
    if (flyTo) {
      engineRef.current?.startFlyTo(flyTo);
    }
  }, [flyTo]);

  useEffect(() => {
    if (zoomCommand) {
      engineRef.current?.nudgeZoom(zoomCommand.delta);
    }
  }, [zoomCommand]);

  useEffect(() => {
    if (resetNonce > 0) {
      engineRef.current?.resetView();
    }
  }, [resetNonce]);

  useEffect(() => {
    if (cacheClearNonce > 0) {
      engineRef.current?.reloadStreetIfActive();
      engineRef.current?.wakeLoop();
    }
  }, [cacheClearNonce]);

  return (
    <div className="relative w-full h-full overflow-hidden bg-[#060913]">
      <div ref={mountRef} className="w-full h-full cursor-grab active:cursor-grabbing" />
      {contextLost && (
        <div className="absolute inset-0 flex items-center justify-center bg-[#060913]/95 z-30">
          <div className="max-w-sm text-center px-6 py-5 rounded-xl border border-white/10 bg-[#0d1424]">
            <p className="text-base font-semibold text-slate-100">WebGL Context Suspended</p>
            <p className="mt-1.5 text-sm text-slate-400">
              Your browser temporarily paused 3D rendering. Move or reload the page to resume the globe.
            </p>
          </div>
        </div>
      )}
    </div>
  );
}
