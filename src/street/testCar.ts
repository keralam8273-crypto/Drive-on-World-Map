import * as THREE from 'three';
import { ElevationField } from './elevationProvider';
import { StreetRoad } from './osmStreetData';

export interface DriveInputState {
  forward: boolean;
  backward: boolean;
  left: boolean;
  right: boolean;
  brake: boolean;
}

export interface CarKinematics {
  x: number;
  y: number;
  z: number;
  heading: number; // radians, 0 faces -Z (North)
  speedMps: number;
  steerAngle: number;
}

export interface TestCarHandle {
  group: THREE.Group;
  state: CarKinematics;
  placeAt: (x: number, z: number, heading: number, groundY: number) => void;
  shiftOrigin: (dx: number, dz: number) => void;
  step: (
    dt: number,
    input: DriveInputState,
    elevation: ElevationField | null,
    roads: StreetRoad[],
    chunkOffsetX?: number,
    chunkOffsetZ?: number,
  ) => { dx: number; dy: number; dz: number; speedKmh: number };
  dispose: () => void;
}

const WHEEL_RADIUS = 0.34;
const MAX_FORWARD_SPEED = 24.0; // ~86 km/h brisk testing pace
const MAX_REVERSE_SPEED = 9.0;
const ACCEL_RATE = 15.5;
const REVERSE_RATE = 11.0;
const BRAKE_DECEL = 26.0;
const COAST_DRAG = 2.6;

export function sampleDrivableGroundY(
  x: number,
  z: number,
  elevation: ElevationField | null,
  roads: StreetRoad[],
  chunkOffsetX = 0,
  chunkOffsetZ = 0,
): number {
  const lx = x - chunkOffsetX;
  const lz = z - chunkOffsetZ;
  const base = elevation ? Math.max(0.08, elevation.sampleHeight(lx, lz)) : 0.2;

  // Match bridge elevation arc from streetWorldBuilder so the car drives smoothly across bridges
  for (const r of roads) {
    if (!r.isBridge || r.points.length < 2) continue;
    const halfW = r.width * 0.6;
    const totalSegs = r.points.length - 1;
    for (let i = 0; i < totalSegs; i++) {
      const [x0, z0] = r.points[i];
      const [x1, z1] = r.points[i + 1];
      const dx = x1 - x0;
      const dz = z1 - z0;
      const lenSq = dx * dx + dz * dz || 1;
      const segT = Math.max(0, Math.min(1, ((lx - x0) * dx + (lz - z0) * dz) / lenSq));
      const px = x0 + segT * dx;
      const pz = z0 + segT * dz;
      if (Math.hypot(lx - px, lz - pz) <= halfW) {
        const bridgeT = (i + segT) / totalSegs;
        return base + 0.16 + 1.3 + Math.sin(bridgeT * Math.PI) * 2.1;
      }
    }
  }

  return base + 0.15;
}

export function findNearestRoadSpawn(
  targetX: number,
  targetZ: number,
  roads: StreetRoad[],
  elevation: ElevationField | null,
  chunkOffsetX = 0,
  chunkOffsetZ = 0,
): { x: number; z: number; heading: number; y: number } {
  const localTargetX = targetX - chunkOffsetX;
  const localTargetZ = targetZ - chunkOffsetZ;

  let bestScore = Infinity;
  let bestLocalX = localTargetX;
  let bestLocalZ = localTargetZ;
  let bestHeading = 0;

  for (const r of roads) {
    if (r.tier === 'footpath' || r.points.length < 2) continue;
    const tierBonus = r.tier === 'highway' ? 0 : r.tier === 'secondary' ? 4 : 9;

    for (let i = 0; i < r.points.length - 1; i++) {
      const [x0, z0] = r.points[i];
      const [x1, z1] = r.points[i + 1];
      const dx = x1 - x0;
      const dz = z1 - z0;
      const lenSq = dx * dx + dz * dz;
      if (lenSq < 1) continue;
      const t = Math.max(0, Math.min(1, ((localTargetX - x0) * dx + (localTargetZ - z0) * dz) / lenSq));
      const px = x0 + t * dx;
      const pz = z0 + t * dz;

      // Never spawn submerged in coastal water
      if (elevation?.isCoastal && elevation.sampleRawElevation(px, pz) <= 0.35) continue;

      const dist = Math.hypot(localTargetX - px, localTargetZ - pz);
      const score = dist + tierBonus;
      if (dist < 220 && score < bestScore) {
        bestScore = score;
        bestLocalX = px;
        bestLocalZ = pz;
        bestHeading = Math.atan2(-dx, -dz);
      }
    }
  }

  const worldX = bestLocalX + chunkOffsetX;
  const worldZ = bestLocalZ + chunkOffsetZ;
  const y = sampleDrivableGroundY(worldX, worldZ, elevation, roads, chunkOffsetX, chunkOffsetZ);
  return { x: worldX, z: worldZ, heading: bestHeading, y };
}

