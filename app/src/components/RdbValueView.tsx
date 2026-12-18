import { Copy, Expand, Loader2, Shrink, X } from 'lucide-react';
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';

import { copyToClipboard } from '../lib/clipboard';
import {
  cellDisplay,
  decodePage,
  decodeValue,
  rawSamples,
  type DecodedResult,
} from '../lib/decode';
import { formatBytes } from '../lib/format';
import { autoPickDecoder, autoPickViewer, resolveDecoder, resolveViewer } from '../lib/formatChoices';
import { formatScore } from '../lib/geo';
import { toIpcError } from '../lib/ipc';
import { pageTextSample, sniffDecoder, sniffViewer } from '../lib/sniff';
import type { ValuePage } from '../lib/types';
import { readValueView, writeValueView } from '../lib/valueView';
import type { ViewerFormat } from '../lib/viewer';
import { useFormatChoiceStore } from '../store/formatChoices';
import { CollectionTable, type TableColumn } from './CollectionTable';
import { ValueFormatControls } from './ValueFormatControls';
import { IconButton } from './ui';

// Monaco is heavy, and it is the same editor the live inspector opens, so it is
// fetched the first time a payload of the dump is read rather than with the
// panel itself.
const ValueCodeEditor = lazy(() =>
  import('./ValueCodeEditor').then((module) => ({ default: module.ValueCodeEditor })),
);

/** The page shapes that are read as rows rather than as one payload. */
type GridPage = Extract<ValuePage, { kind: 'hash' | 'list' | 'set' | 'zset' }>;

/** Below this much room, a row pane shares nothing: it takes the area over. */
const PANE_SOLO_WIDTH = 520;

/** Whether a page has anything a decoder or a viewer could act on. */
export function isReadablePage(page: ValuePage): boolean {
  switch (page.kind) {
    case 'string':
    case 'hash':
    case 'list':
    case 'set':
    case 'zset':
    case 'stream':
      return true;
    default:
      return false;
  }
}

/** One line of such a page, whatever the type it came from. */
interface GridRow {
  id: string;
  ordinal: number;
  /** The field of a hash, the member of a sorted set; empty for list and set. */
  name: string;
  /** The payload's stored bytes, base64-encoded — what its own decode runs on. */
  b64: string | null;
  /** The payload as the dump holds it, before the decoder and the viewer. */
  value: string;
  /** The cell's text: this value with the decoder and the viewer applied. */
  display: string;
  score?: number;
}

/** Row identity for the grid. A module constant, so its memoised bodies keep equal. */
const gridRowId = (row: GridRow) => row.id;

/** Nothing is written from this viewer, so the editor's change handler is inert. */
const noChange = () => {};

/** What the payload area shows while the editor chunk is on its way. */
function EditorLoading() {
  return (
    <div className="value-panel__state">
      <Loader2 size={15} className="spin" aria-hidden="true" />
    </div>
  );
}

/**
 * The Monaco language a viewer asks for: JSON gets its service (and its
 * validation), XML and YAML their tokenisers, and every byte-level reading is
 * plain text.
 */
function languageOf(viewer: ViewerFormat): 'json' | 'xml' | 'yaml' | 'plaintext' {
  if (viewer === 'json' || viewer === 'unicodeJson') {
    return 'json';
  }
  if (viewer === 'xml') {
    return 'xml';
  }
  if (viewer === 'yaml') {
    return 'yaml';
  }
  return 'plaintext';
}

/** How one key of the dump is being read. */
export interface ValueReading {
  decoderId: string;
  viewer: ViewerFormat;
  /** The page's payloads after its decoder; null while there is nothing to apply. */
  result: DecodedResult | null;
  changeDecoder: (id: string) => void;
  changeViewer: (format: ViewerFormat) => void;
}

/**
 * The live inspector's reading pipeline, held to one key of the dump: raw bytes
 * through a decoder, that text through a viewer. Both choices are the same pair
 * of dropdowns, are remembered per key, and are guessed from the payload until
 * somebody picks one. Nothing here is written back, so neither choice has a
 * draft to protect and both stay live.
 */
