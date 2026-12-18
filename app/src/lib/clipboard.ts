import i18n from '../i18n';
import { useToastStore } from '../store/toast';

/**
 * Read the clipboard on behalf of a paste the web view would not deliver.
 *
 * The native clipboard is asked first. WebKit shows its own system "Paste"
 * confirmation bubble when a page calls navigator.clipboard.readText() for
 * text copied in another application — the bubble covers the console and the
 * command never lands — while a read it can tie to its own earlier write is
 * allowed through silently. That is why an in-app copy pasted fine but an
 * external one only raised the menu. The native bridge has no such prompt and
 * reads either source the same way. The web API remains only for a plain
 * browser preview, where no Tauri bridge exists to ask.
 */
export async function readClipboardText(): Promise<string> {
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return (await invoke<string>('plugin:clipboard-manager|read_text')) || '';
  } catch {
    // No Tauri bridge (browser preview): fall back to the web API.
  }
  try {
    const text = await navigator.clipboard?.readText?.();
    if (text) {
      return text;
    }
  } catch {
    // No gesture, no permission, or no Clipboard API in this web view.
  }
  return '';
}

/**
 * Copy `text` to the clipboard and confirm it with a "copied" toast, so every
 * copy gesture across the app gives the same feedback. Returns whether the
 * write succeeded; a blocked clipboard stays silent (no false confirmation).
 *
 * The browser write is tried first. A web view that refuses it — WebKit does
 * so quietly, and an empty clipboard still reports success to the page — is
 * answered by the native clipboard on the other side of the IPC boundary, so a
 * copy the reader asked for actually lands somewhere.
 */
export async function copyToClipboard(text: string, message?: string): Promise<boolean> {
  let copied = false;
  try {
    await navigator.clipboard.writeText(text);
    copied = true;
  } catch {
    // No Clipboard API, no permission, or no user gesture: ask the app instead.
  }
  if (!copied) {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('plugin:clipboard-manager|write_text', { text });
      copied = true;
    } catch {
      copied = false;
    }
  }
  if (copied) {
    useToastStore.getState().push('success', message ?? i18n.t('toast.copied'));
  }
  return copied;
}
