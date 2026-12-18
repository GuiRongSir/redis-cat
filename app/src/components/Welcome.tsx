import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Activity,
  BellRing,
  ChevronLeft,
  ChevronRight,
  ClipboardCheck,
  FileSearch,
  FolderTree,
  GitCompare,
  Plus,
  Radio,
  ShieldCheck,
  SquareTerminal,
  Timer,
  Waypoints,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { BrandMark, Button } from './ui';

const features: { icon: LucideIcon; key: string }[] = [
  { icon: FolderTree, key: 'keyspace' },
  { icon: SquareTerminal, key: 'console' },
  { icon: Activity, key: 'telemetry' },
  { icon: Radio, key: 'pubsub' },
  { icon: BellRing, key: 'notify' },
  { icon: Timer, key: 'slowlog' },
  { icon: ShieldCheck, key: 'acl' },
  { icon: Waypoints, key: 'cluster' },
  { icon: FileSearch, key: 'rdb' },
  { icon: ClipboardCheck, key: 'tasks' },
  { icon: GitCompare, key: 'compare' },
];

/** The card the gallery opens centred on, looked up by key so order can change. */
const DEFAULT_FEATURE = 'notify';

/**
 * A single-row, horizontally scrollable gallery. The card nearest the middle
 * is marked as active; arrows and clicking a card both bring it to the centre.
 */
export function Welcome({ onCreate }: { onCreate: () => void }) {
  const { t } = useTranslation();
  const trackRef = useRef<HTMLUListElement>(null);
  const [center, setCenter] = useState(
    () => features.findIndex((feature) => feature.key === DEFAULT_FEATURE),
  );
  const cardsRef = useRef<(HTMLLIElement | null)[]>([]);

  const scrollToCard = useCallback((index: number, behavior: ScrollBehavior = 'smooth') => {
    const track = trackRef.current;
    const card = cardsRef.current[index];
    if (!track || !card) return;
    const left = card.offsetLeft - (track.clientWidth - card.offsetWidth) / 2;
    track.scrollTo({ left, behavior });
  }, []);

  const measure = useCallback(() => {
    const track = trackRef.current;
    if (!track) return;
    const middle = track.scrollLeft + track.clientWidth / 2;
    let nearest = 0;
    let best = Number.POSITIVE_INFINITY;
    cardsRef.current.forEach((card, index) => {
      if (!card) return;
      const distance = Math.abs(card.offsetLeft + card.offsetWidth / 2 - middle);
      if (distance < best) {
        best = distance;
        nearest = index;
      }
    });
    setCenter(nearest);
  }, []);

  const initial = features.findIndex((feature) => feature.key === DEFAULT_FEATURE);
  useEffect(() => {
    const track = trackRef.current;
    if (!track) return;
    // Wait a frame so the rail has its final width before centring the default
    // card — both sides stay populated instead of an empty leading padding.
    const frame = requestAnimationFrame(() => {
      scrollToCard(initial, 'auto');
      measure();
    });
    track.addEventListener('scroll', measure, { passive: true });
    window.addEventListener('resize', measure);
    return () => {
      cancelAnimationFrame(frame);
      track.removeEventListener('scroll', measure);
      window.removeEventListener('resize', measure);
    };
  }, [initial, measure, scrollToCard]);

  const step = useCallback(
    (direction: -1 | 1) => {
      const next = Math.min(features.length - 1, Math.max(0, center + direction));
      scrollToCard(next);
    },
    [center, scrollToCard],
  );

  return (
    <section className="welcome">
      <div className="welcome__watermark" aria-hidden="true">
        <BrandMark size={520} />
      </div>

      <div className="welcome__inner">
        <p className="eyebrow">{t('welcome.eyebrow')}</p>
        <h1 className="welcome__title">{t('welcome.title')}</h1>
        <p className="welcome__body">{t('welcome.body')}</p>

        <div className="welcome__cta">
          <Button variant="primary" icon={<Plus size={15} />} onClick={onCreate}>
            {t('welcome.cta')}
          </Button>
        </div>

        <div className="welcome__gallery">
          <button
            type="button"
            className="welcome__nav welcome__nav--prev"
            onClick={() => step(-1)}
            disabled={center === 0}
            aria-label={t('welcome.prev')}
          >
            <ChevronLeft size={18} aria-hidden="true" />
          </button>

          <ul className="welcome__features" ref={trackRef}>
            <li className="feature-spacer" aria-hidden="true" />
            {features.map(({ icon: Icon, key }, index) => (
              <li
                key={key}
                ref={(node) => {
                  cardsRef.current[index] = node;
                }}
                className={`feature${center === index ? ' feature--center' : ''}`}
                onClick={() => scrollToCard(index)}
              >
                <span className="feature__ghost" aria-hidden="true">
                  <Icon size={104} strokeWidth={1} />
                </span>
                <div className="feature__head">
                  <span className="feature__icon">
                    <Icon size={18} aria-hidden="true" />
                  </span>
                  <span className="feature__index mono">{String(index + 1).padStart(2, '0')}</span>
                </div>
                <div className="feature__content">
                  <h3 className="feature__title">{t(`welcome.features.${key}.title`)}</h3>
                  <p className="feature__body">{t(`welcome.features.${key}.body`)}</p>
                </div>
                <span className="feature__rule" aria-hidden="true" />
              </li>
            ))}
            <li className="feature-spacer" aria-hidden="true" />
          </ul>

          <button
            type="button"
            className="welcome__nav welcome__nav--next"
            onClick={() => step(1)}
            disabled={center === features.length - 1}
            aria-label={t('welcome.next')}
          >
            <ChevronRight size={18} aria-hidden="true" />
          </button>
        </div>
      </div>
    </section>
  );
}
