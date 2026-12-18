/**
 * One tick in a checklist that offers a select-all row.
 *
 * `null` is "every name is in force", which is what the row shows as ticked
 * while nothing is narrowed; an empty list is "none of them", the state the
 * same row's second click leaves behind. The two are different answers, so the
 * empty list cannot double as "no narrowing" here.
 *
 * Unticking one name from the whole list leaves the rest ticked: the click is
 * about that row, not about the list. From a narrowed set the ticks behave as
 * they read — one more joins it, one already there leaves it — and a set that
 * grew back to every name folds into `null` again rather than becoming a list
 * that quietly excludes whatever arrives next.
 */
export function toggleChoice<T>(all: T[], chosen: T[] | null, value: T): T[] | null {
  if (chosen === null) {
    return all.filter((entry) => entry !== value);
  }
  const next = chosen.includes(value)
    ? chosen.filter((entry) => entry !== value)
    : [...chosen, value];
  return all.length > 0 && all.every((entry) => next.includes(entry)) ? null : next;
}
