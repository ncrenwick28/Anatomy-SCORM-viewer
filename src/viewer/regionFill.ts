import * as THREE from 'three';
import { outlineSize } from '../shared/region';
import type { RegionOutline } from '../shared/types';

/**
 * Filled highlight of a quiz answer area: a 2D overlay of the drawn loop.
 *
 * Each outline is filled on a flat quad that faces the view it was drawn from, placed at the depth of the
 * structure inside it and drawn over the model (no depth test). From the quiz view it covers exactly the area
 * the author drew, whatever the model's meshes are like (and also where the loop went just off the model).
 * A shader keeps the fragments inside the loop (even-odd, so self-crossing loops work) and gives a soft,
 * anti-aliased fill with a bright rim and an inner glow that fades in.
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
  void main() {
    vec4 world = modelMatrix * vec4(position, 1.0);
    vWorld = world.xyz;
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
  uniform vec3 uFill;
  uniform vec3 uRim;
  uniform float uReveal;
  varying vec3 vWorld;

  vec2 pt(int i) {
    vec4 v = uPts[i / 2];
    return (i - (i / 2) * 2) == 0 ? v.xy : v.zw;
  }

  void main() {
    vec3 d = vWorld - uEye;
    float f = dot(d, uFwd);
    if (f <= 0.0) discard;
    vec2 p = vec2(dot(d, uRight), dot(d, uUp)) / f;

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
    vec3 col = mix(uFill, uRim, rim * 0.85);
    float alpha = 0.30 + glow * 0.22;
    alpha = mix(alpha, 0.95, rim);
    gl_FragColor = vec4(col, alpha * cover * uReveal);
    #include <colorspace_fragment>
  }
`;

export class RegionFill {
  readonly group = new THREE.Group();
  private readonly materials: THREE.ShaderMaterial[] = [];
  private readonly geometries: THREE.BufferGeometry[] = [];
  private start = performance.now();

  /** `depth`: distance along the view direction at which each outline's flat fill is placed. */
  constructor(outlines: { outline: RegionOutline; basis: OutlineBasis; depth: number }[]) {
    this.group.name = 'answer-area-fill';
    for (const { outline, basis, depth } of outlines) {
      if (outline.points.length < 3) continue;
      const pts = outline.points.slice(0, MAX_POINTS);
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const [x, y] of pts) {
        minX = Math.min(minX, x);
        maxX = Math.max(maxX, x);
        minY = Math.min(minY, y);
        maxY = Math.max(maxY, y);
      }
      // A quad just larger than the loop (room for the anti-aliased edge), in the plane at `depth`.
      const pad = outlineSize(pts) * 0.05;
      const at = (x: number, y: number) => basis.eye.clone().addScaledVector(basis.forward, depth).addScaledVector(basis.right, x * depth).addScaledVector(basis.up, y * depth);
      const corners = [at(minX - pad, minY - pad), at(maxX + pad, minY - pad), at(maxX + pad, maxY + pad), at(minX - pad, maxY + pad)];
      const geo = new THREE.BufferGeometry().setFromPoints(corners);
      geo.setIndex([0, 1, 2, 0, 2, 3]);
      this.geometries.push(geo);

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
        depthTest: false,
        side: THREE.DoubleSide,
        uniforms: {
          uEye: { value: basis.eye.clone() },
          uFwd: { value: basis.forward.clone() },
          uRight: { value: basis.right.clone() },
          uUp: { value: basis.up.clone() },
          uPts: { value: packed },
          uCount: { value: pts.length },
          uSize: { value: outlineSize(pts) },
          uFill: { value: new THREE.Color('#1fb6ff') },
          uRim: { value: new THREE.Color('#e9fbff') },
          uReveal: { value: 0 },
        },
      });
      this.materials.push(mat);
      const quad = new THREE.Mesh(geo, mat);
      quad.renderOrder = 9;
      quad.raycast = () => undefined;
      quad.frustumCulled = false;
      this.group.add(quad);
    }
    this.start = performance.now();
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
    this.geometries.forEach((g) => g.dispose());
  }
}
