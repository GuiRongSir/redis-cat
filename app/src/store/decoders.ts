import { create } from 'zustand';

import { api } from '../lib/ipc';
import type { CustomDecoder } from '../lib/types';

/**
 * User-defined value decoders backed by external programs. Rows persist in the
 * app's SQLite store; this mirror lets the settings page (and, later, the value
 * panel) select and manage them without reaching through IPC every render.
 */
interface DecoderState {
  decoders: CustomDecoder[];
  loading: boolean;
  load: () => Promise<void>;
  upsert: (decoder: CustomDecoder) => Promise<CustomDecoder>;
  remove: (id: string) => Promise<void>;
}

export const useDecoderStore = create<DecoderState>((set, get) => ({
  decoders: [],
  loading: true,
  load: async () => {
    set({ loading: true });
    try {
      const decoders = await api.listDecoders();
      set({ decoders, loading: false });
    } catch {
      set({ loading: false });
    }
  },
  upsert: async (decoder) => {
    const saved = await api.upsertDecoder(decoder);
    await get().load();
    return saved;
  },
  remove: async (id) => {
    await api.deleteDecoder(id);
    await get().load();
  },
}));
