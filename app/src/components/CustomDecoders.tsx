import { Check, Pencil, Plus } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { CustomDecoder } from '../lib/types';
import { useDecoderStore } from '../store/decoders';
import { blankDecoder, DecoderDialog } from './DecoderDialog';
import { CollectionTable, type TableColumn } from './CollectionTable';
import { RowDeleteAction } from './RowDeleteConfirm';
import { Button, IconButton } from './ui';

/**
 * Settings section for managing user-defined value decoders. Each decoder wraps
 * an external program that converts raw bytes into readable text. The list is a
 * real grid — the same shape the operation history uses — with one row per
 * decoder showing its name and the two commands it runs; adding or editing
 * opens a modal.
 */
export function CustomDecoders() {
  const { t } = useTranslation();
  const decoders = useDecoderStore((s) => s.decoders);
  const load = useDecoderStore((s) => s.load);
  const remove = useDecoderStore((s) => s.remove);

  useEffect(() => {
    void load();
  }, [load]);

  const [editing, setEditing] = useState<CustomDecoder | null>(null);

  function startAdd() {
    setEditing(blankDecoder());
  }

  function startEdit(decoder: CustomDecoder) {
    setEditing({ ...decoder });
  }

  function startEditById(id: string) {
    const found = decoders.find((d) => d.id === id);
    if (found) startEdit(found);
  }

  function close() {
    setEditing(null);
  }

  async function handleDelete(id: string) {
    await remove(id);
  }

  const columns = useMemo<TableColumn<CustomDecoder>[]>(
    () => [
      {
        id: 'name',
        header: t('settings.decoder.name'),
        size: 110,
        minSize: 80,
        render: (row) => (
          <span className="decoder-cell decoder-cell--name">{row.name}</span>
        ),
      },
      {
        id: 'decode',
        header: t('settings.decoder.decodeTab'),
        minSize: 160,
        resizable: true,
        render: (row) => (
          <span className="decoder-cell mono">{decodeCommand(row)}</span>
        ),
      },
      {
        id: 'encode',
        header: t('settings.decoder.encodeTab'),
        minSize: 160,
        resizable: true,
        render: (row) => {
          const command = encodeCommand(row);
          return <span className="decoder-cell mono">{command || '—'}</span>;
        },
      },
      {
        id: 'auto',
        header: t('settings.decoder.autoDecode'),
        size: 92,
        minSize: 72,
        render: (row) =>
          row.autoDecode ? (
            <span
              className="decoder-auto"
              role="img"
              aria-label={t('settings.decoder.autoDecode')}
              data-tooltip={t('settings.decoder.autoDecode')}
            >
              <Check size={13} aria-hidden="true" />
            </span>
          ) : (
            <span className="decoder-auto decoder-auto--off">—</span>
          ),
      },
    ],
    [t],
  );

  const actions = useMemo(
    () => ({
      size: 72,
      render: (row: CustomDecoder) => (
        <>
          <IconButton
            label={t('settings.decoder.edit')}
            className="ct__act"
            onClick={() => startEdit(row)}
          >
            <Pencil size={12} aria-hidden="true" />
          </IconButton>
          {/* Deleting a decoder drops the entry from SQLite, so there is nothing
              left to reload the way a bad value edit can be. */}
          <RowDeleteAction
            subject={row.name}
            label={t('settings.decoder.delete')}
            onConfirm={() => void handleDelete(row.id)}
          />
        </>
      ),
    }),
    // startEdit / handleDelete are stable enough for this list; t drives labels.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [t],
  );

  return (
    <div className="decoder">
      <div className="decoder__actions">
        <Button
          variant="secondary"
          small
          icon={<Plus size={13} aria-hidden="true" />}
          onClick={startAdd}
        >
          {t('settings.decoder.add')}
        </Button>
      </div>

      {decoders.length > 0 ? (
        <div className="decoder__grid">
          <CollectionTable
            rows={decoders}
            columns={columns}
            getRowId={(row) => row.id}
            selectedId={null}
            onSelect={startEditById}
            actions={actions}
          />
        </div>
      ) : null}

      {editing ? <DecoderDialog value={editing} onClose={close} /> : null}
    </div>
  );
}

/** The decode command: program followed by its arguments. */
function decodeCommand(decoder: CustomDecoder): string {
  return [decoder.decodePath, ...decoder.decodeArgs].join(' ').trim();
}

/** The encode command, or an empty string when the decoder has no encoder. */
function encodeCommand(decoder: CustomDecoder): string {
  if (!decoder.encodePath.trim()) return '';
  return [decoder.encodePath, ...decoder.encodeArgs].join(' ').trim();
}
