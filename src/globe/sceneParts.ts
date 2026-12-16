import * as THREE from 'three';
import { GLOBE_RADIUS, latLonToVector3 } from './projection';

export interface GlobeCoreHandle {
  group: THREE.Group;
  coreMaterial: THREE.MeshStandardMaterial;
}

export function createGlobeCore(initialPolarColor: string): GlobeCoreHandle {
  const group = new THREE.Group();
  group.name = 'GlobeCore';

  const coreGeom = new THREE.SphereGeometry(GLOBE_RADIUS * 0.9985, 64, 48);
  const coreMaterial = new THREE.MeshStandardMaterial({
    color: new THREE.Color(initialPolarColor),
    roughness: 0.92,
    metalness: 0.04,
  });

  const coreMesh = new THREE.Mesh(coreGeom, coreMaterial);
  coreMesh.name = 'GlobeInnerSphere';
  coreMesh.renderOrder = 0;
  group.add(coreMesh);

  return { group, coreMaterial };
}

export interface AtmosphereHandle {
  mesh: THREE.Mesh<THREE.SphereGeometry, THREE.ShaderMaterial>;
  setColor: (hex: string) => void;
}

export function createAtmosphereMesh(initialColor: string): AtmosphereHandle {
  const geometry = new THREE.SphereGeometry(GLOBE_RADIUS * 1.045, 64, 48);
  const material = new THREE.ShaderMaterial({
    uniforms: {
      glowColor: { value: new THREE.Color(initialColor) },
      intensity: { value: 0.72 },
    },
    vertexShader: `
      varying vec3 vNormalView;
      varying vec3 vViewPos;
      void main() {
        vNormalView = normalize(normalMatrix * normal);
        vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
        vViewPos = -mvPos.xyz;
        gl_Position = projectionMatrix * mvPos;
      }
    `,
    fragmentShader: `
      uniform vec3 glowColor;
      uniform float intensity;
      varying vec3 vNormalView;
      varying vec3 vViewPos;
      void main() {
        vec3 viewDir = normalize(vViewPos);
        float facing = max(0.0, dot(-vNormalView, viewDir));
        float outerFade = smoothstep(0.0, 0.34, facing);
        float alpha = pow(outerFade, 1.8) * intensity;
        gl_FragColor = vec4(glowColor, alpha);
      }
    `,
    side: THREE.BackSide,
    transparent: true,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });

  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = 'AtmosphereRim';
  mesh.renderOrder = 30;

  return {
    mesh,
    setColor: (hex: string) => {
      material.uniforms.glowColor.value.set(hex);
    },
  };
}

export interface GraticuleHandle {
  group: THREE.Group;
  updateOpacity: (altitudeRatio: number) => void;
  dispose: () => void;
}

export function createGraticuleGroup(): GraticuleHandle {
  const group = new THREE.Group();
  group.name = 'CartographicGraticule';
  const r = GLOBE_RADIUS * 1.0008;

  const gridMaterial = new THREE.LineBasicMaterial({
    color: 0x94a3b8,
    transparent: true,
    opacity: 0.2,
    depthWrite: false,
  });

  const majorMaterial = new THREE.LineBasicMaterial({
    color: 0x38bdf8,
    transparent: true,
    opacity: 0.42,
    depthWrite: false,
  });

  for (let lat = -75; lat <= 75; lat += 15) {
    const pts: THREE.Vector3[] = [];
    for (let lon = -180; lon <= 180; lon += 4) {
      pts.push(latLonToVector3(lat, lon, r));
    }
    const geom = new THREE.BufferGeometry().setFromPoints(pts);
    const line = new THREE.Line(geom, lat === 0 ? majorMaterial : gridMaterial);
    line.renderOrder = 22;
    group.add(line);
  }

  for (let lon = -180; lon < 180; lon += 15) {
    const pts: THREE.Vector3[] = [];
    for (let lat = -85; lat <= 85; lat += 3) {
      pts.push(latLonToVector3(lat, lon, r));
    }
    const geom = new THREE.BufferGeometry().setFromPoints(pts);
    const line = new THREE.Line(geom, lon === 0 ? majorMaterial : gridMaterial);
    line.renderOrder = 22;
    group.add(line);
  }

  return {
    group,
    updateOpacity: (altitudeRatio: number) => {
      // Fade graticule cleanly below ~25 km altitude so grid lines never obstruct street inspection
      const fade = THREE.MathUtils.smoothstep(altitudeRatio, 0.0025, 0.025);
      gridMaterial.opacity = 0.2 * fade;
      majorMaterial.opacity = 0.42 * fade;
    },
    dispose: () => {
      group.traverse((obj) => {
        if (obj instanceof THREE.Line) obj.geometry.dispose();
      });
      gridMaterial.dispose();
      majorMaterial.dispose();
    },
  };
}

export interface LocationMarkerHandle {
  group: THREE.Group;
  setLatLon: (lat: number, lon: number) => void;
  updateScale: (cameraDistance: number) => void;
  dispose: () => void;
}

/**
 * Multi-part procedural 3D location pin (4 sub-components with varied PBR finishes)
 * anchored flush to the globe surface normal at the chosen coordinate.
 */
