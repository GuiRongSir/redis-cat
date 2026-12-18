import { Input, Select as AntdSelect } from 'antd';
import {
  AlertTriangle,
  Copy,
  Download,
  FileJson,
  FileSpreadsheet,
  Inbox,
  KeyRound,
  Loader2,
  Pencil,
  Plus,
  RotateCw,
  Search,
  ShieldCheck,
  Trash2,
  Wand2,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { useTranslation } from 'react-i18next';

import {
  aclCommandRuleDelta,
  aclDeleteImpact,
  aclDraft,
  aclGrantsAllCommands,
  aclGrantsNoCommands,
  aclJson,
  aclPasswordState,
  aclRulePreview,
  aclSheetRows,
  canDelete,
  categoryRules,
  emptyAclForm,
  filterAclUsers,
  formOf,
  validateAclForm,
} from '../lib/acl';
import type { AclDeleteImpact, AclFormErrors, AclFormState, AclSheetLabels } from '../lib/acl';
import { copyToClipboard } from '../lib/clipboard';
import { baseName, exportFileName } from '../lib/export';
import { api, toIpcError } from '../lib/ipc';
import type { AclUser, ConnectionProfile, IpcError } from '../lib/types';
import { useToastStore } from '../store/toast';
import { useViewRefresh } from '../store/workspace';
import { Badge, Button, Field, IconButton, Modal, ToggleRow } from './ui';
import { DeleteAccountDialog } from './DeleteAccountDialog';
import { CollectionTable, type TableColumn } from './CollectionTable';
import { FilterMenu, MenuItem } from './FilterMenu';

interface AclPanelProps {
  profile: ConnectionProfile;
}

/** Row identity: an account name is unique, and renaming is not offered. */
const rowId = (row: AclUser) => row.name;

/**
 * ACL accounts via `ACL LIST`, laid out the way the slow log and the client list
 * lay their rows out: a line of tools over a grid whose columns can be dragged and
 * sorted, where a row opens to give up the rules its cells folded away, and an
 * editor that writes an account whole.
 *
 * The server never hands a password back, only its hash, so the editor's
 * password field starts empty and an empty field means "keep the ones it has".
 * Keys, channels and command rules are replaced: what the dialog shows is what
 * the account has afterwards.
 *
 * Because the rules are replaced rather than added to, a command rule taken out of
 * the field is a command the account loses — and it loses it while clients stay
 * connected. That is why a changed rule set is shown in red and has to be confirmed
 * before the account is written.
 *
 * Removing an account is the other half of that: it closes the connections running
 * under it, so the delete asks first and names who is about to be cut off.
 */
export function AclPanel({ profile }: AclPanelProps) {
  const { t } = useTranslation();
  const pushToast = useToastStore((state) => state.push);
  const readOnly = profile.readOnly;
  const [users, setUsers] = useState<AclUser[] | null>(null);
  const [me, setMe] = useState<string | null>(null);
  const [categories, setCategories] = useState<string[]>([]);
  const [error, setError] = useState<IpcError | null>(null);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState('');
  const [expandedName, setExpandedName] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  // The open editor and the account it was opened on (null while creating).
  const [form, setForm] = useState<AclFormState | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [formErrors, setFormErrors] = useState<AclFormErrors>({});
  const [busy, setBusy] = useState(false);
  // The rules the editor was opened on, so a change can be named rule by rule
  // rather than asserted about the field in general.
  const [baseline, setBaseline] = useState<string[]>([]);
  // A changed rule set waits for one more click: the warning says what it costs,
  // and saving is then the reader insisting on it.
  const [confirming, setConfirming] = useState(false);
  // The account whose delete is awaiting a decision, the connections running under
  // it (`null`: the server would not say), and the read of them in flight. The
  // confirmation opens with the names already in it rather than admitting them late.
  const [pendingDelete, setPendingDelete] = useState<string | null>(null);
  const [deleteImpact, setDeleteImpact] = useState<AclDeleteImpact | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [checking, setChecking] = useState(false);
  const [generating, setGenerating] = useState(false);
  const refreshNonce = useViewRefresh(profile.id, 'acl');

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      // Knowing which row is this connection is a nicety; a server that will
      // not answer WHOAMI still has accounts worth listing.
      const [listed, who] = await Promise.all([
        api.aclUsers(profile.id),
        api.aclWhoami(profile.id).catch(() => null),
      ]);
      setUsers(listed);
      setMe(who);
      setError(null);
    } catch (cause) {
      setError(toIpcError(cause));
    } finally {
      setLoading(false);
    }
  }, [profile.id]);

  useEffect(() => {
    void refresh();
  }, [refresh, refreshNonce]);

  // A suggestion list that could not be read is only a missing convenience,
  // never a reason to refuse the page.
  useEffect(() => {
    let disposed = false;
    api
      .aclCategories(profile.id)
      .then((list) => {
        if (!disposed) {
          setCategories(list);
        }
      })
      .catch(() => {});
    return () => {
      disposed = true;
    };
  }, [profile.id, refreshNonce]);

  // A reload may describe a different set of accounts, so a pending decision is
  // dropped rather than left aimed at a name the listing no longer has.
  useEffect(() => {
    setPendingDelete(null);
    setDeleteImpact(null);
  }, [refreshNonce]);

  const takenNames = useMemo(() => (users ?? []).map((user) => user.name), [users]);
  const ruleOptions = useMemo(
    () => categoryRules(categories).map((rule) => ({ value: rule, label: rule })),
    [categories],
  );

  const visible = useMemo(
    () => (users ? filterAclUsers(users, query) : []),
    [query, users],
  );

  // The workbook spells its badges the way the grid does, so the labels are read
  // off the same translation the columns use.
  const sheetLabels = useMemo<AclSheetLabels>(
    () => ({
      on: t('acl.stateOn'),
      off: t('acl.stateOff'),
      nopass: t('acl.password.nopass'),
      passwordSet: t('acl.password.set'),
      passwordNone: t('acl.password.none'),
      none: t('acl.none'),
    }),
    [t],
  );

  const toggleExpand = useCallback((name: string) => {
    setExpandedName((current) => (current === name ? null : name));
  }, []);

  const renderDetail = useCallback((row: AclUser) => <AclDetail user={row} />, []);

  async function exportAccounts(format: 'json' | 'xlsx') {
    if (visible.length === 0 || exporting) {
      return;
    }
    setExporting(true);
    try {
      const saved =
        format === 'xlsx'
          ? await api.exportXlsx({
              defaultName: exportFileName(Date.now(), 'xlsx', 'acl', profile.name),
              filterLabel: t('acl.xlsxFilter'),
              sheetName: t('acl.feed'),
              headers: [
                t('acl.colName'),
                t('acl.colState'),
                t('acl.colPassword'),
                t('acl.colKeys'),
                t('acl.colChannels'),
                t('acl.colCommands'),
              ],
              rows: aclSheetRows(visible, sheetLabels),
            })
          : await api.exportJson({
              defaultName: exportFileName(Date.now(), 'json', 'acl', profile.name),
              filterLabel: t('acl.jsonFilter'),
              text: aclJson(visible),
            });
      if (saved) {
        pushToast('success', t('acl.exported', { total: visible.length, name: baseName(saved) }));
      }
    } catch (cause) {
      pushToast('error', toIpcError(cause).message);
    } finally {
      setExporting(false);
    }
  }

  function update<K extends keyof AclFormState>(key: K, value: AclFormState[K]) {
    setForm((current) => (current ? { ...current, [key]: value } : current));
    setFormErrors((current) => {
      const { [key as keyof AclFormErrors]: _cleared, ...rest } = current;
      return rest;
    });
  }

  function startCreate() {
    setEditing(null);
    setForm(emptyAclForm());
    setFormErrors({});
    setBaseline([]);
    setConfirming(false);
  }

  function startEdit(user: AclUser) {
    setEditing(user.name);
    setForm(formOf(user));
    setFormErrors({});
    setBaseline(user.commandRules);
    setConfirming(false);
  }

  function closeEditor() {
    if (busy) {
      return;
    }
    setForm(null);
    setEditing(null);
    setFormErrors({});
    setBaseline([]);
    setConfirming(false);
  }

  async function generatePassword() {
    setGenerating(true);
    try {
      const password = await api.aclGenpass(profile.id);
      setForm((current) => (current ? { ...current, nopass: false, password } : current));
      setFormErrors((current) => {
        const { password: _cleared, ...rest } = current;
        return rest;
      });
    } catch (cause) {
      pushToast('error', toIpcError(cause).message);
    } finally {
      setGenerating(false);
    }
  }

  // The rules on screen against the ones the account has. A reshuffle is not a
  // change: the backend grants the set, in any order it was typed.
  const ruleDelta = useMemo(
    () => aclCommandRuleDelta(baseline, form?.commandRules ?? []),
    [baseline, form?.commandRules],
  );
  const rulesChanged = ruleDelta.added.length > 0 || ruleDelta.removed.length > 0;

  // Waving the rule back to what it was takes the question away again — and it has
  // to take the answer away too, or the next change would go through on one click.
  useEffect(() => {
    if (!rulesChanged) {
      setConfirming(false);
    }
  }, [rulesChanged]);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!form) {
      return;
    }
    const found = validateAclForm(form, takenNames, editing !== null);
    setFormErrors(found);
    if (Object.keys(found).length > 0) {
      return;
    }
    // A rule the account loses cannot be undone by a typo, so the first submit only
    // brings the footer around to the confirming pair.
    if (rulesChanged && !confirming) {
      setConfirming(true);
      return;
    }
    const draft = aclDraft(form);
    setBusy(true);
    try {
      await api.aclSaveUser(profile.id, draft);
      pushToast('success', t(editing ? 'acl.saved' : 'acl.created', { name: draft.name }));
      setForm(null);
      setEditing(null);
      setBaseline([]);
      setConfirming(false);
      await refresh();
    } catch (cause) {
      pushToast('error', toIpcError(cause).message);
    } finally {
      setBusy(false);
    }
  }

  async function openDelete(user: AclUser) {
    if (checking || deleting) {
      return;
    }
    setChecking(true);
    let impact: AclDeleteImpact | null = null;
    try {
      impact = aclDeleteImpact(await api.clientsList(profile.id), user.name);
    } catch {
      // A server that will not answer CLIENT LIST has not said the account is idle.
      impact = null;
    }
    setChecking(false);
    setDeleteImpact(impact);
    setDeleteError(null);
    setPendingDelete(user.name);
  }

  function closeDelete() {
    if (deleting) {
      return;
    }
    setPendingDelete(null);
    setDeleteImpact(null);
    setDeleteError(null);
  }

  async function confirmDelete() {
    if (!pendingDelete || deleting) {
      return;
    }
    const name = pendingDelete;
    setDeleting(true);
    try {
      await api.aclDeleteUser(profile.id, name);
      setPendingDelete(null);
      setDeleteImpact(null);
      setDeleteError(null);
      pushToast('success', t('acl.deleted', { name }));
      setExpandedName((current) => (current === name ? null : current));
      await refresh();
    } catch (cause) {
      // The account is still there, so the question stays open with the reason in it.
      setDeleteError(toIpcError(cause).message);
    } finally {
      setDeleting(false);
    }
  }

  // The two things a row can be asked for, neither of them batched: an account is
  // written whole through the editor, and `default` cannot be removed at all, so
  // the second button is not offered for it. Read-only mode leaves the column out.
  const rowActions = useMemo(
    () =>
      readOnly
        ? undefined
        : {
            size: 66,
            render: (row: AclUser) => (
              <>
                <IconButton className="ct__act" label={t('acl.edit')} onClick={() => startEdit(row)}>
                  <Pencil size={12} aria-hidden="true" />
                </IconButton>
                {canDelete(row.name) ? (
                  <IconButton
                    className="ct__act ct__act--danger"
                    label={t('common.delete')}
                    onClick={() => void openDelete(row)}
                  >
                    <Trash2 size={12} aria-hidden="true" />
                  </IconButton>
                ) : null}
              </>
            ),
          },
    [readOnly, t],
  );

  const detail = useMemo(
    () => ({ expandedId: expandedName, render: renderDetail }),
    [expandedName, renderDetail],
  );

  // The three rule columns sort on how many rules an account carries, not on the
  // text: a reader sorting them is asking who has the widest reach.
  const columns = useMemo<TableColumn<AclUser>[]>(
    () => [
      {
        id: 'name',
        header: t('acl.colName'),
        size: 190,
        minSize: 130,
        resizable: true,
        sortValue: (row) => row.name,
        render: (row) => (
          <span className="acl-account">
            <span className="mono">{row.name}</span>
            {row.name === me ? <Badge tone="accent">{t('acl.current')}</Badge> : null}
            {row.flags.map((flag) => (
              <code key={flag} className="acl-chip acl-chip--flag">
                {flag}
              </code>
            ))}
          </span>
        ),
      },
      {
        id: 'state',
        header: t('acl.colState'),
        size: 82,
        minSize: 68,
        resizable: true,
        sortValue: (row) => (row.enabled ? 1 : 0),
        render: (row) => (
          <Badge tone={row.enabled ? 'accent' : 'muted'}>
            {t(row.enabled ? 'acl.stateOn' : 'acl.stateOff')}
          </Badge>
        ),
      },
      {
        id: 'password',
        header: t('acl.colPassword'),
        size: 96,
        minSize: 84,
        resizable: true,
        sortValue: (row) => aclPasswordState(row),
        render: (row) => <PasswordCell user={row} />,
      },
      {
        id: 'keys',
        header: t('acl.colKeys'),
        size: 200,
        minSize: 130,
        resizable: true,
        sortValue: (row) => row.keyPatterns.length,
        render: (row) => <RuleList values={row.keyPatterns} none={t('acl.none')} fold />,
      },
      {
        id: 'channels',
        header: t('acl.colChannels'),
        size: 200,
        minSize: 130,
        resizable: true,
        sortValue: (row) => row.channelPatterns.length,
        render: (row) => <RuleList values={row.channelPatterns} none={t('acl.none')} fold />,
      },
      {
        id: 'commands',
        header: t('acl.colCommands'),
        minSize: 200,
        resizable: true,
        sortValue: (row) => row.commandRules.length,
        render: (row) => <RuleList values={row.commandRules} none={t('acl.none')} fold />,
      },
    ],
    [me, t],
  );

  function nameError(): string | undefined {
    switch (formErrors.name) {
      case 'required':
        return t('acl.errors.nameRequired');
      case 'spaces':
        return t('acl.errors.nameSpaces');
      case 'taken':
        return t('acl.errors.nameTaken');
      default:
        return undefined;
    }
  }

  return (
    <section className="acl" aria-label={t('acl.title')}>
      <div className="acl-rail">
        <label className="module__search">
          <Search size={13} aria-hidden="true" />
          <Input
            className="input"
            variant="borderless"
            type="text"
            value={query}
            placeholder={t('acl.search')}
            aria-label={t('acl.search')}
            spellCheck={false}
            autoComplete="off"
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape' && query) {
                event.preventDefault();
                setQuery('');
              }
            }}
          />
          {query ? (
            <button
              type="button"
              className="module__search-clear"
              aria-label={t('module.clearSearch')}
              data-tooltip={t('module.clearSearch')}
              onClick={() => setQuery('')}
            >
              <X size={11} aria-hidden="true" />
            </button>
          ) : null}
        </label>
        {!readOnly ? (
          <button type="button" className="tool-btn" onClick={startCreate}>
            <Plus size={12} aria-hidden="true" />
            <span className="tool-btn__label">{t('acl.create')}</span>
          </button>
        ) : null}
        <span className="acl-rail__count mono">
          {t('acl.count', { total: users?.length ?? 0 })}
          {query && users ? ` · ${t('acl.shown', { total: visible.length })}` : ''}
        </span>
        <FilterMenu
          label={t('acl.export')}
          current={t('acl.export')}
          icon={<Download size={11} />}
          triggerClassName="filter-btn--ghost"
          disabled={visible.length === 0 || exporting}
        >
          <MenuItem
            selected={false}
            icon={<FileSpreadsheet size={11} />}
            onSelect={() => void exportAccounts('xlsx')}
          >
            {t('acl.exportExcel')}
          </MenuItem>
          <MenuItem
            selected={false}
            icon={<FileJson size={11} />}
            onSelect={() => void exportAccounts('json')}
          >
            {t('acl.exportJson')}
          </MenuItem>
        </FilterMenu>
        <IconButton label={t('acl.refresh')} onClick={() => void refresh()} disabled={loading}>
          {loading ? (
            <Loader2 size={14} className="spin" aria-hidden="true" />
          ) : (
            <RotateCw size={14} aria-hidden="true" />
          )}
        </IconButton>
      </div>

      {/* A reload that failed with accounts still held is one line above the grid,
          not a grid swallowed whole: an account list is read before it is written,
          and losing the list over a failed refresh would throw away the only thing
          the reader needs in order to decide what to write. */}
      {error && users ? <p className="acl-note acl-note--error">{error.message}</p> : null}

      {loading && !users ? (
        <div className="module__state">
          <Loader2 size={15} className="spin" aria-hidden="true" />
          <span>{t('common.loading')}</span>
        </div>
      ) : error && !users ? (
        <div className="module__state module__state--error" role="alert">
          <AlertTriangle size={15} aria-hidden="true" />
          <span>{t('acl.loadFailed')}</span>
          <button type="button" className="link-button" onClick={() => void refresh()}>
            {t('common.retry')}
          </button>
        </div>
      ) : !users || users.length === 0 ? (
        <div className="module__empty">
          <Inbox size={22} aria-hidden="true" />
          <p className="module__empty-title">{t('acl.empty')}</p>
        </div>
      ) : visible.length === 0 ? (
        <div className="module__empty">
          <Inbox size={22} aria-hidden="true" />
          <p className="module__empty-title">{t('acl.noMatch')}</p>
        </div>
      ) : (
        <div className="hgrid">
          <CollectionTable
            rows={visible}
            columns={columns}
            getRowId={rowId}
            selectedId={null}
            onSelect={toggleExpand}
            busy={loading}
            detail={detail}
            actions={rowActions}
          />
        </div>
      )}

      <Modal open={form !== null} onClose={closeEditor} labelledBy="acl-editor-title" className="acl-modal">
        <form className="modal__panel" onSubmit={handleSubmit} noValidate>
          <header className="modal__head">
            <div className="modal__head-row">
              <span className="modal__icon">
                <ShieldCheck size={16} aria-hidden="true" />
              </span>
              <div>
                <h2 className="modal__title" id="acl-editor-title">
                  {editing ? t('acl.editor.editTitle', { name: editing }) : t('acl.editor.createTitle')}
                </h2>
                <p className="modal__subtitle">
                  {editing ? t('acl.editor.editSubtitle') : t('acl.editor.createSubtitle')}
                </p>
              </div>
            </div>
          </header>

          <div className="modal__body acl-editor">
            <Field label={t('acl.editor.name')} htmlFor="acl-name" error={nameError()}>
              <Input
                id="acl-name"
                data-autofocus={editing ? undefined : true}
                className="input mono"
                type="text"
                value={form?.name ?? ''}
                disabled={editing !== null}
                spellCheck={false}
                autoComplete="off"
                status={formErrors.name ? 'error' : undefined}
                onChange={(event) => update('name', event.target.value)}
              />
            </Field>

            <div className="form-panel">
              <ToggleRow
                id="acl-enabled"
                label={t('acl.editor.enabled')}
                hint={t('acl.editor.enabledHint')}
                checked={form?.enabled ?? false}
                onChange={(checked) => update('enabled', checked)}
              />
              <ToggleRow
                id="acl-nopass"
                label={t('acl.editor.nopass')}
                hint={t('acl.editor.nopassHint')}
                checked={form?.nopass ?? false}
                onChange={(checked) => update('nopass', checked)}
              />
            </div>

            <Field
              label={t('acl.editor.password')}
              htmlFor="acl-password"
              hint={editing ? t('acl.editor.passwordKeep') : t('acl.editor.passwordNew')}
              error={formErrors.password ? t('acl.errors.passwordWithNopass') : undefined}
            >
              <div className="acl-editor__secret">
                <Input
                  id="acl-password"
                  className="input mono"
                  type="text"
                  value={form?.password ?? ''}
                  disabled={form?.nopass ?? false}
                  spellCheck={false}
                  autoComplete="off"
                  status={formErrors.password ? 'error' : undefined}
                  onChange={(event) => update('password', event.target.value)}
                />
                <Button
                  type="button"
                  variant="ghost"
                  small
                  icon={<Wand2 size={13} />}
                  loading={generating}
                  disabled={form?.nopass ?? false}
                  onClick={() => void generatePassword()}
                >
                  {t('acl.editor.generate')}
                </Button>
              </div>
            </Field>

            <Field
              label={t('acl.editor.keys')}
              htmlFor="acl-keys"
              hint={t('acl.editor.keysHint')}
              error={
                formErrors.keyPatterns
                  ? t('acl.errors.patternMarker', { pattern: formErrors.keyPatterns })
                  : undefined
              }
            >
              <AntdSelect
                id="acl-keys"
                className="acl-tags"
                mode="tags"
                value={form?.keyPatterns ?? []}
                options={[]}
                notFoundContent={null}
                tokenSeparators={[',', ' ']}
                placeholder="cache:*"
                status={formErrors.keyPatterns ? 'error' : undefined}
                onChange={(value: string[]) => update('keyPatterns', value)}
              />
            </Field>

            <Field
              label={t('acl.editor.channels')}
              htmlFor="acl-channels"
              hint={t('acl.editor.channelsHint')}
              error={
                formErrors.channelPatterns
                  ? t('acl.errors.patternMarker', { pattern: formErrors.channelPatterns })
                  : undefined
              }
            >
              <AntdSelect
                id="acl-channels"
                className="acl-tags"
                mode="tags"
                value={form?.channelPatterns ?? []}
                options={[]}
                notFoundContent={null}
                tokenSeparators={[',', ' ']}
                placeholder="news:*"
                status={formErrors.channelPatterns ? 'error' : undefined}
                onChange={(value: string[]) => update('channelPatterns', value)}
              />
            </Field>

            <Field
              label={t('acl.editor.commands')}
              htmlFor="acl-commands"
              hint={t('acl.editor.commandsHint')}
              error={
                formErrors.commandRules
                  ? t('acl.errors.ruleShape', { rule: formErrors.commandRules })
                  : undefined
              }
            >
              <AntdSelect
                id="acl-commands"
                className="acl-tags"
                mode="tags"
                value={form?.commandRules ?? []}
                options={ruleOptions}
                tokenSeparators={[',', ' ']}
                placeholder="+@read"
                status={formErrors.commandRules ? 'error' : undefined}
                onChange={(value: string[]) => update('commandRules', value)}
              />
            </Field>

            {/* What the changed rules cost, before the write rather than after. The
                field is the account's whole command set (`-@all` goes down first), so
                a rule struck here is a command the account loses on the next call it
                makes — and each one is named rather than summarised, because "the
                rules changed" is not something a reader can check. */}
            {rulesChanged ? (
              <div className="acl-rules" role="status">
                <p className="acl-rules__effect">{t('acl.editor.rulesEffect')}</p>
                {ruleDelta.removed.length > 0 ? (
                  <div className="acl-rules__row">
                    <span className="acl-rules__label">{t('acl.editor.rulesLost')}</span>
                    <span className="acl-chips">
                      {ruleDelta.removed.map((rule) => (
                        <code key={rule} className="acl-chip acl-chip--lost">
                          {rule}
                        </code>
                      ))}
                    </span>
                  </div>
                ) : null}
                {ruleDelta.added.length > 0 ? (
                  <div className="acl-rules__row">
                    <span className="acl-rules__label">{t('acl.editor.rulesGranted')}</span>
                    <span className="acl-chips">
                      {ruleDelta.added.map((rule) => (
                        <code key={rule} className="acl-chip">
                          {rule}
                        </code>
                      ))}
                    </span>
                  </div>
                ) : null}
                {aclGrantsNoCommands(ruleDelta.next) ? (
                  <p className="acl-rules__edge">{t('acl.editor.rulesNone')}</p>
                ) : null}
                {aclGrantsAllCommands(ruleDelta.next) ? (
                  <p className="acl-rules__edge">{t('acl.editor.rulesAll')}</p>
                ) : null}
              </div>
            ) : null}
          </div>

          <footer className="modal__foot">
            <div className="modal__foot-spacer" />
            {rulesChanged && confirming ? (
              <>
                <Button
                  type="button"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => setConfirming(false)}
                >
                  {t('acl.editor.rulesBack')}
                </Button>
                <Button type="submit" variant="primary" icon={<KeyRound size={14} />} loading={busy}>
                  {t('acl.editor.rulesConfirm')}
                </Button>
              </>
            ) : (
              <>
                <Button type="button" variant="ghost" onClick={closeEditor} disabled={busy}>
                  {t('common.cancel')}
                </Button>
                <Button
                  type="submit"
                  variant="primary"
                  icon={<KeyRound size={14} />}
                  loading={busy}
                >
                  {editing ? t('acl.editor.save') : t('acl.editor.create')}
                </Button>
              </>
            )}
          </footer>
        </form>
      </Modal>

      <DeleteAccountDialog
        name={pendingDelete}
        impact={deleteImpact}
        busy={deleting}
        error={deleteError}
        onCancel={closeDelete}
        onConfirm={() => void confirmDelete()}
      />
    </section>
  );
}

