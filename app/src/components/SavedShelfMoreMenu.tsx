import { EllipsisVertical, RotateCw, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Modal } from 'antd';
import { useTranslation } from 'react-i18next';

import { useSavedKeysStore } from '../store/savedKeys';

interface SavedShelfMoreMenuProps {
  connectionId: string;
  /** The database whose shelf this menu manages. */
  db: number;
  /** Which shelf this menu manages; only its own rows can be cleared. */
  mode: 'favorites' | 'history';
  onRefresh: () => void;
}

/**
 * The overflow beside a saved shelf's refresh button. It repeats refresh and
 * adds the one destructive action the shelf owns: emptying that shelf for this
 * connection. The question is asked in a modal so the whole shelf is named
 * before anything is deleted.
 */
export function SavedShelfMoreMenu({
  connectionId,
  db,
  mode,
  onRefresh,
}: SavedShelfMoreMenuProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [anchor, setAnchor] = useState<{ left: number; top: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const shelf = t(mode === 'favorites' ? 'keyspace.keyMode.favorites' : 'keyspace.keyMode.history');

  useEffect(() => {
    if (!open) {
      return;
    }
    const close = () => setOpen(false);
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) {
        return;
      }
      close();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        close();
      }
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', close);
    window.addEventListener('scroll', close, true);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', close);
      window.removeEventListener('scroll', close, true);
    };
  }, [open]);

  function toggle() {
    if (open) {
      setOpen(false);
      return;
    }
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) {
      return;
    }
    setAnchor({ left: rect.right, top: rect.bottom + 4 });
    setOpen(true);
  }

  function confirmClear() {
    setOpen(false);
    setConfirmOpen(true);
  }

  async function clear() {
    if (mode === 'favorites') {
      await useSavedKeysStore.getState().clearFavorites(connectionId, db);
    } else {
      await useSavedKeysStore.getState().clearHistory(connectionId, db);
    }
  }

  return (
    <>
      <button
        type="button"
        className="db-row__tool"
        ref={triggerRef}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t('keyspace.more')}
        data-tooltip={t('keyspace.more')}
        onClick={toggle}
      >
        <EllipsisVertical size={12} aria-hidden="true" />
      </button>
      {open && anchor
        ? createPortal(
            <div
              className="key-filter__menu key-filter__more-menu"
              role="menu"
              ref={menuRef}
              style={{ left: anchor.left, top: anchor.top }}
            >
              <button
                type="button"
                className="key-filter__option"
                role="menuitem"
                onClick={() => {
                  setOpen(false);
                  onRefresh();
                }}
              >
                <RotateCw size={13} aria-hidden="true" />
                <span className="key-filter__option-label">
                  {t('keyspace.savedRefresh')}
                </span>
              </button>
              <span className="key-filter__more-sep" aria-hidden="true" />
              <button
                type="button"
                className="key-filter__option key-filter__option--danger"
                role="menuitem"
                onClick={confirmClear}
              >
                <Trash2 size={13} aria-hidden="true" />
                <span className="key-filter__option-label">
                  {t(
                    mode === 'favorites'
                      ? 'keyspace.savedClearFavorites'
                      : 'keyspace.savedClearHistory',
                  )}
                </span>
              </button>
            </div>,
            document.body,
          )
        : null}
      <Modal
        open={confirmOpen}
        title={t('keyspace.savedClearConfirmTitle', { shelf })}
        okText={t('common.ok')}
        cancelText={t('common.cancel')}
        okButtonProps={{ danger: true }}
        onCancel={() => setConfirmOpen(false)}
        onOk={() => {
          setConfirmOpen(false);
          void clear();
        }}
      >
        {t('keyspace.savedClearConfirmBody', { shelf, db })}
      </Modal>
    </>
  );
}
