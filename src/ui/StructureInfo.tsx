import { ExternalLink } from 'lucide-react';
import { WIKIPEDIA_TEXT_LICENCE, type Annotation } from '../shared/types';
import { sanitiseUrl } from '../shared/richtext';
import { useResolvedUrl } from './Assets';

/** Latin name and identifiers of a linked structure, shown under the annotation title. */
export function StructureNames({ annotation: a }: { annotation: Annotation }) {
  const s = a.structure;
  if (!s) return null;
  return (
    <p className="struct-names" data-testid="structure-names">
      {s.latin && <span className="struct-names__latin" lang="la">{s.latin}</span>}
      {s.latin && s.ta98 && ' · '}
      {s.ta98 && <span className="struct-names__id" title="Terminologia Anatomica (TA98)">TA98 {s.ta98}</span>}
    </p>
  );
}

/** The Wikipedia image with its credit. */
export function WikiFigure({ annotation: a }: { annotation: Annotation }) {
  const img = a.wiki?.image;
  const url = useResolvedUrl(img?.src ?? null);
  if (!img || !img.src) return null;
  const source = sanitiseUrl(img.sourceUrl);
  const licence = sanitiseUrl(img.licenceUrl);
  return (
    <figure className="wiki-figure" data-testid="wiki-figure">
      {url ? <img src={url} alt={`Illustration: ${a.structure?.name ?? a.label}`} width={img.width || undefined} height={img.height || undefined} loading="lazy" decoding="async" /> : <div className="img-placeholder wiki-figure__ph" aria-hidden="true" />}
      <figcaption className="wiki-credit">
        Image: {source ? <a href={source} target="_blank" rel="noopener noreferrer">{img.artist || 'Wikimedia Commons'}</a> : img.artist || 'Wikimedia Commons'}
        {', '}
        {licence ? <a href={licence} target="_blank" rel="noopener noreferrer license">{img.licence}</a> : img.licence}
        {', via Wikimedia Commons'}
      </figcaption>
    </figure>
  );
}

/** Info box fields from the Wikipedia article ("Origin", "Insertion", "Nerve"… or "From", "Innervates"…). */
export function WikiFacts({ annotation: a }: { annotation: Annotation }) {
  const facts = a.wiki?.facts;
  if (!facts?.length) return null;
  return (
    <section className="wiki-facts" aria-label="Details" data-testid="wiki-facts">
      <h4 className="wiki-facts__title">Details</h4>
      <dl>
        {facts.map((f) => (
          <div key={f.label} className="wiki-facts__row">
            <dt>{f.label}</dt>
            <dd>{f.value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

/** CC BY-SA credit and "read more" link for Wikipedia text. Shown on every annotation that uses it. */
export function WikiCredit({ annotation: a }: { annotation: Annotation }) {
  const w = a.wiki;
  const url = w && sanitiseUrl(w.url);
  if (!w || !url) return null;
  return (
    <p className="wiki-credit wiki-credit--text" data-testid="wiki-credit">
      {w.textUsed || w.facts?.length ? (
        <>
          {w.textUsed ? 'Text' : 'Details'} adapted from the Wikipedia article “<a href={url} target="_blank" rel="noopener noreferrer">{w.title}</a>”, available under{' '}
          <a href={WIKIPEDIA_TEXT_LICENCE.url} target="_blank" rel="noopener noreferrer license">{WIKIPEDIA_TEXT_LICENCE.name}</a>.{' '}
        </>
      ) : null}
      <a className="wiki-more" href={url} target="_blank" rel="noopener noreferrer">
        <ExternalLink size={14} aria-hidden="true" /> Read more on Wikipedia<span className="sr-only"> (opens in a new tab)</span>
      </a>
    </p>
  );
}
