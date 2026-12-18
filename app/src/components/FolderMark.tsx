import { useUiStore } from '../store/ui';
import { FolderGlyph } from './ui';

/** The two lists that lead with a folder: the keyspace's trees and the
 *  connection list. Each carries a mark of its own, so replacing one folder
 *  leaves the other exactly as it was. */
export type FolderScope = 'keys' | 'connections';

/**
 * The directory mark wherever a row leads with one: a key prefix, a folder in
 * the offline RDB tree, a connection group in the sidebar, a group in the
 * connection filter. The picture and the size are the settings page's, read here
 * rather than threaded down through every list, so each row is told nothing it
 * does not already share. `size` is for the tight rows that own their measure —
 * a menu line is not a tree row, and it still answers with the same picture.
 */
export function FolderMark({
  scope = 'keys',
  size,
}: {
  scope?: FolderScope;
  size?: number;
}) {
  const folderImage = useUiStore((state) => state.folderIconImage);
  const folderSize = useUiStore((state) => state.folderIconSize);
  const connImage = useUiStore((state) => state.connIconImage);
  const connSize = useUiStore((state) => state.connIconSize);
  const connections = scope === 'connections';
  return (
    <FolderGlyph
      size={size ?? (connections ? connSize : folderSize)}
      image={connections ? connImage : folderImage}
    />
  );
}