export function useValueReading(key: string | null, page: ValuePage | null): ValueReading {
  const name = key ?? '';
  const [decoderId, setDecoderId] = useState(() => {
    const remembered = readValueView(name).decoder;
    const choice = useFormatChoiceStore.getState();
    return remembered
      ? resolveDecoder(remembered, choice.decoders)
      : autoPickDecoder(
          page ? (sniffDecoder(rawSamples(page) ?? []) ?? null) : null,
          choice.decoders,
          choice.autoDecoders,
        );
  });
  const [viewer, setViewer] = useState<ViewerFormat>(() =>
    resolveViewer(readValueView(name).viewer ?? 'raw', useFormatChoiceStore.getState().viewers),
  );
  // Both choices are held to what preferences leave switched on, and the guess
  // to what they leave to recognise, so a switch thrown in the settings page
  // stops applying here as well.
  const enabledDecoders = useFormatChoiceStore((state) => state.decoders);
  const enabledViewers = useFormatChoiceStore((state) => state.viewers);
  const autoDecoders = useFormatChoiceStore((state) => state.autoDecoders);
  const autoViewers = useFormatChoiceStore((state) => state.autoViewers);
  const activeDecoder = resolveDecoder(decoderId, enabledDecoders);
  const activeViewer = resolveViewer(viewer, enabledViewers);
  const [result, setResult] = useState<DecodedResult | null>(null);
  // An explicit pick outranks the guess, and keeps outranking it as pages turn.
  const pickedDecoder = useRef(Boolean(readValueView(name).decoder));
  const pickedViewer = useRef(Boolean(readValueView(name).viewer));

  // The inspector swaps keys without unmounting this, so the remembered choice
  // is re-read when the selected key changes.
  const [seen, setSeen] = useState(name);
  if (seen !== name) {
    setSeen(name);
    const stored = readValueView(name);
    pickedDecoder.current = Boolean(stored.decoder);
    pickedViewer.current = Boolean(stored.viewer);
    setDecoderId(
      stored.decoder
        ? resolveDecoder(stored.decoder, enabledDecoders)
        : autoPickDecoder(
            page ? (sniffDecoder(rawSamples(page) ?? []) ?? null) : null,
            enabledDecoders,
            autoDecoders,
          ),
    );
    setViewer(stored.viewer ? resolveViewer(stored.viewer, enabledViewers) : 'raw');
    setResult(null);
  }

  // A key nobody has chosen for opens on what its bytes announce, and on the
  // viewer the text suits — the stored text first, the decoded text below.
  useEffect(() => {
    if (!page || pickedDecoder.current) {
      return;
    }
    setDecoderId(
      autoPickDecoder(sniffDecoder(rawSamples(page) ?? []), enabledDecoders, autoDecoders),
    );
  }, [page, enabledDecoders, autoDecoders]);

  useEffect(() => {
    if (!page || pickedViewer.current) {
      return;
    }
    setViewer(autoPickViewer(sniffViewer(pageTextSample(page)), enabledViewers, autoViewers));
  }, [page, enabledViewers, autoViewers]);

  useEffect(() => {
    if (pickedViewer.current || !result) {
      return;
    }
    const sample = result.texts.find((text) => text.length > 0);
    if (sample !== undefined) {
      setViewer(autoPickViewer(sniffViewer(sample), enabledViewers, autoViewers));
    }
  }, [result, enabledViewers, autoViewers]);

  useEffect(() => {
    if (!page || activeDecoder === 'none') {
      setResult(null);
      return;
    }
    let asked = true;
    decodePage(page, activeDecoder)
      .then((decoded) => {
        if (asked) {
          setResult(decoded);
        }
      })
      .catch(() => {
        // A decoder that finds nothing to unpack here is not an error worth
        // showing: the cells fall back to the text the dump holds.
        if (asked) {
          setResult(null);
        }
      });
    return () => {
      asked = false;
    };
  }, [page, activeDecoder]);

  const changeDecoder = useCallback(
    (id: string) => {
      pickedDecoder.current = true;
      setDecoderId(id);
      if (name) {
        writeValueView(name, { decoder: id });
      }
    },
    [name],
  );

  const changeViewer = useCallback(
    (format: ViewerFormat) => {
      pickedViewer.current = true;
      setViewer(format);
      if (name) {
        writeValueView(name, { viewer: format });
      }
    },
    [name],
  );

  return { decoderId: activeDecoder, viewer: activeViewer, result, changeDecoder, changeViewer };
}

