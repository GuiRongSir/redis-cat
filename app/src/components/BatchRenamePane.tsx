import { Input } from 'antd';
import { useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { toIpcError } from '../lib/ipc';
import {
  buildRenamePairs,
  countRenameChanges,
  duplicateTargets,
  type RenameMode,
  type RenameRule,
} from '../lib/rename';
import type { ConnectionProfile } from '../lib/types';
import { useBatchStore, type RenameOutcome } from '../store/batch';
import { fileRun, openRun, stepRun } from '../store/jobs';
import { useTaskStore } from '../store/tasks';
import { useToastStore } from '../store/toast';
import { Button, Field } from './ui';

interface BatchRenamePaneProps {
  profile: ConnectionProfile;
  db: number;
  /** Snapshot of the selected keys taken when this pane opened. */
  keys: string[];
  onClose: () => void;
}

const MODES: RenameMode[] = ['replace', 'prefix', 'suffix'];

/** Targets a record names before counting the rest, the way a settled import
 *  report does. */
const TAKEN_SHOWN = 3;

/** Pairs the preview draws. Enough to show the shape of the rule; the whole
 *  selection is counted once, when the run is asked for. */
const SAMPLES = 6;

/** Where the pane stands: writing the rule, counting it, or asking to run it. */
type Stage = 'rule' | 'counting' | 'confirm';

/** Inline batch rename, living in the same menu as the other bulk actions.
 *  The transformation is a pure rule shared with the server call, so the
 *  preview and the run always agree. Only a few names are paired while typing;
 *  the change count is taken once, before the confirmation step. */
export function BatchRenamePane({ profile, db, keys, onClose }: BatchRenamePaneProps) {
  const { t } = useTranslation();
  const pushToast = useToastStore((state) => state.push);
  // A rename aimed at one key or one folder starts from its name: the row hands
  // it over when the panel was opened from its menu, and a lone ticked key is
  // its own name. Both fields open on it, so the new name is typed over the
  // right-hand one instead of the old one being retyped on the left.
  const seed = useBatchStore((state) => state.renameSeed);
  const start = seed ?? (keys.length === 1 ? keys[0] : '');
  const [mode, setMode] = useState<RenameMode>('replace');
  const [find, setFind] = useState(start);
  const [replace, setReplace] = useState(start);
  const [text, setText] = useState('');
  const [stage, setStage] = useState<Stage>('rule');
  const [counted, setCounted] = useState(0);
  const firing = useRef(false);
  const revision = useRef(0);

  const rule = useMemo<RenameRule>(() => ({ mode, find, replace, text }), [
    mode,
    find,
    replace,
    text,
  ]);
  const samples = useMemo(() => buildRenamePairs(keys.slice(0, SAMPLES), rule), [keys, rule]);
  const duplicates = useMemo(() => duplicateTargets(samples), [samples]);
  const blank = rule.mode === 'replace' ? rule.find === '' : rule.text === '';
  // Replacing a name with itself changes nothing — which is exactly where the
  // prefilled fields start — so the run waits for the right-hand name to be
  // edited rather than counting a rule it already knows the answer to.
  const identity = rule.mode === 'replace' && rule.find === rule.replace;

  function closeAndClear() {
    revision.current += 1;
    onClose();
    useBatchStore.getState().clear(profile.id, db);
  }

  function backToRule() {
    revision.current += 1;
    setStage('rule');
    setCounted(0);
  }

  function edited() {
    if (stage !== 'rule') {
      backToRule();
    }
  }

  async function count() {
    if (blank || identity) {
      return;
    }
    const mine = revision.current;
    setStage('counting');
    const found = await countRenameChanges(keys, rule);
    if (mine !== revision.current) {
      return;
    }
    if (found === 0) {
      backToRule();
      return;
    }
    setCounted(found);
    setStage('confirm');
  }

  async function apply() {
    if (firing.current) {
      return;
    }
    firing.current = true;
    const targets = keys;
    const ruleToApply = rule;
    const total = counted;
    const startedAt = Date.now();
    const job = useTaskStore.getState().begin({
      connectionId: profile.id,
      db,
      kind: 'rename',
      label: t('task.renameLabel', { n: total.toLocaleString() }),
      total,
    });
    const task = useTaskStore.getState().run(job);
    closeAndClear();
    firing.current = false;
    const opened = await openRun(
      {
        kind: 'rename',
        title: recordTitle(total),
        detail: null,
        conn: profile.id,
        db,
        total,
        startedAt,
      },
      job,
    );
    try {
      const result = await useBatchStore
        .getState()
        .renameSelected(profile.id, db, targets, ruleToApply, {
          onProgress: (done, renamed) => {
            void task.step(done, renamed);
            stepRun(opened, done, renamed, total);
          },
          stopped: () => task.stopped(),
        });
      useTaskStore.getState().settle(job, {
        done: result.done,
        affected: result.renamed,
        conflicts: result.conflicts,
      });
      await noteRun(job, opened, startedAt, total, result, null);
    } catch (caught) {
      const message = toIpcError(caught).message;
      useTaskStore.getState().settle(job, { affected: 0, error: message });
      pushToast('error', message);
      await noteRun(job, opened, startedAt, total, null, message);
    }
  }

  async function noteRun(
    taskId: string,
    opened: string | null,
    startedAt: number,
    total: number,
    result: RenameOutcome | null,
    error: string | null,
  ) {
    const done = result?.done ?? 0;
    const conflicts = result?.conflicts ?? [];
    try {
      await fileRun(
        {
          kind: 'rename',
          title: recordTitle(total),
          detail: conflicts.length === 0 ? null : taken(conflicts),
          conn: profile.id,
          db,
          total,
          done,
          affected: result?.renamed ?? 0,
          status: error ? 'failed' : done >= total ? 'succeeded' : 'cancelled',
          startedAt,
          finishedAt: Date.now(),
          error,
        },
        taskId,
        opened,
      );
    } catch {
      // The rename already has its answer; a filing failure is not a second one.
    }
  }

  function recordTitle(total: number): string {
    return t('task.renameRecord', {
      n: total.toLocaleString(),
      conn: profile.name,
      db,
    });
  }

  function taken(conflicts: string[]): string {
    const shown = conflicts.slice(0, TAKEN_SHOWN).join(', ');
    const rest = conflicts.length - TAKEN_SHOWN;
    return t('task.renameTaken', {
      n: conflicts.length.toLocaleString(),
      names: rest > 0 ? `${shown} +${rest}` : shown,
    });
  }

  return (
    <form
      className="batch-pane batch-pane--rename"
      onSubmit={(event) => {
        event.preventDefault();
        if (stage === 'confirm') {
          void apply();
        } else {
          void count();
        }
      }}
    >
      <div className="batch-pane__lead">
        <span className="batch-pane__note">{t('batch.renameHint')}</span>
      </div>
      <div className="batch-pane__fields">
        <Field label={t('batch.renameMode')}>
          <div className="batch-segment" role="group" aria-label={t('batch.renameMode')}>
            {MODES.map((entry) => (
              <button
                key={entry}
                type="button"
                className={`batch-segment__opt${
                  mode === entry ? ' batch-segment__opt--on' : ''
                }`}
                aria-pressed={mode === entry}
                onClick={() => {
                  setMode(entry);
                  edited();
                }}
              >
                {t(`batch.mode${entry.charAt(0).toUpperCase()}${entry.slice(1)}`)}
              </button>
            ))}
          </div>
        </Field>

        {mode === 'replace' ? (
          <Field label={t('batch.find')}>
            <div className="rename-fields">
              <Input
                className="input mono"
                value={find}
                placeholder={t('batch.find')}
                spellCheck={false}
                onChange={(event) => {
                  setFind(event.target.value);
                  edited();
                }}
              />
              <span className="rename-fields__arrow" aria-hidden="true">
                →
              </span>
              <Input
                className="input mono"
                value={replace}
                placeholder={t('batch.replaceWith')}
                spellCheck={false}
                onChange={(event) => {
                  setReplace(event.target.value);
                  edited();
                }}
              />
            </div>
          </Field>
        ) : (
          <Field label={t(mode === 'prefix' ? 'batch.prefixText' : 'batch.suffixText')}>
            <Input
              className="input mono"
              value={text}
              placeholder={t(mode === 'prefix' ? 'batch.prefixText' : 'batch.suffixText')}
              spellCheck={false}
              onChange={(event) => {
                setText(event.target.value);
                edited();
              }}
            />
          </Field>
        )}

        <Field label={t('batch.renamePreview')}>
          <ul className="rename-preview mono">
            {samples.map((pair) => (
              <li
                key={pair.from}
                className={duplicates.has(pair.to) ? 'rename-preview__dup' : undefined}
              >
                <span className="rename-preview__from">{pair.from}</span>
                <span className="rename-preview__arrow" aria-hidden="true">
                  →
                </span>
                <span className="rename-preview__to">{pair.to}</span>
              </li>
            ))}
            {samples.length === 0 ? (
              <li className="rename-preview__empty">{t('batch.renameNoChange')}</li>
            ) : null}
          </ul>
        </Field>

        {stage === 'confirm' ? (
          <p className="rename-confirm" role="status">
            {t('batch.renameConfirm', { n: counted.toLocaleString() })}
          </p>
        ) : null}
      </div>
      <div className="batch-pane__actions">
        <Button
          type="button"
          variant="ghost"
          onClick={stage === 'confirm' ? backToRule : closeAndClear}
        >
          {t('common.cancel')}
        </Button>
        <Button
          type="submit"
          disabled={stage === 'counting' || blank || identity}
        >
          {stage === 'confirm'
            ? t('batch.renameExecute')
            : stage === 'counting'
              ? t('batch.renameCounting')
              : t('batch.renameSubmit')}
        </Button>
      </div>
    </form>
  );
}
