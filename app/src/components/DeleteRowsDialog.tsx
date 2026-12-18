import { useEffect, useRef, useState } from 'react';
import { Checkbox } from 'antd';
import { Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { toIpcError } from '../lib/ipc';
import type { KeyType } from '../lib/types';
import { useSavedKeysStore } from '../store/savedKeys';
import { fileRun, openRun, stepRun } from '../store/jobs';
import { NO_TASK, unmeteredRun, useTaskStore, type TaskRun } from '../store/tasks';
import { useToastStore } from '../store/toast';
import { Button, Modal } from './ui';

/** One pending row deletion, prepared by the tree that owns the row. */
export interface DeleteRequest {
  title: string;
  description: string;
  /** A single key's name, drawn on a line of its own under the title. */
  keyName?: string;
  keyType?: KeyType | null;
  /** Where the keys live, so the progress strip can report under it. */
  connectionId: string;
  db: number;
  /** How many keys the confirmation counted; one needs no strip. */
  total: number;
  /**
   * How the task centre should name this run, when it is one worth listing:
   * the node a folder sweep took, and the pattern it swept. Left out for a
   * single key, which the list would only fill with one-line records.
   */
  note?: { title: string; detail: string };
  /**
   * Performs the delete. `task` reports progress and carries the stop; `quiet`
   * says the operator asked for the result alone, so nothing should be painted
   * and the run may widen its slices.
   */
  run: (task: TaskRun, quiet: boolean) => Promise<string[]>;
}

interface DeleteRowsDialogProps {
  /** Pending deletion; the dialog stays closed while it is null. */
  request: DeleteRequest | null;
  onClose: () => void;
  onDeleted: (removedKeys: string[]) => void;
}

/**
 * Irreversible delete confirmation shared by the browse tree's row tools: one
 * key, or every key below a folder prefix.
 *
 * Accepting closes the window before the first key goes out. The keys then
 * disappear under the same strip an import reports in, so a delete of a
 * million keys leaves the browser readable and stoppable instead of holding it
 * behind a dialog that only spins. A sweep worth listing is also written into
 * the task centre as it begins, where it can be stopped too.
 */
export function DeleteRowsDialog({ request, onClose, onDeleted }: DeleteRowsDialogProps) {
  const { t } = useTranslation();
  const pushToast = useToastStore((state) => state.push);
  const firing = useRef(false);
  // Whether the run paints as it goes or only reports its tally — the same
  // choice the batch panel offers, on the same reasoning: a quiet run drops
  // every step event and widens its slices, so it costs fewer round trips. It
  // is not a faster delete, only a less chatty one.
  const [quiet, setQuiet] = useState(false);
  // Whether the pins and visit records of the deleted keys go too: a key that
  // is gone from Redis would otherwise stay as a dead link on both shelves.
  const [alsoSaved, setAlsoSaved] = useState(true);

  // Every confirmation opens on the watchable mode with cleanup checked: a
  // deleted key should not leave a dead pin or visit row behind by default.
  useEffect(() => {
    if (request) {
      setQuiet(false);
      setAlsoSaved(true);
    }
  }, [request]);

  async function confirm() {
    if (!request || firing.current) {
      return;
    }
    firing.current = true;
    const job = request;
    const startedAt = Date.now();
    onClose();
    // One key is over before a strip could appear; anything larger reports.
    // Both modes keep the strip: a quiet run has no numbers to paint, but it
    // still has to say it is under way and still has to be stoppable.
    const taskId =
      job.total > 1
        ? useTaskStore.getState().begin({
            connectionId: job.connectionId,
            db: job.db,
            kind: 'delete',
            label: t('task.deleteLabel', { n: job.total.toLocaleString() }),
            total: job.total,
            quiet,
          })
        : null;
    const task = taskId ? useTaskStore.getState().run(taskId) : NO_TASK;
    // A sweep worth listing is listed from its first key, so the task centre
    // holds it while it works and a stop there reaches the loop doing the work.
    // A quiet run has no tally to give, so it is listed once, at its end.
    const opened =
      job.note && !quiet
        ? await openRun(
            {
              kind: 'delete',
              title: job.note.title,
              detail: job.note.detail,
              conn: job.connectionId,
              db: job.db,
              total: job.total,
              startedAt,
            },
            taskId,
          )
        : null;
    // A quiet run writes through a reporter that paints nothing: the strip
    // stays at its one line until the result lands.
    const reporter: TaskRun = quiet
      ? unmeteredRun(task)
      : {
          stopped: () => task.stopped(),
          step: async (done, affected) => {
            await task.step(done, affected);
            stepRun(opened, done, affected, job.total);
          },
        };
    try {
      const removed = await job.run(reporter, quiet);
      if (taskId) {
        // The returned list is what the run actually took, so a stop is
        // reported as a stop even when the last chunk's paint was throttled.
        useTaskStore.getState().settle(taskId, {
          done: removed.length,
          affected: removed.length,
        });
      }
      onDeleted(removed);
      if (alsoSaved) {
        await useSavedKeysStore
          .getState()
          .removeForKeys(job.connectionId, job.db, removed);
      }
      // The account goes in after the tree has let the keys go: the answer the
      // operator waits for is the rows vanishing, not a new one elsewhere.
      await noteRun(job, taskId, opened, startedAt, removed.length, null);
    } catch (caught) {
      const message = toIpcError(caught).message;
      if (taskId) {
        useTaskStore.getState().settle(taskId, { affected: 0, error: message });
      }
      pushToast('error', message);
      await noteRun(job, taskId, opened, startedAt, 0, message);
    } finally {
      firing.current = false;
    }
  }

  /**
   * Give the run to the task centre, and let the corner strip go once the list
   * holds it: one piece of work should not be two rows on screen.
   */
  async function noteRun(
    job: DeleteRequest,
    taskId: string | null,
    opened: string | null,
    startedAt: number,
    done: number,
    error: string | null,
  ) {
    if (!job.note) {
      return;
    }
    try {
      await fileRun(
        {
          kind: 'delete',
          title: job.note.title,
          detail: job.note.detail,
          conn: job.connectionId,
          db: job.db,
          total: job.total,
          done,
          affected: done,
          status: error ? 'failed' : done >= job.total ? 'succeeded' : 'cancelled',
          startedAt,
          finishedAt: Date.now(),
          error,
        },
        taskId,
        opened,
      );
    } catch {
      // The delete already has its answer; an account that could not be filed
      // is not worth a second error on top of it.
    }
  }

  return (
    <Modal
      open={request !== null}
      onClose={onClose}
      labelledBy="delete-rows-title"
      className="delete-rows"
    >
      <form
        className="modal__panel modal__panel--compact"
        onSubmit={(event) => {
          event.preventDefault();
          void confirm();
        }}
      >
        <header className="modal__head">
          <div className="modal__head-row">
            <span className="modal__icon modal__icon--danger">
              <Trash2 size={16} aria-hidden="true" />
            </span>
            <div className="insert-value__heading">
              <h2 id="delete-rows-title" className="modal__title">
                {request?.title}
              </h2>
            </div>
          </div>
          {/* One key is named on a line of its own, type and all, the way every
              other single-key dialog names it; a folder keeps the sentence. */}
          {request?.keyName ? (
            <p className="modal__subtitle modal__keyline">
              {request.keyType ? (
                <span className={`value-type value-type--${request.keyType}`}>
                  {request.keyType}
                </span>
              ) : null}
              <span className="modal__keyname mono" title={request.keyName}>
                {request.keyName}
              </span>
            </p>
          ) : null}
          {request?.description ? (
            <p className="modal__subtitle">{request.description}</p>
          ) : null}
        </header>

        <div className="modal__body delete-rows__options">
          <Checkbox
            checked={alsoSaved}
            onChange={(event) => setAlsoSaved(event.target.checked)}
          >
            {t('value.deleteAlsoSaved')}
          </Checkbox>
          {/* Two ways to run the same delete. A single key has nothing to
              watch, so the choice only appears once a run can be followed. */}
          {request && request.total > 1 ? (
            <div className="batch-segment" role="group" aria-label={t('batch.deleteMode')}>
              <button
                type="button"
                className={`batch-segment__opt${quiet ? '' : ' batch-segment__opt--on'}`}
                aria-pressed={!quiet}
                onClick={() => setQuiet(false)}
              >
                {t('batch.modeWatch')}
              </button>
              <button
                type="button"
                className={`batch-segment__opt${quiet ? ' batch-segment__opt--on' : ''}`}
                aria-pressed={quiet}
                onClick={() => setQuiet(true)}
              >
                {t('batch.modeQuiet')}
              </button>
            </div>
          ) : null}
        </div>

        <footer className="modal__foot">
          <div className="modal__foot-spacer" />
          <Button type="button" variant="ghost" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button type="submit" variant="danger">
            {t('common.delete')}
          </Button>
        </footer>
      </form>
    </Modal>
  );
}
