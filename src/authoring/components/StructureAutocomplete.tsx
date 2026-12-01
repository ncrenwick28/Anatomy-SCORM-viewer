import { useEffect, useId, useMemo, useState, type InputHTMLAttributes, type KeyboardEvent, type Ref } from 'react';
import type { AnatomyIndex, Suggestion } from '../../shared/anatomy/names';
import { loadAnatomyIndex } from '../anatomy/anatomyIndex';

/** The offline anatomy names index, loaded on first use. */
export function useAnatomyIndex(): { index: AnatomyIndex | null; error: string | null } {
  const [index, setIndex] = useState<AnatomyIndex | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    loadAnatomyIndex().then(
      (i) => alive && setIndex(i),
      (e) => alive && setError((e as Error).message),
    );
    return () => {
      alive = false;
    };
  }, []);
  return { index, error };
}

interface Props extends Omit<InputHTMLAttributes<HTMLInputElement>, 'onChange' | 'value'> {
  value: string;
  index: AnatomyIndex | null;
  onTextChange: (text: string) => void;
  onPick: (s: Suggestion) => void;
  inputRef?: Ref<HTMLInputElement>;
}

/** A text input with an accessible list of anatomy structure suggestions (ARIA 1.2 combobox). */
export function StructureAutocomplete({ value, index, onTextChange, onPick, inputRef, onBlur, onKeyDown, ...rest }: Props) {
  const uid = useId();
  const listId = `${uid}-list`;
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const results = useMemo(() => (open && index && value.trim().length >= 2 ? index.suggest(value, 8) : []), [open, index, value]);
  useEffect(() => setActive(-1), [value]);
  const expanded = open && results.length > 0;

  const pick = (s: Suggestion) => {
    setOpen(false);
    setActive(-1);
    onPick(s);
  };

  const keyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (expanded && e.key === 'ArrowDown') {
      e.preventDefault();
      setActive((i) => (i + 1) % results.length);
    } else if (expanded && e.key === 'ArrowUp') {
      e.preventDefault();
      setActive((i) => (i <= 0 ? results.length - 1 : i - 1));
    } else if (expanded && e.key === 'Enter' && active >= 0) {
      e.preventDefault();
      pick(results[active]);
    } else if (e.key === 'Escape' && expanded) {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
    } else if (!expanded && e.key === 'ArrowDown' && index) {
      setOpen(true);
    }
    onKeyDown?.(e);
  };

  return (
    <div className="ac">
      <input
        {...rest}
        ref={inputRef}
        className="input"
        value={value}
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={expanded}
        aria-controls={listId}
        aria-activedescendant={expanded && active >= 0 ? `${listId}-${active}` : undefined}
        autoComplete="off"
        onChange={(e) => {
          onTextChange(e.target.value);
          setOpen(true);
        }}
        onKeyDown={keyDown}
        onBlur={(e) => {
          setOpen(false);
          onBlur?.(e);
        }}
      />
      <ul id={listId} role="listbox" className="ac-list" hidden={!expanded} aria-label="Anatomy structures" data-testid="structure-suggestions">
        {results.map((s, i) => (
          <li
            key={s.entry.id}
            id={`${listId}-${i}`}
            role="option"
            aria-selected={i === active}
            className={`ac-option ${i === active ? 'is-active' : ''}`}
            // Picking with mousedown keeps focus in the input (no blur closing the list first).
            onMouseDown={(e) => {
              e.preventDefault();
              pick(s);
            }}
            onMouseEnter={() => setActive(i)}
          >
            <span className="ac-option__name">
              {s.side && <span className="ac-option__side">{s.side === 'left' ? 'Left' : 'Right'} </span>}
              {s.entry.name}
            </span>
            {s.entry.latin && s.entry.latin.toLowerCase() !== s.entry.name.toLowerCase() && <span className="ac-option__latin" lang="la">{s.entry.latin}</span>}
            <span className="ac-option__meta">
              {s.entry.kind.replace('_', ' ')}
              {(s.entry.system || s.entry.region) && ` · ${s.entry.system || s.entry.region}`}
              {s.matched && ` · matches “${s.matched}”`}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
