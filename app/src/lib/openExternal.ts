/**
 * Hand an address to the system's default browser.
 *
 * A Tauri window has no tabs, so `window.open` on an http(s) URL answers with
 * nothing at all: the click lands nowhere. The opener plugin is the way out —
 * the address leaves this web view and opens in whatever the platform calls its
 * browser.
 *
 * Returns whether the request reached the app. A browser preview has no IPC
 * boundary behind it, so the call resolves to `false` there.
 */
export async function openExternal(url: string): Promise<boolean> {
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('plugin:opener|open_url', { url });
    return true;
  } catch {
    return false;
  }
}
