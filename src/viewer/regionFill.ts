import * as THREE from 'three';
import { outlineSize } from '../shared/region';
import type { RegionOutline } from '../shared/types';

/**
 * Filled highlight of a quiz answer area, drawn on the model's own surface.
 *
 * For each outline the meshes that were shown when it was drawn are drawn a second time with a shader that
 * keeps only the fragments that (a) project inside the outline as seen from its eye and (b) were visible from
 * that eye, tested against a depth map rendered once from the same viewpoint (shadow-map style). The result is a
 * soft, anti-aliased fill with a bright rim and an inner glow that fades in, and stays correct from any angle.
 */

const MAX_POINTS = 240;

export interface OutlineBasis {
  eye: THREE.Vector3;
  forward: THREE.Vector3;
  up: THREE.Vector3;
  right: THREE.Vector3;
}

const vertexShader = /* glsl */ `
  varying vec3 vWorld;
  varying vec3 vNormal;
  void main() {
    vec4 world = modelMatrix * vec4(position, 1.0);
    vWorld = world.xyz;
    vNormal = normalize(mat3(modelMatrix) * normal);
    gl_Position = projectionMatrix * viewMatrix * world;
  }
`;

const fragmentShader = /* glsl */ `
  uniform vec3 uEye;
  uniform vec3 uFwd;
  uniform vec3 uRight;
  uniform vec3 uUp;
  uniform vec4 uPts[${MAX_POINTS / 2}];
  uniform int uCount;
  uniform float uSize;
  uniform sampler2D uDepth;
  uniform mat4 uShadowPV;
  uniform float uLift;
  uniform vec3 uFill;
  uniform vec3 uRim;
  uniform float uReveal;
  varying vec3 vWorld;
  varying vec3 vNormal;

  vec2 pt(int i) {
    vec4 v = uPts[i / 2];
    return (i - (i / 2) * 2) == 0 ? v.xy : v.zw;
  }

  void main() {
    vec3 d = vWorld - uEye;
    float f = dot(d, uFwd);
    if (f <= 0.0) discard;
    vec2 p = vec2(dot(d, uRight), dot(d, uUp)) / f;

    // Seen from the eye the outline was drawn from? (depth map with a small offset along the normal)
    vec3 n = normalize(vNormal);
    vec3 toEye = normalize(uEye - vWorld);
    vec3 lifted = vWorld + n * uLift * (dot(n, toEye) < 0.0 ? -1.0 : 1.0);
    vec4 sc = uShadowPV * vec4(lifted, 1.0);
    sc.xyz /= sc.w;
    vec2 uv = sc.xy * 0.5 + 0.5;
    if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) discard;
    float depth = sc.z * 0.5 + 0.5;
    if (depth > texture2D(uDepth, uv).r + 0.0004) discard;

    // Signed distance to the outline (positive inside), in the outline's own units.
    bool inside = false;
    float md = 1e9;
    vec2 a = pt(uCount - 1);
    for (int i = 0; i < ${MAX_POINTS}; i++) {
      if (i >= uCount) break;
      vec2 b = pt(i);
      if ((b.y > p.y) != (a.y > p.y) && p.x < (a.x - b.x) * (p.y - b.y) / (a.y - b.y) + b.x) inside = !inside;
      vec2 ab = a - b;
      float t = clamp(dot(p - b, ab) / max(dot(ab, ab), 1e-12), 0.0, 1.0);
      md = min(md, length(p - (b + t * ab)));
      a = b;
    }
    float sd = inside ? md : -md;
    float aa = max(length(fwidth(p)), 1e-6);
    float cover = smoothstep(-aa, aa, sd);
    if (cover <= 0.0) discard;

    float rimW = uSize * 0.014;
    float rim = 1.0 - smoothstep(rimW * 0.5, rimW * 1.5, sd);
    float glow = 1.0 - smoothstep(0.0, uSize * 0.16, sd);
    float facing = mix(0.75, 1.0, abs(dot(n, normalize(cameraPosition - vWorld))));
    vec3 col = mix(uFill, uRim, rim * 0.85);
    float alpha = (0.30 + glow * 0.22) * facing;
    alpha = mix(alpha, 0.95, rim);
    gl_FragColor = vec4(col, alpha * cover * uReveal);
    #include <colorspace_fragment>
  }
`;

export class RegionFill {
  readonly group = new THREE.Group();
  private readonly targets: THREE.WebGLRenderTarget[] = [];
  private readonly materials: THREE.ShaderMaterial[] = [];
  private start = performance.now();

