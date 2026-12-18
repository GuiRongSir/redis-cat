import { Input } from 'antd';
import { ClipboardPaste, Loader2 } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { readClipboardText } from '../lib/clipboard';
import { parseConnectionText } from '../lib/connectionText';
import type { ConnectionTextProblem, ParsedConnection } from '../lib/connectionText';
import { useEditionStore } from '../store/edition';
import { LicenseLimitNotice } from './LicenseLimitNotice';
import { Button, Modal } from './ui';

/** Why nothing was filled in: the text said nothing, or the clipboard held nothing. */
type Complaint = ConnectionTextProblem | 'clipboard';

/** The sentence each reason is said in. */
const COMPLAINT_KEY: Record<Complaint, string> = {
  clipboard: 'form.parseClipboardEmpty',
  empty: 'form.parseProblemEmpty',
  unknown: 'form.parseProblemUnknown',
  port: 'form.parseProblemPort',
  path: 'form.parseProblemPath',
};

/** Resolves once the browser has painted what was just rendered. */
function nextPaint(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  });
}

interface ParseClipboardDialogProps {
  onClose: () => void;
  /** Receives the connection the text described; the caller applies it and closes. */
  onParsed: (parsed: ParsedConnection) => void;
}

/**
 * Read a connection out of a pasted line.
 *
 * The clipboard is read only when the reader asks for it: seizing it on open
 * would both surprise them and leave nothing on screen to correct. The text
 * therefore lands in the box first, and a parse that finds nothing says which
 * part it could not read instead of closing with a toast.
 */
export function ParseClipboardDialog({ onClose, onParsed }: ParseClipboardDialogProps) {
  const { t } = useTranslation();
  const [text, setText] = useState('');
  const [complaint, setComplaint] = useState<Complaint | null>(null);
  const [reading, setReading] = useState(false);
  const [parsing, setParsing] = useState(false);
  const limited = useEditionStore((state) => {
    const info = state.info;
    return info !== null && !info.capabilities.connectionImport;
  });

  async function readClipboard() {
    if (reading) {
      return;
    }
    setReading(true);
    try {
      const value = await readClipboardText();
      if (!value.trim()) {
        setComplaint('clipboard');
        return;
      }
      setText(value);
      setComplaint(null);
    } finally {
      setReading(false);
    }
  }

  async function parse() {
    if (parsing) {
      return;
    }
    setComplaint(null);
    setParsing(true);
    try {
      // Reading the clipboard is a step of its own now, so this is a local scan
      // of the box's text and lands within the frame. One painted frame of the
      // busy line is all the wait there is, and keeps the answer from looking
      // like nothing happened.
      await nextPaint();
      const result = parseConnectionText(text);
      if (result.connection) {
        onParsed(result.connection);
      } else {
        setComplaint(result.problem);
      }
    } finally {
      setParsing(false);
    }
  }

  return (
    <Modal
      open
      onClose={parsing ? () => {} : onClose}
      labelledBy="parse-clipboard-title"
      className="parse-clipboard-modal"
    >
      <form
        className="modal__panel"
        onSubmit={(event) => {
          event.preventDefault();
          void parse();
        }}
      >
        <header className="modal__head">
          <div className="modal__head-row">
            <span className="modal__icon">
              <ClipboardPaste size={16} aria-hidden="true" />
            </span>
            <div>
              <h2 id="parse-clipboard-title" className="modal__title">
                {t('form.parseTitle')}
              </h2>
            </div>
          </div>
        </header>

        <div className="modal__body">
          <Input.TextArea
            className="input parse-clipboard__text mono"
            value={text}
            rows={12}
            spellCheck={false}
            data-autofocus
            aria-label={t('form.parseSource')}
            placeholder={t('form.parsePlaceholder')}
            onChange={(event) => {
              setText(event.target.value);
              setComplaint(null);
            }}
          />
          {/* One reserved line: the wait, a refusal, or nothing. The dialog is
              centred, so letting this row come and go would move the box. */}
          <div className="parse-clipboard__status">
            {parsing ? (
              <p className="parse-clipboard__busy" role="status">
                <Loader2 size={13} className="spin" aria-hidden="true" />
                {t('form.parseParsing')}
              </p>
            ) : complaint ? (
              <p className="modal__error" role="alert">
                {t(COMPLAINT_KEY[complaint])}
              </p>
            ) : null}
          </div>
          {limited ? (
            <LicenseLimitNotice text={t('settings.licenseLimitConnectionImport')} />
          ) : null}
        </div>

        <footer className="modal__foot">
          <Button
            type="button"
            icon={<ClipboardPaste size={14} />}
            loading={reading}
            disabled={parsing}
            onClick={() => void readClipboard()}
          >
            {t('form.parseReadClipboard')}
          </Button>
          <div className="modal__foot-spacer" />
          <Button type="button" variant="ghost" onClick={onClose} disabled={parsing}>
            {t('common.cancel')}
          </Button>
          <Button type="submit" variant="primary" loading={parsing}>
            {t('form.parseStart')}
          </Button>
        </footer>
      </form>
    </Modal>
  );
}
