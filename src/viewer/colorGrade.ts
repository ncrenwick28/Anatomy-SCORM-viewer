import * as THREE from 'three';
import type { LightingSettings } from '../shared/types';

/**
 * Colour adjustments for the model (contrast, white balance, saturation, vibrance). They are applied in each
 * model material's fragment shader, in linear light just before tone mapping, so they change the model only:
 * the background, markers and answer-area overlays keep their colours. Exposure is the renderer's
 * tone-mapping exposure (LightingSettings.exposure) and is not handled here.
 */

export interface GradeValues {
  contrast: number;
  temperature: number;
  tint: number;
  saturation: number;
  vibrance: number;
}

export const NEUTRAL_GRADE: GradeValues = { contrast: 0, temperature: 0, tint: 0, saturation: 0, vibrance: 0 };

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const pct = (v: number | undefined) => clamp(Number.isFinite(v) ? (v as number) : 0, -100, 100) / 100;

/** The adjustment values of a lighting setting; missing values (older projects) are neutral. */
export function gradeOf(l: Partial<LightingSettings>): GradeValues {
  return { contrast: l.contrast ?? 0, temperature: l.temperature ?? 0, tint: l.tint ?? 0, saturation: l.saturation ?? 0, vibrance: l.vibrance ?? 0 };
}

const LUMA = [0.2126, 0.7152, 0.0722] as const;

/**
 * Per-channel gains for white balance. Temperature +100 is warm (more red, less blue); tint +100 is magenta
 * (less green), −100 green. The gains are scaled so a grey surface keeps its brightness.
 */
export function whiteBalanceGains(temperature: number, tint: number): [number, number, number] {
  const t = pct(temperature) * 0.3;
  const m = pct(tint) * 0.25;
  const g: [number, number, number] = [(1 + t) * (1 + m / 2), 1 - m, (1 - t) * (1 + m / 2)];
  const y = g[0] * LUMA[0] + g[1] * LUMA[1] + g[2] * LUMA[2];
  return [g[0] / y, g[1] / y, g[2] / y];
}

/** Exponent used for contrast around mid grey: 1 is unchanged. */
export function contrastExponent(contrast: number): number {
  const c = pct(contrast);
  return c >= 0 ? 1 + 0.7 * c : 1 + 0.5 * c;
}

/** CPU version of the shader, for tests: grades one linear RGB colour. */
export function gradeColor(rgb: [number, number, number], g: GradeValues): [number, number, number] {
  const wb = whiteBalanceGains(g.temperature, g.tint);
  let c = rgb.map((v, i) => v * wb[i]) as [number, number, number];
  const k = contrastExponent(g.contrast);
  c = c.map((v) => 0.18 * Math.pow(Math.max(v, 0) / 0.18, k)) as [number, number, number];
  const luma = (x: number[]) => x[0] * LUMA[0] + x[1] * LUMA[1] + x[2] * LUMA[2];
  let y = luma(c);
  c = c.map((v) => Math.max(y + (v - y) * (1 + pct(g.saturation)), 0)) as [number, number, number];
  y = luma(c);
  const mx = Math.max(...c);
  const sat = mx > 1e-5 ? (mx - Math.min(...c)) / mx : 0;
  const amount = pct(g.vibrance) * (1 - sat);
  return c.map((v) => Math.max(y + (v - y) * (1 + amount), 0)) as [number, number, number];
}

export interface GradeUniforms {
  avGradeOn: { value: boolean };
  avWhiteBalance: { value: THREE.Vector3 };
  avContrast: { value: number };
  avSaturation: { value: number };
  avVibrance: { value: number };
  [key: string]: THREE.IUniform;
}

export function createGradeUniforms(): GradeUniforms {
  return {
    avGradeOn: { value: false },
    avWhiteBalance: { value: new THREE.Vector3(1, 1, 1) },
    avContrast: { value: 1 },
    avSaturation: { value: 0 },
    avVibrance: { value: 0 },
  };
}

export function updateGradeUniforms(u: GradeUniforms, g: GradeValues): void {
  const wb = whiteBalanceGains(g.temperature, g.tint);
  u.avWhiteBalance.value.set(wb[0], wb[1], wb[2]);
  u.avContrast.value = contrastExponent(g.contrast);
  u.avSaturation.value = pct(g.saturation);
  u.avVibrance.value = pct(g.vibrance);
  u.avGradeOn.value = Object.values(g).some((v) => Math.abs(v) > 1e-6);
}

const PARS = /* glsl */ `
uniform bool avGradeOn;
uniform vec3 avWhiteBalance;
uniform float avContrast;
uniform float avSaturation;
uniform float avVibrance;
vec3 avGrade( vec3 c ) {
  const vec3 W = vec3( 0.2126, 0.7152, 0.0722 );
  c *= avWhiteBalance;
  c = 0.18 * pow( max( c, vec3( 0.0 ) ) / 0.18, vec3( avContrast ) );
  float y = dot( c, W );
  c = max( mix( vec3( y ), c, 1.0 + avSaturation ), vec3( 0.0 ) );
  y = dot( c, W );
  float mx = max( c.r, max( c.g, c.b ) );
  float sat = mx > 1e-5 ? ( mx - min( c.r, min( c.g, c.b ) ) ) / mx : 0.0;
  c = max( mix( vec3( y ), c, 1.0 + avVibrance * ( 1.0 - sat ) ), vec3( 0.0 ) );
  return c;
}
`;

const GRADED = new WeakSet<THREE.Material>();

/**
 * Makes a material use the viewer's colour adjustments. The uniforms object is shared, so changing its
 * values (updateGradeUniforms) takes effect on the next frame without recompiling.
 */
export function applyGrade(material: THREE.Material, uniforms: GradeUniforms): void {
  if (GRADED.has(material) || (material as THREE.ShaderMaterial).isShaderMaterial) return;
  GRADED.add(material);
  const previous = material.onBeforeCompile;
  const previousKey = material.customProgramCacheKey;
  material.onBeforeCompile = (shader, renderer) => {
    previous.call(material, shader, renderer);
    if (!shader.fragmentShader.includes('#include <tonemapping_fragment>')) return;
    Object.assign(shader.uniforms, uniforms);
    shader.fragmentShader = shader.fragmentShader
      .replace('void main() {', `${PARS}\nvoid main() {`)
      .replace('#include <tonemapping_fragment>', 'if ( avGradeOn ) gl_FragColor.rgb = avGrade( gl_FragColor.rgb );\n#include <tonemapping_fragment>');
  };
  material.customProgramCacheKey = () => `${previousKey.call(material)}|av-grade-1`;
  material.needsUpdate = true;
}

/** Applies the colour adjustments to every material of a loaded model. */
export function applyGradeToModel(root: THREE.Object3D, uniforms: GradeUniforms): void {
  root.traverse((o) => {
    const m = o as THREE.Mesh;
    if (!m.isMesh) return;
    for (const mat of Array.isArray(m.material) ? m.material : [m.material]) applyGrade(mat, uniforms);
  });
}
