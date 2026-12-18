import { PieChart } from 'echarts/charts';
import { TooltipComponent } from 'echarts/components';
import * as echarts from 'echarts/core';
import { CanvasRenderer } from 'echarts/renderers';
import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';

import { formatBytes, percentText } from '../lib/format';
import type { TypeSlice } from '../lib/rdb';
import type { KeyType } from '../lib/types';
import { useUiStore } from '../store/ui';

echarts.use([PieChart, TooltipComponent, CanvasRenderer]);

/**
 * The token each type draws with. The pseudo types borrow the hue of the real
 * type they are stored as, the way the type badge and the tree dot already do.
 */
const TYPE_HUE: Record<KeyType, string> = {
  string: '--type-string',
  hash: '--type-hash',
  list: '--type-list',
  set: '--type-set',
  zset: '--type-zset',
  stream: '--type-stream',
  json: '--type-json',
  bitmap: '--type-string',
  hll: '--type-string',
  geo: '--type-zset',
  module: '--text-muted',
  none: '--text-faint',
};

interface RdbTypePieProps {
  rows: TypeSlice[];
}

/**
 * The type histogram as a ring: each slice is a type's share of the dump's
 * value bytes, which is the question the report exists to answer. Every slice
 * is named where it sits, its share under the name, so the ring reads without
 * a legend and without a hover.
 *
 * ECharts paints on a canvas, which cannot read a CSS variable, so every hue
 * is resolved from the document when the chart is built and rebuilt when the
 * theme changes. Nothing is animated: the figures are a report, not a feed.
 */
export function RdbTypePie({ rows }: RdbTypePieProps) {
  const { t } = useTranslation();
  const theme = useUiStore((state) => state.theme);
  const host = useRef<HTMLDivElement | null>(null);
  const chart = useRef<echarts.EChartsType | null>(null);

  useEffect(() => {
    const node = host.current;
    if (!node) {
      return;
    }
    const instance = echarts.init(node, null, { renderer: 'canvas' });
    chart.current = instance;
    const observer = new ResizeObserver(() => instance.resize());
    observer.observe(node);
    return () => {
      observer.disconnect();
      instance.dispose();
      chart.current = null;
    };
  }, []);

  useEffect(() => {
    const instance = chart.current;
    if (!instance) {
      return;
    }
    const styles = getComputedStyle(document.documentElement);
    const read = (token: string) => styles.getPropertyValue(token).trim();
    const ink = read('--text');
    const muted = read('--text-muted');
    const faint = read('--text-faint');
    const surface = read('--bg-elevated');
    const rowOf = (name: string | undefined) => rows.find((row) => row.keyType === name);

    instance.setOption(
      {
        animation: false,
        tooltip: {
          trigger: 'item',
          backgroundColor: read('--tooltip-bg'),
          borderWidth: 0,
          padding: [5, 8],
          textStyle: { color: read('--tooltip-fg'), fontSize: 12.5 },
          formatter: (params: unknown) => {
            const point = params as { name?: string };
            const row = rowOf(point.name);
            if (!row) {
              return '';
            }
            return `${row.keyType} · ${formatBytes(row.bytes)} · ${percentText(row.share)}`;
          },
        },
        series: [
          {
            type: 'pie',
            name: t('rdb.types'),
            // The ring keeps the room its labels need rather than owning the
            // whole box: a share is read beside its slice, not by hovering.
            radius: ['38%', '58%'],
            center: ['50%', '50%'],
            avoidLabelOverlap: true,
            label: {
              show: true,
              // Far enough off the ring that a two-line label clears it: the
              // block is 30px tall, so it needs more than half that as room.
              distanceToLabelLine: 6,
              formatter: (params: unknown) => {
                const point = params as { name?: string };
                const row = rowOf(point.name);
                if (!row) {
                  return '';
                }
                return `{type|${row.keyType}}\n{share|${percentText(row.share)}}`;
              },
              rich: {
                type: { color: ink, fontSize: 11, lineHeight: 15 },
                share: { color: muted, fontSize: 11, lineHeight: 15 },
              },
            },
            labelLine: {
              show: true,
              length: 8,
              length2: 8,
              smooth: false,
              lineStyle: { color: faint, width: 1 },
            },
            itemStyle: { borderColor: surface, borderWidth: 1 },
            emphasis: { scale: false },
            data: rows.map((row) => ({
              name: row.keyType,
              value: row.bytes,
              itemStyle: { color: read(TYPE_HUE[row.keyType]) },
            })),
          },
        ],
      },
      true,
    );
  }, [rows, theme, t]);

  return <div className="rdb-pie" ref={host} role="img" aria-label={t('rdb.types')} />;
}
