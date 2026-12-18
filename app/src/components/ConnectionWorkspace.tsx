import type { ReactNode } from 'react';

import { copyToClipboard } from '../lib/clipboard';
import { formatConnectionText } from '../lib/connectionText';
import { api } from '../lib/ipc';
import type { ConnectionMode, ConnectionProfile } from '../lib/types';
import { useSubTabStrip, useWorkspaceStore, type TabView } from '../store/workspace';
import { SubTabBar } from './SubTabBar';

interface ConnectionWorkspaceProps {
  profile: ConnectionProfile;
  /** Resolved sub-page of this connection (idle sessions always land on info). */
  view: TabView;
  /** Whether this connection holds a live session. */
  live: boolean;
  /** Connection mode of the live session; decides which pages exist at all. */
  mode: ConnectionMode;
  /** Whether this connection's tab is the focused one. */
  active: boolean;
  /** The connection's name for the sub-tab strip, or `null` while the session
   *  strip above already shows it (more than one connection is open). */
  connectionName: string | null;
  /** Sub-pages this tab has opened; every one of them stays mounted. */
  visited: TabView[];
  onSelectView: (view: TabView) => void;
  /** Move one of this connection's pages into a window of its own. */
  onDetachView: (view: TabView) => void;
  /** Reload the page that is in front. */
  onRefresh: () => void;
  /** Open this connection's settings. */
  onEdit: () => void;
  /** Disconnect this connection, or close its tab once it has gone idle. */
  onCloseConnection: () => void;
  /** Move the session between the strip and a window of its own. */
  windowAction?: { kind: 'detach' | 'return'; run: () => void } | null;
  /** Page body for one sub-view, told whether that view is the one in front. */
  renderPage: (view: TabView, onFront: boolean) => ReactNode;
}

/**
 * The password as a link can carry it: sealed the way an export file seals one,
 * so the reader on another machine opens it with the same key. A connection
 * that keeps no password gives none, and the link carries the address alone.
 */
async function sealedPassword(profile: ConnectionProfile): Promise<string | null> {
  if (!profile.hasPassword || !profile.rememberPassword) {
    return null;
  }
  try {
    const [bundle] = await api.exportSecrets([profile.id]);
    return bundle?.password ?? null;
  } catch {
    // A link without the secret is still worth having, so a refusal here is
    // not allowed to cost the reader the address.
    return null;
  }
}

/**
 * One connection's slice of the workspace. It keeps every page the tab has
 * visited mounted for as long as the tab lives, hiding the ones that are not in
 * front: switching sub-tabs — or switching to another connection and back —
 * therefore shows exactly what was on screen, drafts and scroll offsets
 * included, instead of remounting the panel and refetching. Only the page's own
 * refresh ticket (or the live machinery it subscribes to) changes its data.
 */
export function ConnectionWorkspace({
  profile,
  view,
  live,
  mode,
  active,
  connectionName,
  visited,
  onSelectView,
  onDetachView,
  onRefresh,
  onEdit,
  onCloseConnection,
  windowAction = null,
  renderPage,
}: ConnectionWorkspaceProps) {
  // The strip is the reader's set of pages, kept per connection across launches;
  // the pages a session cannot show are only left out while painting. Taking a
  // page off the strip never unmounts it — the panel it began keeps its state.
  const strip = useSubTabStrip(profile.id);
  const openView = useWorkspaceStore((state) => state.openView);
  const closeView = useWorkspaceStore((state) => state.closeView);
  const closeOtherViews = useWorkspaceStore((state) => state.closeOtherViews);
  const moveView = useWorkspaceStore((state) => state.moveView);

  async function copyConnection() {
    const secret = await sealedPassword(profile);
    await copyToClipboard(
      formatConnectionText({
        endpoint: profile.endpoint,
        host: profile.host,
        port: profile.port,
        socketPath: profile.socketPath,
        username: profile.username,
        secret,
        tls: profile.tls.enabled,
      }),
    );
  }

  return (
    <section className="workspace__view" hidden={!active} aria-label={profile.name}>
      <SubTabBar
        view={view}
        live={live}
        mode={mode}
        strip={strip}
        connectionName={connectionName}
        connectionColor={profile.color}
        onSelect={onSelectView}
        onOpen={(next) => openView(profile.id, next)}
        onCloseView={(next) => closeView(profile.id, next)}
        onCloseOthers={(next) => closeOtherViews(profile.id, next)}
        onReorder={(next, index) => moveView(profile.id, next, index)}
        onDetachView={onDetachView}
        onRefresh={onRefresh}
        onCopy={() => void copyConnection()}
        onEdit={onEdit}
        onCloseConnection={onCloseConnection}
        windowAction={windowAction}
      />
      {visited.map((page) => (
        <div key={page} className="workspace__page" hidden={page !== view}>
          {renderPage(page, active && page === view)}
        </div>
      ))}
    </section>
  );
}
