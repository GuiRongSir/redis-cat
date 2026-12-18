/** Parse a typed page number into a one-based page inside `[1, pageCount]`. */
export function parseJumpPage(raw: string, pageCount: number, current: number): number {
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed)) {
    return current;
  }
  return Math.min(Math.max(1, parsed), Math.max(1, pageCount));
}
