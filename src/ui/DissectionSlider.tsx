import { Layers } from 'lucide-react';

export interface SliderLayer {
  id: string;
  name: string;
}

/**
 * The dissection slider: steps from the surface model down through its deeper layers. Each step shows one
 * layer's model in place of the others (they are aligned, so the view stays put).
 */
export function DissectionSlider({ layers, value, onChange, disabled, disabledReason }: { layers: SliderLayer[]; value: string; onChange: (id: string) => void; disabled?: boolean; disabledReason?: string }) {
  if (layers.length < 2) return null;
  const idx = Math.max(0, layers.findIndex((l) => l.id === value));
  const current = layers[idx];
  return (
    <div className="dissect" role="group" aria-label="Dissection layers" data-testid="dissection-slider" title={disabled ? disabledReason : undefined}>
      <div className="dissect__head">
        <Layers size={16} aria-hidden="true" />
        <span>Dissect</span>
        <span className="dissect__count">{idx + 1} / {layers.length}</span>
      </div>
      <strong className="dissect__name" aria-live="polite" data-testid="dissection-layer-name">{current.name}</strong>
      <input
        type="range"
        className="dissect__range"
        min={0}
        max={layers.length - 1}
        step={1}
        value={idx}
        disabled={disabled}
        aria-label="Dissection depth"
        aria-valuetext={`${current.name} (layer ${idx + 1} of ${layers.length})`}
        onChange={(e) => onChange(layers[Number(e.target.value)]?.id ?? layers[0].id)}
        data-testid="dissection-range"
      />
      <div className="dissect__ends" aria-hidden="true">
        <span>Surface</span>
        <span>Deep</span>
      </div>
      {disabled && disabledReason && <p className="dissect__note">{disabledReason}</p>}
    </div>
  );
}