/**
 * One key of the dump, drawn with the very viewer the live inspector uses: a
 * string opens in the code editor (read-only here, with its line numbers,
 * folding and JSON colouring), a collection opens in the same resizable grid a
 * live one does, and a stream keeps its id / fields lines. What the live panel
 * adds on top — editing, deleting, comparing a draft — has no meaning in a file
 * that is not written back, so none of it is here.
 */
export function RdbValueView({
  page,
  reading,
  keyName,
}: {
  page: ValuePage;
  reading: ValueReading;
  keyName: string;
}) {
  switch (page.kind) {
    case 'string':
      return <StringValue page={page} reading={reading} />;
    case 'hash':
    case 'list':
    case 'set':
    case 'zset':
      return <GridValue page={page} reading={reading} keyName={keyName} />;
    case 'stream':
      return <StreamValue page={page} reading={reading} />;
    default:
      return null;
  }
}

function StringValue({
  page,
  reading,
}: {
  page: Extract<ValuePage, { kind: 'string' }>;
  reading: ValueReading;
}) {
  const { t } = useTranslation();
  // Bytes through the decoder, that text through the viewer — the same one cell
  // of the pipeline the collection grids run.
  const text = useMemo(
    () => cellDisplay(reading.result, 0, page.data, reading.viewer),
    [page.data, reading.result, reading.viewer],
  );

  return (
    <div className="value-string">
      <div className="value-string__bar">
        <div className="value-string__tools">
          <IconButton label={t('value.copyValue')} onClick={() => void copyToClipboard(text)}>
            <Copy size={13} />
          </IconButton>
        </div>
      </div>
      <Suspense fallback={<EditorLoading />}>
        <ValueCodeEditor
          value={text}
          onChange={noChange}
          readOnly
          language={languageOf(reading.viewer)}
          ariaLabel={t('value.title')}
        />
      </Suspense>
    </div>
  );
}

