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
  /** The reviewers' verdicts and the review decision, as one key: what a submitted review moves. */
  reviews?: string;
  /** The review requests and the open threads count: what moves without a review (no live event for it). */
  asks?: string;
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
            activity.reviewers.filter((r) => r.state !== 'pending').map((r) => [r.login, r.state]),
            activity.reviewDecision ?? null,
          ]),
          asks: JSON.stringify([
            activity.reviewers.filter((r) => r.state === 'pending').map((r) => r.login),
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
 * The changes between two polls of a PR, as a live feed would have sent them. What GitHub Event
 * Streams sends nothing for is `activity`, which only polling sees: a new or dropped review
 * request, a thread resolved, or anything that moves only `updatedAt` (a conversation comment,
 * a reply in a thread, an edited description).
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
  // A push, a state change and a review move updatedAt themselves; checks and mergeability do
  // not, so updatedAt moving beside only those means something else happened too (a reply).
  const explained = changes.some((c) => c === 'head' || c === 'state' || c === 'review');
  if (moved('asks') || (!explained && before.updatedAt !== after.updatedAt)) changes.push('activity');
  return changes;
}
