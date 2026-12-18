//! How the three choices read once they are made.
//!
//! The settings panel and the rail's filter draw the same three lists, so a
//! narrowed set has to read the same words at both: one holds the subscription
//! and the other holds the view, and neither should sound different from the
//! other while doing it.

import type { TFunction } from 'i18next';

import { NOTIFY_SOURCES, type NotifySource } from '../lib/keyspaceNotify';

/** The sides kept: both, the one that is left, or none in a filtered view. */
export function scopeLabel(t: TFunction, sources: NotifySource[]): string {
  if (sources.length === 0) {
    return t('notify.none');
  }
  if (sources.length === NOTIFY_SOURCES.length) {
    return t('notify.scopeBoth');
  }
  return sources.includes('keyspace')
    ? t('notify.source.keyspace')
    : t('notify.source.keyevent');
}

/** The databases kept: every one, none, or how many. */
export function dbLabel(t: TFunction, dbs: number[] | null): string {
  if (dbs === null) {
    return t('notify.allDbs');
  }
  return dbs.length === 0 ? t('notify.none') : t('notify.dbCount', { n: dbs.length });
}

/** The events kept: every one, none, or how many. */
export function eventLabel(t: TFunction, picked: string[] | null): string {
  if (picked === null) {
    return t('notify.allEvents');
  }
  return picked.length === 0 ? t('notify.none') : t('notify.eventCount', { n: picked.length });
}
