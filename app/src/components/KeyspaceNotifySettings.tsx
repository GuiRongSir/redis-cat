import { Checkbox, Dropdown } from 'antd';
import { Bolt, Copy, Settings } from 'lucide-react';
import { Fragment, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { copyToClipboard } from '../lib/clipboard';
import { toIpcError } from '../lib/ipc';
import {
  enableCommand,
  notifyConfigFor,
  NOTIFY_CLASSES,
  NOTIFY_EVENT_NAMES,
  NOTIFY_SOURCES,
  toggleChoice,
  type NotifySource,
} from '../lib/keyspaceNotify';
import {
  DEFAULT_SOURCES,
  EVENT_LIMIT,
  EVENT_LIMIT_MAX,
  useKeyspaceNotifyStore,
} from '../store/keyspaceNotify';
import { useToastStore } from '../store/toast';
import { dbLabel, eventLabel, scopeLabel } from './notifyLabels';
import { LimitField } from './LimitField';
import { NOTIFY_GROUP_ICONS, NotifyPanel, type NotifyPanelTab } from './NotifyPanel';
import { Button, IconButton } from './ui';
import { PageJump } from './PageJump';

/** The five decisions, in the order the panel reads them. */
const TABS = ['source', 'dbs', 'events', 'server', 'buffer'] as const;
type SetTab = (typeof TABS)[number];

/**
 * How many databases one page holds.
 *
 * A server may number far more than the sixteen Redis ships with, and the list
 * is always the connection's own count — so what is paged is the drawing, not
 * the set: the panel's two columns show twenty-four rows at a time, and a
 * server with fewer pages nowhere at all.
 */
const DB_PANEL_PAGE = 24;

interface KeyspaceNotifySettingsProps {
  id: string;
  /** Any database answers `CONFIG`, so writes stand on the profile's own. */
  db: number;
  readOnly: boolean;
  /** Every database the connection can hear. */
  databases: number[];
  /** Which of them the profile opens on. */
  defaultDb: number;
}

/**
 * Everything the subscription is made of, behind the rail's last button.
 *
 * The rail carries the switch, following, the filter, the search and the
 * record's own actions; this panel is where the scope is decided in full,
 * beside the two decisions that share no row with it: the server setting that
 * has to allow what is asked for, and how much of the transcript is kept.
 *
 * The five are read one at a time, off a rail of their own on the left and in a
 * pane on the right — the shape the connection form uses, since both are a set
 * of settings nobody reads all at once. A choice here is a checkbox rather than
 * a menu tick: the whole catalog is laid out to be taken in, not picked from in
 * passing.
 */
export function KeyspaceNotifySettings({
  id,
  db,
  readOnly,
  databases,
  defaultDb,
}: KeyspaceNotifySettingsProps) {
  const { t } = useTranslation();
  const pushToast = useToastStore((state) => state.push);

  const dbs = useKeyspaceNotifyStore((state) => state.dbs[id] ?? null);
  const sources = useKeyspaceNotifyStore((state) => state.sources[id] ?? DEFAULT_SOURCES);
  const picked = useKeyspaceNotifyStore((state) => state.picked[id] ?? null);
  const limit = useKeyspaceNotifyStore((state) => state.limits[id] ?? EVENT_LIMIT);
  const config = useKeyspaceNotifyStore((state) => state.configs[id]);
  const enable = useKeyspaceNotifyStore((state) => state.enable);

  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<SetTab>('source');
  const [writing, setWriting] = useState(false);

  const flags = config?.flags ?? null;
  const nextFlags = notifyConfigFor(flags, sources, picked);
  const unwritable = readOnly || flags === null || Boolean(config?.error);
  /** Anything but the default scope is worth a mark on the closed panel. */
  const narrowed = dbs !== null || picked !== null || sources.length < NOTIFY_SOURCES.length;

  /** What each group stands at, read under its name on the rail. */
  const tabs: NotifyPanelTab<SetTab>[] = [
    {
      key: 'source',
      label: t('notify.group.source'),
      meta: scopeLabel(t, sources),
      icon: NOTIFY_GROUP_ICONS.source,
    },
    {
      key: 'dbs',
      label: t('notify.group.dbs'),
      meta: dbLabel(t, dbs),
      icon: NOTIFY_GROUP_ICONS.dbs,
    },
    {
      key: 'events',
      label: t('notify.group.events'),
      meta: eventLabel(t, picked),
      icon: NOTIFY_GROUP_ICONS.events,
    },
    {
      key: 'server',
      label: t('notify.group.server'),
      meta: flags ?? t('notify.config.none'),
      icon: NOTIFY_GROUP_ICONS.server,
    },
    {
      key: 'buffer',
      label: t('notify.group.buffer'),
      meta: limit.toLocaleString(),
      icon: NOTIFY_GROUP_ICONS.buffer,
    },
  ];

  async function onWrite() {
    setWriting(true);
    try {
      await enable(id, db);
      pushToast('success', t('notify.written', { flags: nextFlags }));
    } catch (cause) {
      pushToast('error', toIpcError(cause).message);
    } finally {
      setWriting(false);
    }
  }

  return (
    <Dropdown
      open={open}
      trigger={['click']}
      placement="bottomRight"
      onOpenChange={setOpen}
      popupRender={() => (
        <NotifyPanel
          title={t('notify.settings')}
          tabs={tabs}
          active={tab}
          onTab={setTab}
          onClose={() => setOpen(false)}
        >
          {tab === 'source' ? <SourceRows id={id} /> : null}
          {tab === 'dbs' ? (
            <DatabaseRows id={id} databases={databases} defaultDb={defaultDb} />
          ) : null}
          {tab === 'events' ? <EventRows id={id} /> : null}

          {tab === 'server' ? (
            <>
              <p className="ksn-set__line">
                <span className="ksn-set__key mono">notify-keyspace-events</span>
                <span className="ksn-set__val mono">
                  {flags || t('notify.config.none')}
                  <span className="ksn-set__arrow" aria-hidden="true">
                    →
                  </span>
                  {nextFlags}
                </span>
              </p>
              {config?.error ? (
                <p className="ksn-set__error" role="status">
                  {t('notify.config.error', { message: config.error })}
                </p>
              ) : null}
              <div className="ksn-set__actions">
                <Button
                  variant="secondary"
                  small
                  loading={writing}
                  disabled={unwritable}
                  icon={<Bolt size={12} aria-hidden="true" />}
                  onClick={() => void onWrite()}
                >
                  {t('notify.applyConfig')}
                </Button>
                <IconButton
                  label={t('notify.copyCommand')}
                  onClick={() => void copyToClipboard(enableCommand(nextFlags))}
                >
                  <Copy size={12} aria-hidden="true" />
                </IconButton>
              </div>

              <Section title={t('notify.server.whatTitle')}>
                <p className="ksn-set__para">{t('notify.server.what')}</p>
              </Section>

              <Section title={t('notify.server.flagsTitle')}>
                <ul className="ksn-set__flaglist">
                  {(['K', 'E', 'A'] as const).map((letter) => (
                    <li key={letter} className="ksn-set__flag">
                      <span className="ksn-set__flag-key mono">{letter}</span>
                      <span className="ksn-set__flag-body">
                        <span className="ksn-set__flag-name">
                          {t(`notify.server.flag.${letter}.name`)}
                        </span>
                        <span className="ksn-set__flag-text">
                          {t(`notify.server.flag.${letter}.text`)}
                        </span>
                      </span>
                    </li>
                  ))}
                </ul>
                <p className="ksn-set__para">{t('notify.server.flagNote')}</p>
              </Section>

              {/* One command, spelled out on both channels: the fastest way to
                  see what `K` and `E` differ by is to read the two messages a
                  single write puts on the wire. */}
              <Section title={t('notify.server.exampleTitle')}>
                <div className="ksn-set__example">
                  <span className="ksn-set__example-op mono">SET user:1 alice</span>
                  <p className="ksn-set__example-row">
                    <span className="ksn-set__example-key mono">K</span>
                    <code className="ksn-set__inline">__keyspace@0__:user:1</code>
                    <span className="ksn-set__example-msg mono">set</span>
                  </p>
                  <p className="ksn-set__example-row">
                    <span className="ksn-set__example-key mono">E</span>
                    <code className="ksn-set__inline">__keyevent@0__:set</code>
                    <span className="ksn-set__example-msg mono">user:1</span>
                  </p>
                  <p className="ksn-set__example-note">{t('notify.server.exampleNote')}</p>
                </div>
              </Section>

              <Section title={t('notify.server.akeTitle')}>
                <p className="ksn-set__para">{t('notify.server.ake')}</p>
                <p className="ksn-set__para">{t('notify.server.akeLimit')}</p>
              </Section>

              <Section title={t('notify.server.setupTitle')}>
                <div className="ksn-set__way">
                  <span className="ksn-set__way-title">{t('notify.server.fileTitle')}</span>
                  <p className="ksn-set__para">{t('notify.server.fileText')}</p>
                  <code className="ksn-set__code">notify-keyspace-events AKE</code>
                </div>
                <div className="ksn-set__way">
                  <span className="ksn-set__way-title">{t('notify.server.runtimeTitle')}</span>
                  <p className="ksn-set__para">{t('notify.server.runtimeText')}</p>
                  <code className="ksn-set__code">CONFIG SET notify-keyspace-events AKE</code>
                </div>
                <div className="ksn-set__way">
                  <span className="ksn-set__way-title">{t('notify.server.verifyTitle')}</span>
                  <p className="ksn-set__para">{t('notify.server.verifyText')}</p>
                  <code className="ksn-set__code">CONFIG GET notify-keyspace-events</code>
                </div>
              </Section>
            </>
          ) : null}

          {tab === 'buffer' ? <BufferField id={id} limit={limit} /> : null}
        </NotifyPanel>
      )}
    >
      {/* antd puts its ref on the trigger, so the button rides inside a host
          element: the button keeps the look, the span carries the position. */}
      <span className="ksn-set__anchor">
        <IconButton
          label={t('notify.settings')}
          className={narrowed ? 'ksn-set__toggle is-narrowed' : 'ksn-set__toggle'}
          aria-expanded={open}
        >
          <Settings size={14} aria-hidden="true" />
        </IconButton>
      </span>
    </Dropdown>
  );
}

interface BufferFieldProps {
  id: string;
  /** What the store holds now, which is what an abandoned entry falls back to. */
  limit: number;
}

/**
 * The transcript's size, in the same field the command monitor and the message
 * feed use: one figure, one bound, one place it settles.
 */
function BufferField({ id, limit }: BufferFieldProps) {
  const { t } = useTranslation();
  const setLimit = useKeyspaceNotifyStore((state) => state.setLimit);

  return (
    <>
      <LimitField
        label={t('notify.bufferKeep')}
        unit={t('notify.bufferUnit')}
        limit={limit}
        max={EVENT_LIMIT_MAX}
        onChange={(next) => setLimit(id, next)}
      />
      <p className="ksn-set__hint">
        {t('notify.bufferHint', { max: EVENT_LIMIT_MAX.toLocaleString() })}
      </p>
    </>
  );
}

interface ChoiceProps {
  checked: boolean;
  onToggle: () => void;
  /** A figure at the row's end: how many databases, which one is the default. */
  meta?: ReactNode;
  /** Names that are values rather than words: events and databases. */
  mono?: boolean;
  /** A word after the name, saying what the name stands for. */
  hint?: string;
  children: ReactNode;
}

/** One tickable row: the box owns the click, the line is the hit area. */
function Choice({ checked, onToggle, meta, mono = false, hint, children }: ChoiceProps) {
  return (
    <Checkbox className="ksn-set__choice" checked={checked} onChange={() => onToggle()}>
      <span className={mono ? 'ksn-set__choice-name mono' : 'ksn-set__choice-name'}>
        {children}
      </span>
      {hint ? <span className="ksn-set__choice-hint">{hint}</span> : null}
      {meta ? <span className="ksn-set__choice-meta">{meta}</span> : null}
    </Checkbox>
  );
}

/** The heading over a run of related choices in the panel. */
function CheckSection({ label }: { label: string }) {
  return <span className="ksn-set__class mono">{label}</span>;
}

/**
 * One explained block of the server tab.
 *
 * The setting is a string of letters, and the only way it reads as a setting
 * rather than as a password is in parts: what it does, what each letter means,
 * what one write looks like on the wire, and how it is written down. A heading
 * per part keeps them apart without turning the pane into a manual.
 */
function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="ksn-set__section">
      <h3 className="ksn-set__section-title">{title}</h3>
      {children}
    </section>
  );
}

