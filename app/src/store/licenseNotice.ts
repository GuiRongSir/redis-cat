import { create } from 'zustand';

/**
 * Coordination between an edition refusal and whatever the current screen
 * already shows. Screens with an inline limit hint only nudge it; screens
 * without one get a single dismissible bubble instead of a toast.
 */
interface LicenseNoticeState {
  inline: number;
  nudge: number;
  bubble: string | null;
  register: () => () => void;
  nudgeInline: () => void;
  showBubble: (text: string) => void;
  closeBubble: () => void;
}

export const useLicenseNoticeStore = create<LicenseNoticeState>((set) => ({
  inline: 0,
  nudge: 0,
  bubble: null,
  register: () => {
    set((state) => ({ inline: state.inline + 1 }));
    return () => set((state) => ({ inline: Math.max(0, state.inline - 1) }));
  },
  nudgeInline: () => set((state) => ({ nudge: state.nudge + 1 })),
  showBubble: (text) => set({ bubble: text }),
  closeBubble: () => set({ bubble: null }),
}));