function GridValue({
  page,
  reading,
  keyName,
}: {
  page: GridPage;
  reading: ValueReading;
  keyName: string;
}) {
  const { t } = useTranslation();
  const [selected, setSelected] = useState<string | null>(null);
  const mainRef = useRef<HTMLDivElement>(null);
  const [solo, setSolo] = useState(false);

  // A new page — a step, or another key of the same type — shows other rows, so
  // the row that was picked is no longer on screen to be pointed at.
  useEffect(() => setSelected(null), [page]);

  // How much room the rows and the pane have to share. A pane squeezed beside
  // the grid is unreadable, so below a measure of room it takes the area over.
  useEffect(() => {
    const box = mainRef.current;
    if (!box || typeof ResizeObserver === 'undefined') {
      return;
    }
    const observer = new ResizeObserver((entries) => {
      setSolo((entries[0]?.contentRect.width ?? box.clientWidth) < PANE_SOLO_WIDTH);
    });
    observer.observe(box);
    return () => observer.disconnect();
  }, []);

  const rows = useMemo<GridRow[]>(() => {
    if (page.kind === 'hash') {
      return page.items.map((entry, index) => ({
        id: entry.field,
        ordinal: page.start + index + 1,
        name: entry.field,
        b64: entry.valueB64 ?? null,
        value: entry.value,
        display: cellDisplay(reading.result, index, entry.value, reading.viewer),
      }));
    }
    if (page.kind === 'zset') {
      return page.items.map((entry, index) => ({
        id: entry.member,
        ordinal: page.start + index + 1,
        name: entry.member,
        b64: entry.memberB64 ?? null,
        value: entry.member,
        display: cellDisplay(reading.result, index, entry.member, reading.viewer),
        score: entry.score,
      }));
    }
    return page.items.map((item, index) => ({
      // A list is addressed by its position, a set by the member itself.
      id: page.kind === 'list' ? String(page.start + index) : item,
      ordinal: page.start + index + 1,
      name: '',
      b64: page.itemsB64[index] ?? null,
      value: item,
      display: cellDisplay(reading.result, index, item, reading.viewer),
    }));
  }, [page, reading.result, reading.viewer]);

  const columns = useMemo<TableColumn<GridRow>[]>(() => {
    const definition: TableColumn<GridRow>[] = [
      {
        id: 'row',
        header: t('value.colRow'),
        size: 44,
        minSize: 36,
        sortValue: (row) => row.ordinal,
        render: (row) => row.ordinal,
      },
    ];
    if (page.kind === 'hash') {
      definition.push({
        id: 'field',
        header: t('value.colField'),
        size: 180,
        minSize: 80,
        sortValue: (row) => row.name,
        render: (row) => <span title={row.name}>{row.name}</span>,
      });
    }
    if (page.kind === 'zset') {
      definition.push({
        id: 'score',
        header: t('value.colScore'),
        size: 96,
        minSize: 56,
        sortValue: (row) => row.score ?? 0,
        render: (row) => formatScore(row.score ?? 0),
      });
    }
    definition.push({
      id: 'value',
      header: t('value.colValue'),
      sortValue: (row) => row.display,
      render: (row) => <span className="value-cell">{row.display}</span>,
    });
    return definition;
  }, [page.kind, t]);

  // Reading is all this grid does, so the only control a row carries is the way
  // to take its text somewhere else; clicking the row itself opens the detail.
  const actions = useMemo(
    () => ({
      size: 34,
      render: (row: GridRow) => (
        <IconButton
          className="ct__act"
          label={t('value.copyValue')}
          onClick={() => void copyToClipboard(row.display)}
        >
          <Copy size={12} aria-hidden="true" />
        </IconButton>
      ),
    }),
    [t],
  );

  const row = selected == null ? null : rows.find((entry) => entry.id === selected) ?? null;
  // A sorted set's payload is the member itself; every other grid's is its value.
  const valueLabel = page.kind === 'zset' ? t('value.member') : t('value.value');

  return (
    <div className="rdb-main" ref={mainRef}>
      <CollectionTable
        rows={rows}
        columns={columns}
        getRowId={gridRowId}
        selectedId={selected}
        onSelect={setSelected}
        actions={actions}
      />
      {row ? (
        <RdbRowDetail
          row={row}
          valueLabel={valueLabel}
          keyName={keyName}
          reading={reading}
          solo={solo}
          onClose={() => setSelected(null)}
        />
      ) : null}
    </div>
  );
}

/**
 * One row of a collection read on its own: the same payload, taken through a
 * decoder and a viewer of its own, because the row may be stored differently
 * from the rest of the page. Read-only here, so it carries what reading needs —
 * the text, the way it is read, and the room to read it in.
 */
