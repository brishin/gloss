import type { PullChange } from '@gloss/protocol';
import { activityOf, graphqlPullState, type InboxNode } from './github.ts';

/**
 * What a poll of the inbox saw of one PR, in the terms GitHub Event Streams reports changes in,
 * so two polls compare into the same `PullChange`s a live feed sends. A field the poll could not
 * read (the details batch failed) is left out and never counts as a change.
 */
export interface PullSnapshot {
  updatedAt: string;
  state: string;
  head?: string;
  /** The reviewers' verdicts and requests, the review decision and the open threads, as one key. */
  reviews?: string;
  checks?: string;
  conflict?: boolean;
}

export function pullSnapshot(node: InboxNode): PullSnapshot {
  const read = node.additions !== undefined;
  const activity = read ? activityOf(node) : undefined;
  return {
    updatedAt: node.updatedAt,
    state: graphqlPullState(node),
    ...(node.headRefOid ? { head: node.headRefOid } : {}),
    ...(activity
      ? {
          reviews: JSON.stringify([
            activity.reviewers.map((reviewer) => [reviewer.login, reviewer.state]),
            activity.reviewDecision ?? null,
            activity.openThreads,
          ]),
          checks: activity.checks ?? 'none',
        }
      : {}),
    // GitHub answers UNKNOWN while it works mergeability out: not a change either way.
    ...(node.mergeable && node.mergeable !== 'UNKNOWN' ? { conflict: node.mergeable === 'CONFLICTING' } : {}),
  };
}

/**
 * The changes between two polls of a PR, as a live feed would have sent them. Activity that
 * moves only `updatedAt` (a conversation comment, a reply in a thread, an edited description) is
 * `activity`, which only polling sees: GitHub Event Streams sends nothing for it.
 */
export function pullChanges(before: PullSnapshot, after: PullSnapshot): PullChange[] {
  const moved = <K extends keyof PullSnapshot>(key: K) =>
    before[key] !== undefined && after[key] !== undefined && before[key] !== after[key];
  const changes: PullChange[] = [];
  if (moved('head')) changes.push('head');
  if (moved('state')) changes.push('state');
  if (moved('reviews')) changes.push('review');
  if (moved('checks')) changes.push('checks');
  if (moved('conflict')) changes.push('conflict');
  if (changes.length === 0 && before.updatedAt !== after.updatedAt) changes.push('activity');
  return changes;
}
