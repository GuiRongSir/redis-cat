import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { create } from 'zustand';

import { api } from '../lib/ipc';
import type { EditionCapabilityName, LicenseCheckOutcome, LicenseInfo } from '../lib/types';

/** The client's current edition, mirrored from the Rust license runtime. */
interface EditionState {
  info: LicenseInfo | null;
  loading: boolean;
  busy: boolean;
  initialize: () => Promise<void>;
  refresh: () => Promise<void>;
  activate: (code: string) => Promise<void>;
  deactivate: () => Promise<void>;
  recheck: () => Promise<LicenseCheckOutcome>;
  /** Whether Pro is active. The capability name is kept for call-site clarity. */
  allows: (_cap: EditionCapabilityName) => boolean;
}

export const useEditionStore = create<EditionState>((set, get) => ({
  info: null,
  loading: true,
  busy: false,
  async initialize() {
    try {
      set({ info: await api.licenseStatus(), loading: false });
    } catch {
      set({ loading: false });
    }
  },
  async refresh() {
    try {
      set({ info: await api.licenseStatus() });
    } catch {
      // A transport failure is not a decision: keep the last known snapshot.
    }
  },
  async activate(code) {
    set({ busy: true });
    try {
      set({ info: await api.licenseActivate(code.trim()), busy: false });
    } catch (error) {
      set({ busy: false });
      throw error;
    }
  },
  async deactivate() {
    set({ busy: true });
    try {
      set({ info: await api.licenseDeactivate(), busy: false });
    } catch (error) {
      set({ busy: false });
      throw error;
    }
  },
  async recheck() {
    const outcome = await api.licenseCheck();
    if (outcome !== 'unreachable') {
      await get().refresh();
    }
    return outcome;
  },
  allows(_cap) {
    return get().info?.edition === 'pro';
  },
}));

/** Whether Pro is active. `cap` is accepted so call sites still read clearly. */
export function useCapability(_cap: EditionCapabilityName): boolean {
  return useEditionStore((state) => state.info?.edition === 'pro');
}

/** Follow edition changes pushed by activation, deactivation or startup check. */
export function listenEditionChanges(): Promise<UnlistenFn> {
  return listen<LicenseInfo>('license-changed', (event) => {
    useEditionStore.setState({ info: event.payload });
  });
}
