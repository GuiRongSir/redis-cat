import { useId } from 'react';
import {
  CHART_STEP_MS,
  CHART_WINDOW_MS,
  PLOT_MARGIN,
  areaFor,
  buildSeries,
  clockLabel,
  domainFor,
  formatReading,
  indexAt,
  latestValue,
  plotY,
  scaleByTime,
  windowStart,
  type MetricKind,
  type Point,
} from '../lib/metrics';
import type { MetricSample } from '../lib/types';

/**
 * The box every series is drawn in, in units of its own. The svg is stretched to
 * the tile on both axes, so this height is not a pixel count: it is the scale the
 * vertical readings and their gridlines are written in, and css gives the box
 * whatever height the tile has. Text stays out of the box for the same reason
 * the axis labels are HTML — a stretched box stretches its letters too.
 */
const WIDTH = 300;
const HEIGHT = 96;

/** One tick every five seconds across the thirty-second window, ends included. */
const STEPS = CHART_WINDOW_MS / CHART_STEP_MS;
const TICKS = Array.from({ length: STEPS + 1 }, (_, index) => index);

/** Four bands from zero to the top of the range: five labels, five gridlines. */
const Y_BANDS = 4;

interface MetricChartProps {
  title: string;
  kind: MetricKind;
  samples: MetricSample[];
  /** A ratio, which has to be read against a whole hundred, not against its own peak. */
  ceiling?: number;
  /** A second series on this box's scale, both of them read under these labels. */
  pair?: { kind: MetricKind; labels: [string, string] };
}

function toAttribute(points: Point[]): string {
  return points.map(([x, y]) => `${x},${y}`).join(' ');
}

function read(values: (number | null)[], kind: MetricKind): string {
  const latest = latestValue(values);
  return latest === null ? '—' : formatReading(kind, latest);
}

/**
 * One metric's history: its newest reading, and the thirty seconds that led to
 * it on a time axis marked every five seconds.
 *
 * Nothing is animated and nothing is interactive — the readings arrive a second
 * apart, and a chart that can be hovered over would promise a precision the
 * server never reported.
 */
