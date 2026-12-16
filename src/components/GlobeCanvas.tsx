import { useEffect, useRef, useState } from 'react';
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
import { fetchOsmStreetData } from '../street/osmStreetData';
import { classifyRegion, KADAPPURAM_PRESET } from '../street/regionProfile';
import { buildStreetWorld, StreetBeaconSpec, StreetWorldHandle } from '../street/streetWorldBuilder';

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
}

interface GlobeCanvasProps {
  layer: OsmLayerConfig;
  showGraticule: boolean;
  showAtmosphere: boolean;
  solarLighting: boolean;
  autoSpin: boolean;
  forceOffline: boolean;
  flyTo: FlyToTarget | null;
  zoomCommand: { delta: number; nonce: number } | null;
  resetNonce: number;
  onTelemetry: (telemetry: TelemetryState) => void;
}

const MIN_ORBITAL_ALTITUDE = GLOBE_RADIUS * 0.00024; // ~1.53 km handoff threshold
const MAX_ORBITAL_ALTITUDE = GLOBE_RADIUS * 4.2; // ~26,750 km orbital view
const STREET_HANDOFF_KM = 1.85;
const STREET_EXIT_METERS = 1950;
const STREET_MIN_DIST = 26;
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
const _skyHorizonColor = new THREE.Color(0xbce0fb);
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
      groundColor: { value: new THREE.Color(0x9fb8c9) },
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
  flyTo,
  zoomCommand,
  resetNonce,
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
  const onTelemetryRef = useRef(onTelemetry);

  layerRef.current = layer;
  showGraticuleRef.current = showGraticule;
  showAtmosphereRef.current = showAtmosphere;
  solarLightingRef.current = solarLighting;
  autoSpinRef.current = autoSpin;
  forceOfflineRef.current = forceOffline;
  onTelemetryRef.current = onTelemetry;

  const engineRef = useRef<{
    setLayer: (next: OsmLayerConfig) => void;
    setGraticule: (v: boolean) => void;
    setAtmosphere: (v: boolean) => void;
    setSolarLighting: (v: boolean) => void;
    setAutoSpin: (v: boolean) => void;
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

    const streetFog = new THREE.FogExp2(0xc6e4fb, 0.00235);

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

    // View mode & street streaming state
    let viewMode: 'orbital' | 'street' = 'orbital';
    let streetAnchorLat = KADAPPURAM_PRESET.lat;
    let streetAnchorLon = KADAPPURAM_PRESET.lon;
    let streetLoadId = 0;
    let activeStreetWorld: StreetWorldHandle | null = null;
    let activeElevation: ElevationField | null = null;
    let activeStreetMarker: { title: string; subtitle?: string; lat: number; lon: number } | null = null;

    let streetStatus: TelemetryState['streetStatus'] = 'idle';
    let streetStatusDetail: string | null = null;
    let elevationSource: TelemetryState['elevationSource'] = null;
    let regionLabel: string | null = null;
    let buildingCount = 0;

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

    const loadStreetArea = async (lat: number, lon: number, shiftOriginOnSwap = false) => {
      const reqId = ++streetLoadId;
      const prevAnchorLat = streetAnchorLat;
      const prevAnchorLon = streetAnchorLon;
      if (!shiftOriginOnSwap) {
        streetAnchorLat = lat;
        streetAnchorLon = lon;
      }

      streetStatus = 'loading';
      streetStatusDetail = forceOfflineRef.current || !navigator.onLine
        ? 'Generating coordinate 3D terrain...'
        : 'Sampling elevation & querying Overpass...';
      pushTelemetry(true);

      const elevation = await sampleLocalElevationGrid(lat, lon, 680, 76, forceOfflineRef.current);
      if (disposed || reqId !== streetLoadId) return;

      const region = classifyRegion(lat, lon, elevation.meanRawElev);
      const data = await fetchOsmStreetData(
        lat,
        lon,
        680,
        region,
        elevation,
        forceOfflineRef.current,
        (statusMsg) => {
          if (disposed || reqId !== streetLoadId) return;
          streetStatusDetail = statusMsg;
          pushTelemetry(true);
        },
      );
      if (disposed || reqId !== streetLoadId) return;

      // Always anchor Kadappuram pin strictly to its real coordinates (10.5424302, 76.0277580)
      const beacons: StreetBeaconSpec[] = [];
      const [kx, kz] = latLonToLocalMeters(KADAPPURAM_PRESET.lat, KADAPPURAM_PRESET.lon, lat, lon);
      if (Math.hypot(kx, kz) <= elevation.halfExtent - 35) {
        beacons.push({
          title: KADAPPURAM_PRESET.name,
          subtitle: KADAPPURAM_PRESET.localLabel,
          x: kx,
          z: kz,
        });
      }

      // Show selected non-Kadappuram destination marker ONLY at its own coordinates
      if (activeStreetMarker) {
        const isKadappuramMarker =
          Math.abs(activeStreetMarker.lat - KADAPPURAM_PRESET.lat) < 0.002 &&
          Math.abs(activeStreetMarker.lon - KADAPPURAM_PRESET.lon) < 0.002;
        if (!isKadappuramMarker) {
          const [mx, mz] = latLonToLocalMeters(activeStreetMarker.lat, activeStreetMarker.lon, lat, lon);
          if (Math.hypot(mx, mz) <= elevation.halfExtent - 35) {
            beacons.push({
              title: activeStreetMarker.title,
              subtitle: activeStreetMarker.subtitle,
              x: mx,
              z: mz,
            });
          }
        }
      }

      const built = buildStreetWorld(data, elevation, region, beacons);

      // Zero-snap chunk swap: shift camera/target relative to new anchor at the exact instant mesh swaps
      if (shiftOriginOnSwap) {
        const [dx, dz] = latLonToLocalMeters(lat, lon, prevAnchorLat, prevAnchorLon);
        camera.position.x -= dx;
        camera.position.z -= dz;
        controls.target.x -= dx;
        controls.target.z -= dz;
        streetAnchorLat = lat;
        streetAnchorLon = lon;
      }

      if (activeStreetWorld) {
        streetRoot.remove(activeStreetWorld.group);
        activeStreetWorld.dispose();
        activeStreetWorld = null;
      }

      activeStreetWorld = built;
      activeElevation = elevation;
      streetRoot.add(built.group);

      streetStatus = data.source;
      streetStatusDetail =
        data.source === 'overpass'
          ? `Live OSM · ${data.sourceMirror || 'Overpass'}`
          : forceOfflineRef.current || !navigator.onLine
            ? 'Offline · Coordinate 3D World'
            : 'Fallback · Coordinate 3D World';
      elevationSource = elevation.source;
      regionLabel = region.label;
      buildingCount = data.buildings.length;

      const groundY = Math.max(0.1, elevation.sampleHeight(controls.target.x, controls.target.z));
      controls.target.y = groundY;
      requestRender();
      pushTelemetry(true);
    };

    const enterStreetMode = (lat: number, lon: number, targetAltMeters: number, tilted = true) => {
      viewMode = 'street';
      globeGroup.visible = false;
      streetRoot.visible = true;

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

      viewMode = 'orbital';
      streetRoot.visible = false;
      globeGroup.visible = true;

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
          controls.target.x,
          controls.target.z,
          streetAnchorLat,
          streetAnchorLon,
        );
        // Compute Zoom 16-19 equivalent from camera ground distance
        const approxZoom = THREE.MathUtils.clamp(
          Math.round(Math.log2(140000 / Math.max(25, dist)) + 8.5),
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

          // Re-anchor street world seamlessly without visual snap if camera pans > 230m
          const panOffset = Math.hypot(controls.target.x, controls.target.z);
          if (panOffset > 230 && streetStatus !== 'loading') {
            const nextCenter = localMetersToLatLon(
              controls.target.x,
              controls.target.z,
              streetAnchorLat,
              streetAnchorLon,
            );
            void loadStreetArea(nextCenter.lat, nextCenter.lon, true);
          }

          // Keep sky dome centered on camera & sun shadows centered on ground target
          skyDome.mesh.position.copy(camera.position);
          keyLight.target.position.copy(controls.target);
          keyLight.position.set(
            controls.target.x + 220,
            controls.target.y + 340,
            controls.target.z + 180,
          );

          const curStreetDist = camera.position.distanceTo(controls.target);
          if (curStreetDist > STREET_EXIT_METERS && !zoomState.active) {
            exitStreetMode(2.25);
          } else {
            renderer.render(scene, camera);
            pushTelemetry(false);
          }

          const camMoved = _prevCamPos.distanceToSquared(camera.position) > 1e-4;
          const needsNext = zoomState.active || camMoved;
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
      flyState.active = false;
      flyState.pendingStreetAltMeters = null;
      requestRender();
    };
    const onControlChange = () => {
      requestRender();
    };
    controls.addEventListener('start', onControlStart);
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
        if (nextDist > STREET_EXIT_METERS) {
          exitStreetMode(2.3);
          return;
        }
        zoomState.targetDist = THREE.MathUtils.clamp(nextDist, STREET_MIN_DIST, STREET_MAX_DIST);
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
          const groundY = activeElevation ? activeElevation.sampleHeight(hit.x, hit.z) : 0.5;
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
      reloadStreetIfActive: () => {
        if (viewMode === 'street') {
          const geo = localMetersToLatLon(
            controls.target.x,
            controls.target.z,
            streetAnchorLat,
            streetAnchorLon,
          );
          void loadStreetArea(geo.lat, geo.lon, true);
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
          if (nextDist > STREET_EXIT_METERS) {
            exitStreetMode(2.4);
            return;
          }
          zoomState.targetDist = THREE.MathUtils.clamp(nextDist, STREET_MIN_DIST, STREET_MAX_DIST);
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
      controls.removeEventListener('change', onControlChange);
      renderer.domElement.removeEventListener('wheel', onWheel, { capture: true });
      renderer.domElement.removeEventListener('pointermove', onPointerMove);
      renderer.domElement.removeEventListener('pointerleave', onPointerLeave);
      renderer.domElement.removeEventListener('dblclick', onDoubleClick);
      renderer.domElement.removeEventListener('webglcontextlost', onContextLost);
      renderer.domElement.removeEventListener('webglcontextrestored', onContextRestored);

      if (activeStreetWorld) {
        activeStreetWorld.dispose();
        activeStreetWorld = null;
      }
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