export function createTestCar(): TestCarHandle {
  const group = new THREE.Group();
  group.name = 'ProceduralTestCar';

  const disposables: (THREE.BufferGeometry | THREE.Material)[] = [];
  const track = <T extends THREE.BufferGeometry | THREE.Material>(item: T): T => {
    disposables.push(item);
    return item;
  };

  // PBR Materials (no creatures/people — tinted automotive glass cabin)
  const paintMat = track(
    new THREE.MeshStandardMaterial({
      color: 0xe11d48,
      roughness: 0.28,
      metalness: 0.58,
    }),
  );
  const trimMat = track(
    new THREE.MeshStandardMaterial({
      color: 0x1e293b,
      roughness: 0.72,
      metalness: 0.25,
    }),
  );
  const glassMat = track(
    new THREE.MeshStandardMaterial({
      color: 0x0f172a,
      roughness: 0.12,
      metalness: 0.75,
    }),
  );
  const tireMat = track(
    new THREE.MeshStandardMaterial({
      color: 0x111827,
      roughness: 0.9,
      metalness: 0.05,
    }),
  );
  const rimMat = track(
    new THREE.MeshStandardMaterial({
      color: 0xe2e8f0,
      roughness: 0.25,
      metalness: 0.85,
    }),
  );
  const headlightMat = track(
    new THREE.MeshStandardMaterial({
      color: 0xfffbeb,
      emissive: 0xfef08a,
      emissiveIntensity: 1.5,
      roughness: 0.15,
    }),
  );
  const taillightMat = track(
    new THREE.MeshStandardMaterial({
      color: 0xef4444,
      emissive: 0xdc2626,
      emissiveIntensity: 0.8,
      roughness: 0.2,
    }),
  );

  // Lower chassis / underbody skirt
  const underGeom = track(new THREE.BoxGeometry(1.88, 0.24, 4.28));
  const underMesh = new THREE.Mesh(underGeom, trimMat);
  underMesh.position.set(0, 0.36, 0);
  underMesh.castShadow = true;
  underMesh.receiveShadow = true;
  group.add(underMesh);

  // Main painted body shell
  const bodyGeom = track(new THREE.BoxGeometry(1.84, 0.52, 4.18));
  const bodyMesh = new THREE.Mesh(bodyGeom, paintMat);
  bodyMesh.position.set(0, 0.72, 0);
  bodyMesh.castShadow = true;
  bodyMesh.receiveShadow = true;
  group.add(bodyMesh);

  // Sloped front hood cap for aerodynamic silhouette
  const hoodGeom = track(new THREE.BoxGeometry(1.74, 0.12, 1.28));
  const hoodMesh = new THREE.Mesh(hoodGeom, paintMat);
  hoodMesh.position.set(0, 0.96, -1.36);
  hoodMesh.rotation.x = 0.08;
  hoodMesh.castShadow = true;
  group.add(hoodMesh);

  // Cabin roof & pillars
  const cabinRoofGeom = track(new THREE.BoxGeometry(1.48, 0.12, 1.82));
  const cabinRoofMesh = new THREE.Mesh(cabinRoofGeom, paintMat);
  cabinRoofMesh.position.set(0, 1.46, 0.18);
  cabinRoofMesh.castShadow = true;
  group.add(cabinRoofMesh);

  // Tinted cabin greenhouse (zero interior people/creatures)
  const glassGeom = track(new THREE.BoxGeometry(1.52, 0.48, 2.08));
  const glassMesh = new THREE.Mesh(glassGeom, glassMat);
  glassMesh.position.set(0, 1.2, 0.16);
  glassMesh.castShadow = true;
  group.add(glassMesh);

  // Front & rear bumpers
  const bumperGeom = track(new THREE.BoxGeometry(1.88, 0.22, 0.16));
  const frontBumper = new THREE.Mesh(bumperGeom, trimMat);
  frontBumper.position.set(0, 0.44, -2.14);
  group.add(frontBumper);
  const rearBumper = new THREE.Mesh(bumperGeom, trimMat);
  rearBumper.position.set(0, 0.44, 2.14);
  group.add(rearBumper);

  // Side mirrors
  const mirrorGeom = track(new THREE.BoxGeometry(0.18, 0.1, 0.14));
  const mirrorL = new THREE.Mesh(mirrorGeom, paintMat);
  mirrorL.position.set(-0.98, 1.04, -0.52);
  group.add(mirrorL);
  const mirrorR = new THREE.Mesh(mirrorGeom, paintMat);
  mirrorR.position.set(0.98, 1.04, -0.52);
  group.add(mirrorR);

  // Headlights (front -Z) & Tail lights (rear +Z)
  const lightGeom = track(new THREE.BoxGeometry(0.36, 0.14, 0.08));
  for (const sx of [-0.62, 0.62]) {
    const hl = new THREE.Mesh(lightGeom, headlightMat);
    hl.position.set(sx, 0.74, -2.1);
    group.add(hl);

    const tl = new THREE.Mesh(lightGeom, taillightMat);
    tl.position.set(sx, 0.78, 2.1);
    group.add(tl);
  }

  // Subtle projected ground headlight glow plane (fast, zero dynamic SpotLight shader overhead)
  const beamGeom = track(new THREE.PlaneGeometry(2.6, 5.5));
  beamGeom.rotateX(-Math.PI / 2);
  const beamMat = track(
    new THREE.MeshBasicMaterial({
      color: 0xfef3c7,
      transparent: true,
      opacity: 0.16,
      depthWrite: false,
    }),
  );
  const beamMesh = new THREE.Mesh(beamGeom, beamMat);
  beamMesh.position.set(0, 0.07, -4.6);
  group.add(beamMesh);

  // Wheels (4 rolling wheels, front 2 have steering yaw pivots)
  const tireGeom = track(new THREE.CylinderGeometry(WHEEL_RADIUS, WHEEL_RADIUS, 0.26, 16));
  tireGeom.rotateZ(Math.PI / 2);
  const rimGeom = track(new THREE.CylinderGeometry(WHEEL_RADIUS * 0.58, WHEEL_RADIUS * 0.58, 0.275, 10));
  rimGeom.rotateZ(Math.PI / 2);

  const rollingMeshes: THREE.Group[] = [];
  const frontSteerPivots: THREE.Group[] = [];

  const wheelCoords: { x: number; z: number; front: boolean }[] = [
    { x: -0.92, z: -1.32, front: true },
    { x: 0.92, z: -1.32, front: true },
    { x: -0.92, z: 1.32, front: false },
    { x: 0.92, z: 1.32, front: false },
  ];

  for (const w of wheelCoords) {
    const steerPivot = new THREE.Group();
    steerPivot.position.set(w.x, WHEEL_RADIUS, w.z);
    group.add(steerPivot);

    const spinGroup = new THREE.Group();
    steerPivot.add(spinGroup);

    const tire = new THREE.Mesh(tireGeom, tireMat);
    tire.castShadow = true;
    spinGroup.add(tire);

    const rim = new THREE.Mesh(rimGeom, rimMat);
    spinGroup.add(rim);

    rollingMeshes.push(spinGroup);
    if (w.front) frontSteerPivots.push(steerPivot);
  }

  const state: CarKinematics = {
    x: 0,
    y: 0.2,
    z: 0,
    heading: 0,
    speedMps: 0,
    steerAngle: 0,
  };

  let wheelSpin = 0;

  const syncTransform = (
    elevation: ElevationField | null,
    roads: StreetRoad[],
    chunkOffsetX = 0,
    chunkOffsetZ = 0,
    dt = 0.016,
  ) => {
    group.position.set(state.x, state.y, state.z);
    group.rotation.order = 'YXZ';
    group.rotation.y = state.heading;

    if (elevation) {
      // Sample terrain pitch & roll with smooth damping for natural slope transitions
      const fwdX = -Math.sin(state.heading);
      const fwdZ = -Math.cos(state.heading);
      const rightX = Math.cos(state.heading);
      const rightZ = -Math.sin(state.heading);

      const hFront = sampleDrivableGroundY(state.x + fwdX * 1.5, state.z + fwdZ * 1.5, elevation, roads, chunkOffsetX, chunkOffsetZ);
      const hBack = sampleDrivableGroundY(state.x - fwdX * 1.5, state.z - fwdZ * 1.5, elevation, roads, chunkOffsetX, chunkOffsetZ);
      const hRight = sampleDrivableGroundY(state.x + rightX * 0.95, state.z + rightZ * 0.95, elevation, roads, chunkOffsetX, chunkOffsetZ);
      const hLeft = sampleDrivableGroundY(state.x - rightX * 0.95, state.z - rightZ * 0.95, elevation, roads, chunkOffsetX, chunkOffsetZ);

      const targetPitch = THREE.MathUtils.clamp(Math.atan2(hFront - hBack, 3.0), -0.35, 0.35);
      const targetRoll = THREE.MathUtils.clamp(Math.atan2(hLeft - hRight, 1.9), -0.25, 0.25);
      group.rotation.x = THREE.MathUtils.damp(group.rotation.x, targetPitch, 9.5, dt);
      group.rotation.z = THREE.MathUtils.damp(group.rotation.z, targetRoll, 9.5, dt);
    } else {
      group.rotation.x = 0;
      group.rotation.z = 0;
    }
  };

  return {
    group,
    state,
    placeAt: (x: number, z: number, heading: number, groundY: number) => {
      state.x = x;
      state.y = groundY;
      state.z = z;
      state.heading = heading;
      state.speedMps = 0;
      state.steerAngle = 0;
      syncTransform(null, []);
    },
    shiftOrigin: (dx: number, dz: number) => {
      state.x -= dx;
      state.z -= dz;
      group.position.x = state.x;
      group.position.z = state.z;
    },
    step: (dt, input, elevation, roads, chunkOffsetX = 0, chunkOffsetZ = 0) => {
      const prevX = state.x;
      const prevY = state.y;
      const prevZ = state.z;

      const throttle = input.forward ? 1 : 0;
      const reverse = input.backward ? 1 : 0;

      // Longitudinal acceleration / braking / reverse
      if (input.brake) {
        const sign = Math.sign(state.speedMps);
        const nextMag = Math.max(0, Math.abs(state.speedMps) - BRAKE_DECEL * dt);
        state.speedMps = sign * nextMag;
      } else if (throttle && !reverse) {
        if (state.speedMps < 0) {
          state.speedMps = Math.min(0, state.speedMps + BRAKE_DECEL * dt);
        } else {
          state.speedMps = Math.min(MAX_FORWARD_SPEED, state.speedMps + ACCEL_RATE * dt);
        }
      } else if (reverse && !throttle) {
        if (state.speedMps > 0.4) {
          state.speedMps = Math.max(0, state.speedMps - BRAKE_DECEL * dt);
        } else {
          state.speedMps = Math.max(-MAX_REVERSE_SPEED, state.speedMps - REVERSE_RATE * dt);
        }
      } else {
        state.speedMps *= Math.exp(-COAST_DRAG * dt);
        if (Math.abs(state.speedMps) < 0.05) state.speedMps = 0;
      }

      // Brake / taillight glow feedback
      const brakingNow =
        input.brake ||
        (reverse && state.speedMps > 0.3) ||
        (throttle && state.speedMps < -0.3) ||
        state.speedMps < -0.2;
      taillightMat.emissiveIntensity = brakingNow ? 2.4 : 0.75;

      // Smooth steering input & kinematic turn rate
      const targetSteer = (input.left ? 1 : 0) - (input.right ? 1 : 0);
      state.steerAngle = THREE.MathUtils.damp(state.steerAngle, targetSteer * 0.44, 12.0, dt);

      for (const pivot of frontSteerPivots) {
        pivot.rotation.y = state.steerAngle;
      }

      if (Math.abs(state.speedMps) > 0.08) {
        const dirSign = state.speedMps >= 0 ? 1 : -1;
        const speedFactor = Math.min(1, Math.abs(state.speedMps) / 4.2);
        const turnRate = state.steerAngle * 2.4 * dirSign * speedFactor;
        state.heading += turnRate * dt;
      }

      // Integrate horizontal position along local -Z forward vector
      const fwdX = -Math.sin(state.heading);
      const fwdZ = -Math.cos(state.heading);
      let nextX = state.x + fwdX * state.speedMps * dt;
      let nextZ = state.z + fwdZ * state.speedMps * dt;

      // Keep car out of deep coastal ocean if driving right onto the shoreline
      if (elevation?.isCoastal && elevation.sampleRawElevation(nextX - chunkOffsetX, nextZ - chunkOffsetZ) <= 0.12) {
        nextX = state.x;
        nextZ = state.z;
        state.speedMps *= 0.25;
      }

      state.x = nextX;
      state.z = nextZ;

      // Smooth terrain elevation handling with forward lookahead so slopes rise/dip cleanly without sinking or snapping
      const hCenter = sampleDrivableGroundY(state.x, state.z, elevation, roads, chunkOffsetX, chunkOffsetZ);
      const hFront = sampleDrivableGroundY(state.x + fwdX * 1.55, state.z + fwdZ * 1.55, elevation, roads, chunkOffsetX, chunkOffsetZ);
      const hRear = sampleDrivableGroundY(state.x - fwdX * 1.55, state.z - fwdZ * 1.55, elevation, roads, chunkOffsetX, chunkOffsetZ);
      const aheadSign = state.speedMps >= -0.2 ? 1 : -1;
      const lookDist = 2.6 + Math.abs(state.speedMps) * 0.15;
      const hAhead = sampleDrivableGroundY(
        state.x + fwdX * aheadSign * lookDist,
        state.z + fwdZ * aheadSign * lookDist,
        elevation,
        roads,
        chunkOffsetX,
        chunkOffsetZ,
      );

      const targetSurfaceY = Math.max(
        hCenter,
        (hFront + hRear) * 0.5,
        hCenter * 0.68 + hAhead * 0.32 - 0.03,
      );
      const smoothY = THREE.MathUtils.damp(state.y, targetSurfaceY, 10.5, dt);
      state.y = Math.max(smoothY, hCenter - 0.04);

      // Spin wheels visually matching distance traveled
      wheelSpin -= (state.speedMps * dt) / WHEEL_RADIUS;
      for (const wheel of rollingMeshes) {
        wheel.rotation.x = wheelSpin;
      }

      syncTransform(elevation, roads, chunkOffsetX, chunkOffsetZ, dt);

      return {
        dx: state.x - prevX,
        dy: state.y - prevY,
        dz: state.z - prevZ,
        speedKmh: Math.round(Math.abs(state.speedMps) * 3.6),
      };
    },
    dispose: () => {
      for (const d of disposables) {
        d.dispose();
      }
    },
  };
}