/**
 * The settings panel's own ticks: the scope, written to the store and from
 * there to the wire.
 *
 * The rail's filter draws the same three lists for a different reason — it
 * narrows rows that already arrived — so the drawing is shared while the
 * writing is not, and the two entry points can never be mistaken for each
 * other: only this one re-subscribes.
 */
export function SourceRows({ id }: { id: string }) {
  const pushToast = useToastStore((state) => state.push);
  const sources = useKeyspaceNotifyStore((state) => state.sources[id] ?? DEFAULT_SOURCES);
  const toggleSource = useKeyspaceNotifyStore((state) => state.toggleSource);

  return (
    <SourceChoices
      sources={sources}
      onToggle={(source) => {
        void toggleSource(id, source).catch((cause) => {
          pushToast('error', toIpcError(cause).message);
        });
      }}
    />
  );
}

interface DatabaseRowsProps {
  id: string;
  databases: number[];
  defaultDb: number;
}

export function DatabaseRows({ id, databases, defaultDb }: DatabaseRowsProps) {
  const pushToast = useToastStore((state) => state.push);
  const dbs = useKeyspaceNotifyStore((state) => state.dbs[id] ?? null);
  const setDbs = useKeyspaceNotifyStore((state) => state.setDbs);

  function write(next: number[] | null) {
    void setDbs(id, next).catch((cause) => {
      pushToast('error', toIpcError(cause).message);
    });
  }

  return (
    <DatabaseChoices
      databases={databases}
      defaultDb={defaultDb}
      dbs={dbs}
      onAll={() => write(dbs === null ? [] : null)}
      onToggle={(entry) => write(toggleChoice(databases, dbs, entry))}
    />
  );
}

