import type { ConnectionProfile, ConnectionRuntime } from '../lib/types';
import type { TabView } from '../store/workspace';
import { AclPanel } from './AclPanel';
import { ClusterPanel } from './ClusterPanel';
import { ConnectionDetail } from './ConnectionDetail';
import { ConsolePanel } from './ConsolePanel';
import { KeyspaceNotifyPanel } from './KeyspaceNotifyPanel';
import { KeyspacePanel } from './KeyspacePanel';
import { MonitorPanel } from './MonitorPanel';
import { PubSubPanel } from './PubSubPanel';
import { SentinelPanel } from './SentinelPanel';
import { SlowlogPanel } from './SlowlogPanel';
import { StatusPanel } from './StatusPanel';

interface TabPageProps {
  profile: ConnectionProfile;
  runtime: ConnectionRuntime | null;
  page: TabView;
  /** Whether this page is the one the reader is actually looking at. */
  onFront: boolean;
  onEdit: () => void;
  onDelete: () => void;
  onDisconnect: () => void;
}

/**
 * One sub-page of one connection. Shared by the tabbed workspace and by a
 * connection's own window, so a page reads the same wherever it is shown; the
 * callbacks are how each shell answers the page's own actions.
 */
export function TabPage({
  profile,
  runtime,
  page,
  onFront,
  onEdit,
  onDelete,
  onDisconnect,
}: TabPageProps) {
  if (page === 'info') {
    return (
      <ConnectionDetail
        profile={profile}
        onEdit={onEdit}
        onDelete={onDelete}
        onDisconnect={onDisconnect}
      />
    );
  }
  if (!runtime) {
    return null;
  }
  switch (page) {
    case 'status':
      return <StatusPanel profile={profile} />;
    case 'keys':
      return <KeyspacePanel profile={profile} runtime={runtime} />;
    case 'console':
      return <ConsolePanel profile={profile} onFront={onFront} />;
    case 'pubsub':
      return <PubSubPanel profile={profile} />;
    case 'notify':
      return <KeyspaceNotifyPanel profile={profile} runtime={runtime} />;
    case 'monitor':
      return <MonitorPanel profile={profile} />;
    case 'slowlog':
      return <SlowlogPanel profile={profile} />;
    case 'acl':
      return <AclPanel profile={profile} />;
    case 'cluster':
      return <ClusterPanel profile={profile} />;
    case 'sentinel':
      return <SentinelPanel profile={profile} />;
  }
}