function RdbRowDetail({
  row,
  valueLabel,
  keyName,
  reading,
  solo,
  onClose,
}: {
  row: GridRow;
  /** What the row's payload is called — a member, or a plain value. */
  valueLabel: string;
  keyName: string;
  reading: ValueReading;
  /** Too little room beside the grid, so the pane takes the area over. */
  solo: boolean;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [full, setFull] = usePaneFullscreen();
  // The pane reads the way the grid does until a choice is made here; after
  // that its reading is its own and survives the next row it is shown.
  const [decoderId, setDecoderId] = useState(reading.decoderId);
  const [viewer, setViewer] = useState<ViewerFormat>(reading.viewer);
  // A result is kept against the row it was asked for, so the previous row's
  // text can never be shown under the new row's name for the round trip.
  const [decoded, setDecoded] = useState<{ token: string; result: DecodedResult | null } | null>(
    null,
  );

  useEffect(() => {
    if (decoderId === 'none') {
      setDecoded(null);
      return;
    }
    let asked = true;
    decodeValue(decoderId, row.b64)
      .then((result) => {
        if (asked) {
          setDecoded({ token: row.id, result });
        }
      })
      .catch((error) => {
        // A payload the decoder finds nothing in is not a broken row: the pane
        // falls back to the stored text exactly as the grid's cell does.
        if (asked) {
          setDecoded({
            token: row.id,
            result: { texts: [''], errors: [toIpcError(error).message] },
          });
        }
      });
    return () => {
      asked = false;
    };
  }, [decoderId, row.b64, row.id]);

  const result = decoded?.token === row.id ? decoded.result : null;
  const text = useMemo(
    () => cellDisplay(result, 0, row.value, viewer),
    [result, row.value, viewer],
  );
  const byteSize = useMemo(() => new TextEncoder().encode(text).length, [text]);

  return (
    <aside
      className={`value-detail rdb-detail${solo ? ' rdb-detail--solo' : ''}${
        full ? ' value-detail--full' : ''
      }`}
    >
      <header className="value-detail__head">
        <span className="value-detail__title">
          {t('value.row')} {row.ordinal}
        </span>
        {/* Fullscreen hides the inspector head, so the key name rides along. */}
        {full ? (
          <span className="value-detail__key mono" title={keyName}>
            {keyName}
          </span>
        ) : null}
        {row.name ? (
          <span className="value-detail__key mono" title={row.name}>
            {row.name}
          </span>
        ) : null}
        <span className="value-detail__size mono">{formatBytes(byteSize)}</span>
        <div className="value-detail__tools">
          <IconButton label={t('value.copyValue')} onClick={() => void copyToClipboard(text)}>
            <Copy size={14} />
          </IconButton>
          <IconButton
            label={t(full ? 'value.collapse' : 'value.expand')}
            onClick={() => setFull((current) => !current)}
          >
            {full ? <Shrink size={14} /> : <Expand size={14} />}
          </IconButton>
          <IconButton label={t('value.close')} onClick={onClose}>
            <X size={14} />
          </IconButton>
        </div>
      </header>

      <div className="value-detail__field value-detail__field--value">
        <span className="value-detail__label">{valueLabel}</span>
        <Suspense fallback={<EditorLoading />}>
          <ValueCodeEditor
            value={text}
            onChange={noChange}
            readOnly
            language={languageOf(viewer)}
            ariaLabel={valueLabel}
          />
        </Suspense>
      </div>

      {/* The two dropdowns answer for the text directly above them — the panel's
          pair, held to this row. */}
      <footer className="value-detail__foot">
        <ValueFormatControls
          decoderId={decoderId}
          viewerFormat={viewer}
          locked={false}
          onDecoderChange={setDecoderId}
          onViewerChange={setViewer}
        />
      </footer>
    </aside>
  );
}

function StreamValue({
  page,
  reading,
}: {
  page: Extract<ValuePage, { kind: 'stream' }>;
  reading: ValueReading;
}) {
  // A stream's payloads are its fields, flattened across entries — the order
  // the decode ran in, so an entry's field is read by its running index.
  const lines = useMemo(() => {
    let offset = 0;
    return page.entries.map((entry) => {
      const fields = entry.fields.map((field) => {
        const value = cellDisplay(reading.result, offset, field.value, reading.viewer);
        offset += 1;
        return `${field.field}=${value}`;
      });
      return { id: entry.id, text: fields.join('  ') };
    });
  }, [page, reading.result, reading.viewer]);

  return (
    <div className="rdb-scroll">
      <ul className="value-rows mono">
        {lines.map((line) => (
          <li key={line.id} className="value-row value-row--stream">
            <span className="value-row__index">{line.id}</span>
            <span className="value-row__text">{line.text}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Fullscreen for the row pane; Escape leaves it as well as the button. */
function usePaneFullscreen() {
  const [full, setFull] = useState(false);
  useEffect(() => {
    if (!full) {
      return;
    }
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        setFull(false);
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [full]);
  return [full, setFull] as const;
}