interface PagerProps {
  /** Zero-based, as the list is sliced. */
  page: number;
  pages: number;
  onPage: (page: number) => void;
}

/**
 * The foot of a long list: which page it is on, and the two steps either side.
 *
 * A server numbering hundreds of databases is read a page at a time instead of
 * running past the edge of the popup.
 */
function Pager({ page, pages, onPage }: PagerProps) {
  const { t } = useTranslation();
  return (
    <div className="ksn-pager">
      <button
        type="button"
        className="ksn-pager__btn"
        disabled={page === 0}
        onClick={() => onPage(page - 1)}
      >
        {t('notify.prevPage')}
      </button>
      <PageJump
        page={page + 1}
        pageCount={pages}
        onPage={(target) => onPage(target - 1)}
      />
      <button
        type="button"
        className="ksn-pager__btn"
        disabled={page === pages - 1}
        onClick={() => onPage(page + 1)}
      >
        {t('notify.nextPage')}
      </button>
    </div>
  );
}

export function EventRows({ id }: { id: string }) {
  const pushToast = useToastStore((state) => state.push);
  const picked = useKeyspaceNotifyStore((state) => state.picked[id] ?? null);
  const setPicked = useKeyspaceNotifyStore((state) => state.setPicked);

  function write(next: string[] | null) {
    void setPicked(id, next).catch((cause) => {
      pushToast('error', toIpcError(cause).message);
    });
  }

  return (
    <EventChoices
      picked={picked}
      onAll={() => write(picked === null ? [] : null)}
      onToggle={(name) => write(toggleChoice(NOTIFY_EVENT_NAMES, picked, name))}
    />
  );
}

