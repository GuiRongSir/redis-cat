import type { ConnectionProfile, KeyType } from '../lib/types';
import { KeyExpiryDialog } from './KeyExpiryDialog';
import { KeyExportDialog } from './KeyExportDialog';
import { KeyMigrateDialog } from './KeyMigrateDialog';
import { KeyRenameDialog } from './KeyRenameDialog';

/** The row actions that rewrite one key at a time, each on a dialog of its own. */
export type KeyOp = 'export' | 'expiry' | 'migrate' | 'rename';

/** One row's request: which dialog to raise, over which key, and what it holds. */
export interface KeyOpRequest {
  op: KeyOp;
  db: number;
  key: string;
  keyType?: KeyType | null;
}

interface KeyOpsDialogsProps {
  profile: ConnectionProfile;
  /** The pending request; every dialog stays closed while it is null. */
  request: KeyOpRequest | null;
  onClose: () => void;
}

/**
 * The four single-key dialogs the row menu opens, mounted once per connection.
 * They share one width and one head (type pill + key name), so a right-click
 * gives the same shape whichever entry it was — and none of them reads or
 * edits the batch selection.
 */
export function KeyOpsDialogs({ profile, request, onClose }: KeyOpsDialogsProps) {
  const db = request?.db ?? 0;
  const keyName = request?.key ?? '';
  const keyType = request?.keyType ?? null;

  return (
    <>
      <KeyExportDialog
        open={request?.op === 'export'}
        connectionId={profile.id}
        db={db}
        keyName={keyName}
        keyType={keyType}
        connectionName={profile.name}
        onClose={onClose}
      />
      <KeyMigrateDialog
        open={request?.op === 'migrate'}
        profile={profile}
        db={db}
        keyName={keyName}
        keyType={keyType}
        onClose={onClose}
      />
      <KeyRenameDialog
        open={request?.op === 'rename'}
        connectionId={profile.id}
        db={db}
        keyName={keyName}
        keyType={keyType}
        onClose={onClose}
      />
      <KeyExpiryDialog
        open={request?.op === 'expiry'}
        connectionId={profile.id}
        db={db}
        keyName={keyName}
        keyType={keyType}
        onClose={onClose}
      />
    </>
  );
}
