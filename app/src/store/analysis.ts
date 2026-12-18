import { create } from 'zustand';

import type { AnalysisTotals } from '../lib/types';

/** What one connection's sweep has read, and how it ended. */
export interface AnalysisRecord {
  totals: AnalysisTotals;
  /** True when the sweep stopped at the memory gate rather than at the end. */
  truncated: boolean;
}

interface AnalysisState {
  /** One record per connection: a sweep belongs to the server it read. */
  records: Record<string, AnalysisRecord>;
  setRecord: (id: string, record: AnalysisRecord) => void;
  /**
   * Connections whose memory gate was answered with "don't ask again". It
   * lasts for this run only: the gate is a guard, and a guard nobody can put
   * back by restarting is the kind that ends up switched off for good.
   */
  quiet: Record<string, boolean>;
  muteGate: (id: string) => void;
}

/**
 * A sweep costs the server real work, so what it read outlives the page that
 * asked for it: leaving the performance tab and coming back shows the same
 * figures instead of asking the person to buy them again. The sweep itself
 * still belongs to the page — nothing keeps scanning once it is closed.
 */
export const useAnalysisStore = create<AnalysisState>((set) => ({
  records: {},
  quiet: {},
  setRecord: (id, record) =>
    set((state) => ({ records: { ...state.records, [id]: record } })),
  muteGate: (id) => set((state) => ({ quiet: { ...state.quiet, [id]: true } })),
}));