/**
 * The three lists themselves, shared by the gear and the filter.
 *
 * What is drawn is a catalog rather than a menu: both sides, every database a
 * row, every event under the class letter that publishes it. Reading it in
 * full is the point, so a tick is a checkbox and not a tick in a dropdown.
 */
export function SourceChoices({
  sources,
  onToggle,
}: {
  sources: NotifySource[];
  onToggle: (source: NotifySource) => void;
}) {
  const { t } = useTranslation();
  return (
    <>
      {NOTIFY_SOURCES.map((source) => (
        <Choice
          key={source}
          checked={sources.includes(source)}
          onToggle={() => onToggle(source)}
        >
          {t(`notify.source.${source}`)}
        </Choice>
      ))}
    </>
  );
}

interface DatabaseChoicesProps {
  /** Every database the connection can hear. */
  databases: number[];
  /** Which of them the list opens on. */
  defaultDb: number;
  /** Null means every database is kept. */
  dbs: number[] | null;
  onToggle: (db: number) => void;
  /** The select-all row: a narrowed set becomes everything, and back again. */
  onAll: () => void;
}

export function DatabaseChoices({
  databases,
  defaultDb,
  dbs,
  onToggle,
  onAll,
}: DatabaseChoicesProps) {
  const { t } = useTranslation();

  const pageCount = Math.max(1, Math.ceil(databases.length / DB_PANEL_PAGE));
  // The first page opens where the connection's own database sits, so a profile
  // on db 40 does not have to page there to find itself.
  const [page, setPage] = useState(() => Math.floor(defaultDb / DB_PANEL_PAGE));
  const current = Math.min(page, pageCount - 1);
  const shown = databases.slice(current * DB_PANEL_PAGE, current * DB_PANEL_PAGE + DB_PANEL_PAGE);

  return (
    <>
      <div className="ksn-set__checks">
        <div className="ksn-set__checks-full">
          <Choice checked={dbs === null} meta={String(databases.length)} onToggle={onAll}>
            {t('notify.selectAll')}
          </Choice>
        </div>
        {shown.map((entry) => (
          <Choice
            key={entry}
            checked={dbs === null || dbs.includes(entry)}
            meta={entry === defaultDb ? t('notify.defaultDb') : undefined}
            mono
            onToggle={() => onToggle(entry)}
          >
            {t('notify.dbName', { db: entry })}
          </Choice>
        ))}
      </div>
      {pageCount > 1 ? <Pager page={current} pages={pageCount} onPage={setPage} /> : null}
    </>
  );
}

