import { RotateCcw, Trash2, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Button, Modal } from './ui';

/** The gestures that reach every terminal of a console at once. */
export type ConsoleBatchAction = 'clear' | 'reset' | 'close';

interface ConsoleBatchDialogProps {
  /** The gesture waiting for its second word, or null while nothing is asked. */
  action: ConsoleBatchAction | null;
  /** How many terminals the gesture reaches. */
  terminals: number;
  /** Database a reset returns the terminals to, named as the browser names it. */
  database: string;
  onCancel: () => void;
  onConfirm: () => void;
}

const TITLE: Record<ConsoleBatchAction, string> = {
  clear: 'console.clearAllTitle',
  reset: 'console.resetAllTitle',
  close: 'console.closeAllTitle',
};

/// The gestures whose window says what it costs before it runs. Closing every
/// terminal is the one that needs no second sentence: the title already says it,
/// and the console opens terminal 1 again either way.
const BODY: Partial<Record<ConsoleBatchAction, string>> = {
  clear: 'console.clearAllBody',
  reset: 'console.resetAllBody',
};

const ACTION: Record<ConsoleBatchAction, string> = {
  clear: 'console.clearAllAction',
  reset: 'console.resetAllAction',
  close: 'console.closeAllAction',
};

const MARK: Record<ConsoleBatchAction, typeof Trash2> = {
  clear: Trash2,
  reset: RotateCcw,
  close: X,
};

/**
 * A gesture that reaches every terminal — emptying them all, putting them all
 * back on the database their profile opens on, closing them all — takes the
 * transcripts of terminals nobody is looking at with it, and there is no undo
 * for that. So it asks once, in a window that says how many terminals it
 * reaches, before anything is dropped.
 */
export function ConsoleBatchDialog({
  action,
  terminals,
  database,
  onCancel,
  onConfirm,
}: ConsoleBatchDialogProps) {
  const { t } = useTranslation();
  // While nothing is asked the window is closed; the copy is still built from a
  // real gesture, so no lookup is ever made with null.
  const current = action ?? 'clear';
  const Mark = MARK[current];
  const body = BODY[current];

  return (
    <Modal open={action !== null} onClose={onCancel} labelledBy="console-batch-title">
      <div className="modal__panel modal__panel--compact">
        <header className="modal__head">
          <div className="modal__head-row">
            <span className="modal__icon modal__icon--danger">
              <Mark size={16} aria-hidden="true" />
            </span>
            <div>
              <h2 className="modal__title" id="console-batch-title">
                {t(TITLE[current])}
              </h2>
              {body ? (
                <p className="modal__subtitle">{t(body, { terminals, database })}</p>
              ) : null}
            </div>
          </div>
        </header>
        <footer className="modal__foot">
          <div className="modal__foot-spacer" />
          <Button variant="ghost" onClick={onCancel} data-autofocus>
            {t('common.cancel')}
          </Button>
          <Button variant="danger" icon={<Mark size={14} />} onClick={onConfirm}>
            {t(ACTION[current])}
          </Button>
        </footer>
      </div>
    </Modal>
  );
}
