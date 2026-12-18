import { create } from 'zustand';

/**
 * The kinds a notice can take, each borrowed from antd's own notification set.
 */
export type ToastKind = 'success' | 'error' | 'info';

export interface Toast {
  id: number;
  kind: ToastKind;
  message: string;
}

interface ToastState {
  toasts: Toast[];
  push: (kind: ToastKind, message: string) => void;
  dismiss: (id: number) => void;
}

let nextToastId = 1;

/** Long enough to read a one-line notice, short enough not to cover the work. */
const TOAST_LIFETIME_MS = 1500;

export const useToastStore = create<ToastState>((set) => ({
  toasts: [],
  push: (kind, message) => {
    const id = nextToastId++;
    set((state) => ({ toasts: [...state.toasts, { id, kind, message }] }));
    // Bare `setTimeout`, not `window.setTimeout`: the same call in the app, and
    // it keeps a store that reports through a toast importable from a node test.
    setTimeout(() => {
      set((state) => ({ toasts: state.toasts.filter((toast) => toast.id !== id) }));
    }, TOAST_LIFETIME_MS);
  },
  dismiss: (id) => {
    set((state) => ({ toasts: state.toasts.filter((toast) => toast.id !== id) }));
  },
}));