/**
 * Rules inside a cell: one line, at most three of them, and a `+N` for the rest.
 * The fold is about the row's height and not about withholding anything — the
 * opened row and the workbook both give the list whole.
 */
function RuleList({ values, none, fold }: { values: string[]; none: string; fold?: boolean }) {
  if (values.length === 0) {
    return <span className="acl-none">{none}</span>;
  }
  if (!fold) {
    return (
      <span className="acl-chips">
        {values.map((value) => (
          <code key={value} className="acl-chip">
            {value}
          </code>
        ))}
      </span>
    );
  }
  const { shown, hidden } = aclRulePreview(values);
  return (
    <span className="acl-rule">
      {shown.map((value) => (
        <code key={value} className="acl-chip">
          {value}
        </code>
      ))}
      {hidden > 0 ? <code className="acl-chip acl-chip--more">+{hidden}</code> : null}
    </span>
  );
}

/**
 * Whether the account can be logged into. The server answers `ACL LIST` with
 * hashes and never with a password, so a cell can only report that there is one —
 * and counts them once the reader has opened the row, since two hashes means two
 * passwords that both work.
 */
function PasswordCell({ user, showHashes }: { user: AclUser; showHashes?: boolean }) {
  const { t } = useTranslation();
  const state = aclPasswordState(user);
  const label =
    state === 'nopass'
      ? t('acl.password.nopass')
      : state === 'set'
        ? t('acl.password.set')
        : t('acl.password.none');
  const counted = showHashes && state === 'set' && user.passwordHashes.length > 1;
  const hashes = counted ? ` · ${user.passwordHashes.length}` : '';
  return <span className="htext">{`${label}${hashes}`}</span>;
}

