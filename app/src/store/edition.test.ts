import { describe, expect, it } from 'vitest';

import type { EditionLimits, LicenseInfo } from '../lib/types';
import { useEditionStore } from './edition';

const unlimited: EditionLimits = {
  batchDelete: 0,
  batchTtl: 0,
  batchCopyMove: 0,
  batchRename: 0,
  migrateRate: 0,
  migrateKeys: 0,
  migrateRunKeys: 0,
  archiveImport: 0,
  archiveExport: 0,
  rdbRestore: 0,
  rdbExport: 0,
  resultExportRows: 0,
  maxBulkJobs: 0,
  maxMigrateJobs: 0,
  maxArchiveJobs: 0,
  consolePanes: 0,
  favoriteKeys: 0,
  historyKeys: 0,
};

const basic: LicenseInfo = {
  edition: 'basic',
  capabilities: {
    importExport: false,
    multiTab: false,
    customUi: false,
    batch: false,
    batchManagement: false,
    resultExport: false,
    connectionImport: false,
    versionHistory: false,
    },
  limits: unlimited,
  codeId: null,
  code: null,
  activatedAt: 0,
  expiresAt: 0,
  deviceHash: 'device-a',
  lastCheckedAt: 0,
};

const pro: LicenseInfo = {
  ...basic,
  edition: 'pro',
  capabilities: {
    importExport: true,
    multiTab: true,
    customUi: true,
    batch: true,
    batchManagement: true,
    resultExport: true,
    connectionImport: true,
    versionHistory: true,
  },
  codeId: 'code-1',
  code: 'RCAT-TEST-CODE',
};

describe('useEditionStore', () => {
  it('blocks every premium capability before an activation', () => {
    useEditionStore.setState({ info: basic });
    const state = useEditionStore.getState();
    expect(state.allows('importExport')).toBe(false);
    expect(state.allows('multiTab')).toBe(false);
    expect(state.allows('customUi')).toBe(false);
    expect(state.allows('batch')).toBe(false);
  });

  it('unlocks every capability once Pro is active, regardless of flag values', () => {
    useEditionStore.setState({
      info: { ...pro, capabilities: { ...basic.capabilities } },
    });
    const state = useEditionStore.getState();
    expect(state.allows('importExport')).toBe(true);
    expect(state.allows('batch')).toBe(true);
  });

  it('treats an unknown edition as no capabilities', () => {
    useEditionStore.setState({ info: null });
    expect(useEditionStore.getState().allows('multiTab')).toBe(false);
  });
});
