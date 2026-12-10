import { Contrast, Droplets, PaintBucket, RotateCcw, Sparkles, Sun, Thermometer, type LucideIcon } from 'lucide-react';
import { useState } from 'react';
import { DEFAULT_BACKGROUND, DEFAULT_LIGHTING, type BackgroundSetting, type LightingSettings } from '../../shared/types';

const BACKGROUNDS: { name: string; value: BackgroundSetting }[] = [
  { name: 'Soft grey (default)', value: DEFAULT_BACKGROUND },
  { name: 'White', value: { type: 'solid', color: '#ffffff' } },
  { name: 'Pale blue', value: { type: 'gradient', top: '#f0f7fb', bottom: '#c5dceb' } },
  { name: 'Warm paper', value: { type: 'gradient', top: '#faf6ee', bottom: '#e8dfcc' } },
  { name: 'Slate', value: { type: 'gradient', top: '#3d4a56', bottom: '#1c252e' } },
  { name: 'Black', value: { type: 'solid', color: '#000000' } },
];

const swatch = (b: BackgroundSetting) => (b.type === 'solid' ? b.color : `linear-gradient(180deg, ${b.top}, ${b.bottom})`);
const same = (a: BackgroundSetting, b: BackgroundSetting) => JSON.stringify(a) === JSON.stringify(b);

function Slider({ id, label, value, min, max, step, onChange, unit = '' }: { id: string; label: string; value: number; min: number; max: number; step: number; onChange: (v: number) => void; unit?: string }) {
  return (
    <div className="slider">
      <label htmlFor={id}>{label}</label>
      <input id={id} type="range" min={min} max={max} step={step} value={value} onChange={(e) => onChange(Number(e.target.value))} />
      <output htmlFor={id}>{Number.isInteger(step) ? value : value.toFixed(2)}{unit}</output>
    </div>
  );
}

type AdjustKey = 'exposure' | 'contrast' | 'temperature' | 'tint' | 'saturation' | 'vibrance';

const ADJUSTMENTS: { key: AdjustKey; label: string; name: string; icon: LucideIcon; low: string; high: string }[] = [
  { key: 'exposure', label: 'Exposure', name: 'Exposure', icon: Sun, low: 'Darker', high: 'Brighter' },
  { key: 'contrast', label: 'Contrast', name: 'Contrast', icon: Contrast, low: 'Flatter', high: 'Punchier' },
  { key: 'temperature', label: 'Temp', name: 'Temperature', icon: Thermometer, low: 'Cooler', high: 'Warmer' },
  { key: 'tint', label: 'Tint', name: 'Tint', icon: PaintBucket, low: 'Greener', high: 'More magenta' },
  { key: 'saturation', label: 'Saturation', name: 'Saturation', icon: Droplets, low: 'Greyer', high: 'More colourful' },
  { key: 'vibrance', label: 'Vibrance', name: 'Vibrance', icon: Sparkles, low: 'Muted colours duller', high: 'Muted colours richer' },
];

/** Exposure is stored as the tone-mapping multiplier and shown in stops (EV). */
const toEv = (exposure: number) => Math.round(Math.log2(exposure) * 20) / 20;
const fromEv = (ev: number) => Math.min(4, Math.max(0.25, 2 ** ev));

function adjustValue(l: LightingSettings, key: AdjustKey): number {
  return key === 'exposure' ? toEv(l.exposure) : l[key] ?? 0;
}

function adjustPatch(key: AdjustKey, v: number): Partial<LightingSettings> {
  return key === 'exposure' ? { exposure: fromEv(v) } : { [key]: v };
}

const formatAdjust = (key: AdjustKey, v: number) => (key === 'exposure' ? `${v > 0 ? '+' : ''}${v.toFixed(2)} EV` : `${v > 0 ? '+' : ''}${Math.round(v)}`);