interface EventChoicesProps {
  /** Null means every event is kept. */
  picked: string[] | null;
  onToggle: (name: string) => void;
  onAll: () => void;
}

/**
 * Every event, grouped by the class letter that publishes it.
 *
 * The class letter is the same one the setting carries, so the list and
 * `notify-keyspace-events` read as one thing. Each event carries a line of its
 * own, because a name is a token rather than a word: `zrembylex` says which
 * command, not which change it reports.
 */
export function EventChoices({ picked, onToggle, onAll }: EventChoicesProps) {
  const { t } = useTranslation();
  return (
    <div className="ksn-set__checks ksn-set__checks--events">
      <div className="ksn-set__checks-full">
        <Choice checked={picked === null} meta={String(NOTIFY_EVENT_NAMES.length)} onToggle={onAll}>
          {t('notify.selectAll')}
        </Choice>
      </div>
      {NOTIFY_CLASSES.map((entry) => (
        <Fragment key={entry.id}>
          <CheckSection label={`${t(`notify.class.${entry.id}`)} ${entry.flag}`} />
          {entry.events.map((name) => (
            <Choice
              key={name}
              checked={picked === null || picked.includes(name)}
              hint={t(`notify.eventHint.${name}`)}
              mono
              onToggle={() => onToggle(name)}
            >
              {name}
            </Choice>
          ))}
        </Fragment>
      ))}
    </div>
  );
}