export function createLocationMarker(): LocationMarkerHandle {
  const group = new THREE.Group();
  group.name = 'LocationMarkerPin';
  group.visible = false;

  const pinPivot = new THREE.Group();
  group.add(pinPivot);

  // 1. Outer metallic collar ring
  const ringGeom = new THREE.TorusGeometry(22, 2.8, 12, 32);
  ringGeom.rotateX(Math.PI / 2);
  const ringMat = new THREE.MeshStandardMaterial({
    color: 0xf8fafc,
    metalness: 0.85,
    roughness: 0.2,
  });
  const ringMesh = new THREE.Mesh(ringGeom, ringMat);
  ringMesh.position.y = 1.6;
  ringMesh.renderOrder = 25;
  pinPivot.add(ringMesh);

  // 2. Matte slate anchor pad
  const baseGeom = new THREE.CylinderGeometry(13, 15, 4, 24);
  const baseMat = new THREE.MeshStandardMaterial({
    color: 0x0f172a,
    metalness: 0.25,
    roughness: 0.65,
  });
  const baseMesh = new THREE.Mesh(baseGeom, baseMat);
  baseMesh.position.y = 2;
  baseMesh.renderOrder = 25;
  pinPivot.add(baseMesh);

  // 3. Tapered titanium stem
  const stemGeom = new THREE.CylinderGeometry(2.8, 4.8, 44, 16);
  const stemMat = new THREE.MeshStandardMaterial({
    color: 0xcbd5e1,
    metalness: 0.9,
    roughness: 0.18,
  });
  const stemMesh = new THREE.Mesh(stemGeom, stemMat);
  stemMesh.position.y = 24;
  stemMesh.renderOrder = 25;
  pinPivot.add(stemMesh);

  // 4. Emissive beacon head
  const headGeom = new THREE.SphereGeometry(13.5, 24, 24);
  const headMat = new THREE.MeshStandardMaterial({
    color: 0xf97316,
    emissive: 0xea580c,
    emissiveIntensity: 0.85,
    roughness: 0.22,
    metalness: 0.15,
  });
  const headMesh = new THREE.Mesh(headGeom, headMat);
  headMesh.position.y = 52;
  headMesh.renderOrder = 25;
  pinPivot.add(headMesh);

  const upVec = new THREE.Vector3(0, 1, 0);
  const normalVec = new THREE.Vector3();

  return {
    group,
    setLatLon: (lat: number, lon: number) => {
      latLonToVector3(lat, lon, GLOBE_RADIUS + 0.0005, group.position);
      normalVec.copy(group.position).normalize();
      group.quaternion.setFromUnitVectors(upVec, normalVec);
      group.visible = true;
    },
    updateScale: (cameraDistance: number) => {
      const altitude = Math.max(0.008, cameraDistance - GLOBE_RADIUS);
      const scale = THREE.MathUtils.clamp(altitude * 0.0008, 0.00004, 1.35);
      pinPivot.scale.setScalar(scale);
    },
    dispose: () => {
      [ringGeom, baseGeom, stemGeom, headGeom].forEach((g) => g.dispose());
      [ringMat, baseMat, stemMat, headMat].forEach((m) => m.dispose());
    },
  };
}

export function createStarfield(): {
  points: THREE.Points;
  dispose: () => void;
} {
  const starCount = 1500;
  const positions = new Float32Array(starCount * 3);
  const colors = new Float32Array(starCount * 3);

  const palette = [
    new THREE.Color(0xe2e8f0),
    new THREE.Color(0xbae6fd),
    new THREE.Color(0xfef3c7),
    new THREE.Color(0xcbd5e1),
  ];

  for (let i = 0; i < starCount; i++) {
    const u = Math.random();
    const v = Math.random();
    const theta = 2 * Math.PI * u;
    const phi = Math.acos(2 * v - 1);
    const r = 4800 + Math.random() * 2700;

    positions[i * 3] = r * Math.sin(phi) * Math.cos(theta);
    positions[i * 3 + 1] = r * Math.cos(phi);
    positions[i * 3 + 2] = r * Math.sin(phi) * Math.sin(theta);

    const tint = palette[i % palette.length];
    const brightness = 0.45 + Math.random() * 0.55;
    colors[i * 3] = tint.r * brightness;
    colors[i * 3 + 1] = tint.g * brightness;
    colors[i * 3 + 2] = tint.b * brightness;
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geometry.computeBoundingSphere();

  const canvas = document.createElement('canvas');
  canvas.width = 32;
  canvas.height = 32;
  const ctx = canvas.getContext('2d')!;
  const grad = ctx.createRadialGradient(16, 16, 0, 16, 16, 16);
  grad.addColorStop(0, 'rgba(255,255,255,1)');
  grad.addColorStop(0.35, 'rgba(255,255,255,0.7)');
  grad.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 32, 32);

  const sprite = new THREE.CanvasTexture(canvas);
  sprite.colorSpace = THREE.SRGBColorSpace;

  const material = new THREE.PointsMaterial({
    size: 42,
    map: sprite,
    vertexColors: true,
    transparent: true,
    opacity: 0.85,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });

  const points = new THREE.Points(geometry, material);
  points.name = 'Starfield';

  return {
    points,
    dispose: () => {
      geometry.dispose();
      material.dispose();
      sprite.dispose();
    },
  };
}