export function MetricChart({ title, kind, samples, ceiling, pair }: MetricChartProps) {
  // The gradient is per tile: two charts sharing an id would share one hue.
  const areaId = `area-${useId().replace(/:/g, '')}`;
  // The window is cut after the slopes are measured, so the first reading in it
  // is a rate over the interval that really elapsed, not a stand-in for one.
  const start = windowStart(samples);
  const windowed = samples.slice(start);
  const primary = buildSeries(samples, kind).slice(start);
  const secondary = pair ? buildSeries(samples, pair.kind).slice(start) : null;
  // Both series of a shared box are read against one scale, or comparing their
  // shapes would be comparing two different axes.
  const domain = domainFor(secondary ? [...primary, ...secondary] : primary, ceiling);
  const line = scaleByTime(windowed, primary, domain, WIDTH, HEIGHT);
  const other = secondary ? scaleByTime(windowed, secondary, domain, WIDTH, HEIGHT) : null;
  // The newest reading is the right-hand end of the axis, so every tick names a
  // clock time: -30s through now, written as the wall clock it stood at.
  const newest = samples.at(-1)?.atMs ?? 0;
  const ticks = TICKS.map((index) => ({
    key: index,
    left: `${(index / STEPS) * 100}%`,
    at: newest - (STEPS - index) * CHART_STEP_MS,
  }));
  // The value axis. Both the label and the line it names are placed by the same
  // share of the box, so the two cannot drift apart as the tile grows.
  const band = (HEIGHT - PLOT_MARGIN * 2) / Y_BANDS;
  const yTicks = Array.from({ length: Y_BANDS + 1 }, (_, step) => {
    const y = PLOT_MARGIN + step * band;
    return {
      key: step,
      y,
      top: `${(y / HEIGHT) * 100}%`,
      label: formatReading(kind, domain.max - ((domain.max - domain.min) * step) / Y_BANDS),
    };
  });
  // A dot on every tick, at the height the series had when that tick was now.
  // The reading is looked up by its own timestamp, so a tick with nothing close
  // behind it carries no dot rather than borrowing its neighbour's value.
  const dotsFor = (values: (number | null)[]) =>
    ticks.flatMap((tick) => {
      const index = indexAt(windowed, tick.at, CHART_STEP_MS / 2);
      const value = index < 0 ? null : values[index];
      if (value === null || value === undefined) {
        return [];
      }
      return [
        {
          key: tick.key,
          left: tick.left,
          top: `${(plotY(value, domain, HEIGHT) / HEIGHT) * 100}%`,
        },
      ];
    });
  const primaryDots = dotsFor(primary);
  const secondaryDots = secondary ? dotsFor(secondary) : [];
  const axisTop = `${((HEIGHT - PLOT_MARGIN) / HEIGHT) * 100}%`;

  return (
    <figure className="metric-chart" data-plot={kind}>
      <figcaption className="metric-chart__head">
        <span className="metric-chart__title">{title}</span>
        {pair && secondary ? (
          <span className="metric-chart__reads">
            <span className="metric-chart__read metric-chart__read--a">{pair.labels[0]}</span>
            <b className="metric-chart__figure">{read(primary, kind)}</b>
            <span className="metric-chart__read metric-chart__read--b">{pair.labels[1]}</span>
            <b className="metric-chart__figure">{read(secondary, pair.kind)}</b>
          </span>
        ) : (
          <b className="metric-chart__figure">{read(primary, kind)}</b>
        )}
      </figcaption>

      <div className="metric-chart__plot">
        <div className="metric-chart__yaxis" aria-hidden="true">
          {yTicks.map((tick) => (
            <span key={tick.key} className="metric-chart__ytick" style={{ top: tick.top }}>
              {tick.label}
            </span>
          ))}
        </div>
        <div className="metric-chart__canvas">
          <svg
            className="metric-chart__svg"
            viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
            preserveAspectRatio="none"
            role="img"
            aria-label={title}
          >
            <defs>
              <linearGradient id={areaId} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0" className="metric-chart__stop--top" />
                <stop offset="1" className="metric-chart__stop--bottom" />
              </linearGradient>
            </defs>
            {yTicks.map((tick) => (
              <line
                key={tick.key}
                className="metric-chart__grid"
                x1={0}
                y1={tick.y}
                x2={WIDTH}
                y2={tick.y}
              />
            ))}
            {/* The axes are drawn last of the structural lines so the box has an
                edge the labels sit outside of, rather than a wash of gridlines
                that the values appear to float inside. */}
            <line
              className="metric-chart__axis"
              x1={0}
              y1={PLOT_MARGIN}
              x2={0}
              y2={HEIGHT - PLOT_MARGIN}
            />
            <line
              className="metric-chart__axis"
              x1={0}
              y1={HEIGHT - PLOT_MARGIN}
              x2={WIDTH}
              y2={HEIGHT - PLOT_MARGIN}
            />
            <polygon
              className="metric-chart__area"
              fill={`url(#${areaId})`}
              points={toAttribute(areaFor(line, HEIGHT))}
            />
            <polyline className="metric-chart__line" points={toAttribute(line)} />
            {other ? (
              <polyline className="metric-chart__line--alt" points={toAttribute(other)} />
            ) : null}
          </svg>
          {/* The box is stretched to the tile, so a dot drawn in it would come
              out an ellipse. Marks are HTML laid over it at the same shares. */}
          <div className="metric-chart__marks" aria-hidden="true">
            {ticks.map((tick) => (
              <span
                key={`axis-${tick.key}`}
                className="metric-chart__dot metric-chart__dot--axis"
                style={{ left: tick.left, top: axisTop }}
              />
            ))}
            {primaryDots.map((dot) => (
              <span
                key={`mark-${dot.key}`}
                className="metric-chart__dot"
                style={{ left: dot.left, top: dot.top }}
              />
            ))}
            {secondaryDots.map((dot) => (
              <span
                key={`alt-${dot.key}`}
                className="metric-chart__dot metric-chart__dot--alt"
                style={{ left: dot.left, top: dot.top }}
              />
            ))}
          </div>
        </div>
        <div className="metric-chart__xaxis" aria-hidden="true">
          {ticks.map((tick) => (
            <span key={tick.key} className="metric-chart__tick" style={{ left: tick.left }}>
              {clockLabel(tick.at)}
            </span>
          ))}
        </div>
      </div>
    </figure>
  );
}