/** Opened row: the rules the cells folded away, plus the account as a whole. */
function AclDetail({ user }: { user: AclUser }) {
  const { t } = useTranslation();
  return (
    <div className="hdetail">
      <div className="hdetail__field">
        <span className="hdetail__label">{t('acl.colName')}</span>
        <span className="hdetail__value mono">{user.name}</span>
        <IconButton
          className="ct__act"
          label={t('acl.copyName')}
          onClick={() => void copyToClipboard(user.name)}
        >
          <Copy size={12} aria-hidden="true" />
        </IconButton>
      </div>
      <div className="hdetail__field">
        <span className="hdetail__label">{t('acl.colState')}</span>
        <span className="hdetail__value">{t(user.enabled ? 'acl.stateOn' : 'acl.stateOff')}</span>
      </div>
      <div className="hdetail__field">
        <span className="hdetail__label">{t('acl.colPassword')}</span>
        <span className="hdetail__value">
          <PasswordCell user={user} showHashes />
        </span>
      </div>
      <div className="hdetail__field">
        <span className="hdetail__label">{t('acl.fieldFlags')}</span>
        <span className="hdetail__value mono">{user.flags.join(' ') || '—'}</span>
      </div>
      <div className="hdetail__field hdetail__field--wide">
        <span className="hdetail__label">{t('acl.colKeys')}</span>
        <span className="hdetail__value">
          <RuleList values={user.keyPatterns} none={t('acl.none')} />
        </span>
      </div>
      <div className="hdetail__field hdetail__field--wide">
        <span className="hdetail__label">{t('acl.colChannels')}</span>
        <span className="hdetail__value">
          <RuleList values={user.channelPatterns} none={t('acl.none')} />
        </span>
      </div>
      <div className="hdetail__field hdetail__field--wide">
        <span className="hdetail__label">{t('acl.colCommands')}</span>
        <span className="hdetail__value">
          <RuleList values={user.commandRules} none={t('acl.none')} />
        </span>
      </div>
    </div>
  );
}