  constructor(
    renderer: THREE.WebGLRenderer,
    outlines: { outline: RegionOutline; basis: OutlineBasis; meshes: THREE.Mesh[] }[],
    allMeshes: THREE.Mesh[],
    bounds: { center: THREE.Vector3; radius: number },
  ) {
    this.group.name = 'answer-area-fill';
    for (const { outline, basis, meshes } of outlines) {
      if (outline.points.length < 3 || !meshes.length) continue;
      const pts = outline.points.slice(0, MAX_POINTS);
      let maxX = 0, maxY = 0;
      for (const [x, y] of pts) {
        maxX = Math.max(maxX, Math.abs(x));
        maxY = Math.max(maxY, Math.abs(y));
      }
      // A camera at the eye that sees the whole outline, for the visibility depth map.
      const halfY = Math.max(maxY, 1e-4) * 1.08;
      const halfX = Math.max(maxX, 1e-4) * 1.08;
      const dist = basis.eye.distanceTo(bounds.center);
      const near = Math.max(bounds.radius * 0.002, dist - bounds.radius * 1.3);
      const far = dist + bounds.radius * 1.3;
      const cam = new THREE.PerspectiveCamera((2 * Math.atan(halfY) * 180) / Math.PI, halfX / halfY, near, far);
      cam.position.copy(basis.eye);
      cam.up.copy(basis.up);
      cam.lookAt(basis.eye.clone().add(basis.forward));
      cam.updateMatrixWorld();
      cam.updateProjectionMatrix();

      const h = 1024;
      const w = Math.max(64, Math.min(2048, Math.round(h * cam.aspect)));
      const rt = new THREE.WebGLRenderTarget(w, h, { depthBuffer: true });
      rt.depthTexture = new THREE.DepthTexture(w, h, THREE.UnsignedIntType);
      this.targets.push(rt);
      this.renderDepth(renderer, rt, cam, meshes, allMeshes);

      const packed: THREE.Vector4[] = [];
      for (let i = 0; i < MAX_POINTS / 2; i++) {
        const a = pts[i * 2];
        const b = pts[i * 2 + 1];
        packed.push(new THREE.Vector4(a?.[0] ?? 0, a?.[1] ?? 0, b?.[0] ?? 0, b?.[1] ?? 0));
      }
      const mat = new THREE.ShaderMaterial({
        vertexShader,
        fragmentShader,
        transparent: true,
        depthWrite: false,
        depthTest: true,
        depthFunc: THREE.LessEqualDepth,
        polygonOffset: true,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -4,
        side: THREE.DoubleSide,
        uniforms: {
          uEye: { value: basis.eye.clone() },
          uFwd: { value: basis.forward.clone() },
          uRight: { value: basis.right.clone() },
          uUp: { value: basis.up.clone() },
          uPts: { value: packed },
          uCount: { value: pts.length },
          uSize: { value: outlineSize(pts) },
          uDepth: { value: rt.depthTexture },
          uShadowPV: { value: cam.projectionMatrix.clone().multiply(cam.matrixWorldInverse) },
          uLift: { value: bounds.radius * 0.004 },
          uFill: { value: new THREE.Color('#1fb6ff') },
          uRim: { value: new THREE.Color('#e9fbff') },
          uReveal: { value: 0 },
        },
      });
      this.materials.push(mat);
      for (const m of meshes) {
        if ((m as THREE.SkinnedMesh).isSkinnedMesh) continue;
        const copy = new THREE.Mesh(m.geometry, mat);
        copy.matrixAutoUpdate = false;
        copy.matrix.copy(m.matrixWorld);
        copy.matrixWorld.copy(m.matrixWorld);
        copy.renderOrder = 9;
        copy.raycast = () => undefined;
        copy.frustumCulled = m.frustumCulled;
        this.group.add(copy);
      }
    }
    this.start = performance.now();
  }

  /** Renders only the meshes that were shown when the outline was drawn, depth only, from its eye. */
  private renderDepth(renderer: THREE.WebGLRenderer, rt: THREE.WebGLRenderTarget, cam: THREE.Camera, meshes: THREE.Mesh[], all: THREE.Mesh[]) {
    const scene = new THREE.Scene();
    const depthMat = new THREE.MeshBasicMaterial({ colorWrite: false, side: THREE.DoubleSide });
    const keep = new Set(meshes);
    for (const m of all) {
      if (!keep.has(m) || (m as THREE.SkinnedMesh).isSkinnedMesh) continue;
      const copy = new THREE.Mesh(m.geometry, depthMat);
      copy.matrixAutoUpdate = false;
      copy.matrix.copy(m.matrixWorld);
      copy.matrixWorld.copy(m.matrixWorld);
      copy.frustumCulled = false;
      scene.add(copy);
    }
    const prevTarget = renderer.getRenderTarget();
    const prevClear = renderer.getClearAlpha();
    renderer.setRenderTarget(rt);
    renderer.setClearAlpha(0);
    renderer.clear(true, true, true);
    renderer.render(scene, cam);
    renderer.setRenderTarget(prevTarget);
    renderer.setClearAlpha(prevClear);
    depthMat.dispose();
  }

  /** Advances the fade-in. Returns true while it is still animating. */
  tick(now: number, reducedMotion: boolean): boolean {
    const t = reducedMotion ? 1 : Math.min(1, (now - this.start) / 450);
    const eased = 1 - Math.pow(1 - t, 3);
    for (const m of this.materials) m.uniforms.uReveal.value = eased;
    return t < 1;
  }

  dispose(): void {
    this.group.removeFromParent();
    this.materials.forEach((m) => m.dispose());
    this.targets.forEach((t) => {
      t.depthTexture?.dispose();
      t.dispose();
    });
  }
}