/** Exposure, contrast, white balance, saturation and vibrance of the model: a column of tools, each with one slider. */
function AdjustTools({ lighting, onChange }: { lighting: LightingSettings; onChange: (patch: Partial<LightingSettings>) => void }) {
  const [active, setActive] = useState<AdjustKey>('exposure');
  const tool = ADJUSTMENTS.find((a) => a.key === active)!;
  const value = adjustValue(lighting, active);
  const isExposure = active === 'exposure';
  const anyChanged = ADJUSTMENTS.some((a) => adjustValue(lighting, a.key) !== 0);
  return (
    <div className="adjust">
      <div className="adjust__tools" role="radiogroup" aria-label="Adjustment">
        {ADJUSTMENTS.map((a) => {
          const Icon = a.icon;
          const changed = adjustValue(lighting, a.key) !== 0;
          return (
            <button
              key={a.key}
              type="button"
              role="radio"
              aria-checked={a.key === active}
              className={`adjust__tool ${a.key === active ? 'is-on' : ''}`}
              title={changed ? `${a.name} (${formatAdjust(a.key, adjustValue(lighting, a.key))})` : a.name}
              data-testid={`adjust-${a.key}`}
              onClick={() => setActive(a.key)}
            >
              <Icon aria-hidden="true" />
              <span>{a.label}</span>
              {changed && <span className="adjust__dot"><span className="sr-only">(changed)</span></span>}
            </button>
          );
        })}
      </div>
      <div className="adjust__panel">
        <div className="slider">
          <label htmlFor="adjust-slider">{tool.name}</label>
          <input
            id="adjust-slider"
            type="range"
            min={isExposure ? -2 : -100}
            max={isExposure ? 2 : 100}
            step={isExposure ? 0.05 : 1}
            value={value}
            aria-valuetext={formatAdjust(active, value)}
            onChange={(e) => onChange(adjustPatch(active, Number(e.target.value)))}
            onDoubleClick={() => onChange(adjustPatch(active, 0))}
          />
          <output htmlFor="adjust-slider">{formatAdjust(active, value)}</output>
        </div>
        <div className="adjust__ends" aria-hidden="true"><span>{tool.low}</span><span>{tool.high}</span></div>
        <div className="btn-row" style={{ marginTop: 10 }}>
          <button type="button" className="btn btn--sm" disabled={value === 0} onClick={() => onChange(adjustPatch(active, 0))}><RotateCcw /> Reset {tool.name.toLowerCase()}</button>
          <button type="button" className="btn btn--sm" disabled={!anyChanged} onClick={() => onChange({ exposure: 1, contrast: 0, temperature: 0, tint: 0, saturation: 0, vibrance: 0 })}>Reset all</button>
        </div>
        <p className="hint" style={{ marginTop: 8 }}>Changes the model only, not the background or markers. Double-click the slider to reset it.</p>
      </div>
    </div>
  );
}

export function AppearancePanel({ background, lighting, onBackground, onLighting }: { background: BackgroundSetting; lighting: LightingSettings; onBackground: (b: BackgroundSetting) => void; onLighting: (l: LightingSettings) => void }) {
  const set = (patch: Partial<LightingSettings>) => onLighting({ ...lighting, ...patch });
  const custom = !BACKGROUNDS.some((b) => same(b.value, background));
  return (
    <div className="appearance">
      <fieldset className="field">
        <legend className="label">Background</legend>
        <div className="swatches" role="group" aria-label="Background presets">
          {BACKGROUNDS.map((b) => (
            <button key={b.name} type="button" className="swatch" style={{ background: swatch(b.value) }} aria-pressed={same(b.value, background)} aria-label={b.name} title={b.name} onClick={() => onBackground(b.value)} />
          ))}
          <label className={`swatch swatch--custom ${custom ? 'is-on' : ''}`} title="Custom colour">
            <span className="sr-only">Custom background colour</span>
            <input type="color" value={background.type === 'solid' ? background.color : '#dfe5ec'} onChange={(e) => onBackground({ type: 'solid', color: e.target.value })} />
          </label>
        </div>
        <span className="hint">The background is saved with the model and shown to students. The thumbnail is rendered on it.</span>
      </fieldset>
      <fieldset className="field">
        <legend className="label">Adjust the model's look</legend>
        <AdjustTools lighting={lighting} onChange={set} />
      </fieldset>
      <fieldset className="field">
        <legend className="label">Lighting</legend>
        <Slider id="lt-ambient" label="Fill light" value={lighting.ambient} min={0} max={1.6} step={0.05} onChange={(ambient) => set({ ambient })} />
        <Slider id="lt-key" label="Key light" value={lighting.key} min={0} max={4} step={0.1} onChange={(key) => set({ key })} />
        <Slider id="lt-az" label="Key light angle (left–right)" value={lighting.keyAzimuth} min={-180} max={180} step={5} unit="°" onChange={(keyAzimuth) => set({ keyAzimuth })} />
        <Slider id="lt-el" label="Key light height" value={lighting.keyElevation} min={-20} max={85} step={5} unit="°" onChange={(keyElevation) => set({ keyElevation })} />
        <label className="check"><input type="checkbox" checked={lighting.headlight} onChange={(e) => set({ headlight: e.target.checked })} /><span>Light follows the camera<br /><span className="hint">Keeps the side you are looking at lit as you rotate.</span></span></label>
        <label className="check" style={{ marginTop: 8 }}><input type="checkbox" checked={lighting.environment} onChange={(e) => set({ environment: e.target.checked })} /><span>Soft studio reflections</span></label>
        <button type="button" className="btn btn--sm" style={{ marginTop: 12 }} onClick={() => onLighting({ ...DEFAULT_LIGHTING, exposure: lighting.exposure, contrast: lighting.contrast, temperature: lighting.temperature, tint: lighting.tint, saturation: lighting.saturation, vibrance: lighting.vibrance })}><RotateCcw /> Reset lighting</button>
      </fieldset>
    </div>
  );
}
