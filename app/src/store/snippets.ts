import { create } from 'zustand';

import { newSnippetId, readSnippets, writeSnippets, type LuaSnippet } from '../lib/snippets';

interface SnippetState {
  items: LuaSnippet[];
  /**
   * Saves a snippet, newest first. Reusing a name overwrites that snippet in
   * place so the list cannot grow duplicates. Returns false when either field
   * is blank.
   */
  save: (name: string, body: string) => boolean;
  remove: (id: string) => void;
}

export const useSnippetStore = create<SnippetState>((set, get) => ({
  items: readSnippets(),
  save: (name, body) => {
    const trimmedName = name.trim();
    const trimmedBody = body.trim();
    if (!trimmedName || !trimmedBody) {
      return false;
    }
    const existing = get().items.find(
      (item) => item.name.toLowerCase() === trimmedName.toLowerCase(),
    );
    const items = existing
      ? get().items.map((item) =>
          item.id === existing.id ? { ...item, name: trimmedName, body: trimmedBody } : item,
        )
      : [{ id: newSnippetId(), name: trimmedName, body: trimmedBody }, ...get().items];
    writeSnippets(items);
    set({ items });
    return true;
  },
  remove: (id) => {
    const items = get().items.filter((item) => item.id !== id);
    writeSnippets(items);
    set({ items });
  },
}));
