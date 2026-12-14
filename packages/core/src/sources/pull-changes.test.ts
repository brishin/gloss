import { describe, expect, test } from 'vitest';
import type { InboxNode } from './github.ts';
import { pullChanges, type PullSnapshot, pullSnapshot } from './pull-changes.ts';

const base: PullSnapshot = {
  updatedAt: 't1',
  state: 'open',
  head: 'a',
  reviews: 'r1',
  asks: 'a1',
  checks: 'pending',
  conflict: false,
};

describe('pullChanges', () => {
  test.each([
    ['nothing moved', {}, []],
    ['a push (updatedAt moves with it)', { head: 'b', updatedAt: 't2' }, ['head']],
    ['merged', { state: 'merged', updatedAt: 't2' }, ['state']],
    ['a review', { reviews: 'r2', updatedAt: 't2' }, ['review']],
    ['checks finished, which does not move updatedAt', { checks: 'passing' }, ['checks']],
    ['a conflict found', { conflict: true }, ['conflict']],
    ['a push that also restarts checks', { head: 'b', checks: 'none', updatedAt: 't2' }, ['head', 'checks']],
    ['checks finished and a thread reply in one poll', { checks: 'passing', updatedAt: 't2' }, ['checks', 'activity']],
    ['a conflict found and a comment in one poll', { conflict: true, updatedAt: 't2' }, ['conflict', 'activity']],
    ['only updatedAt: a comment or a thread reply', { updatedAt: 't2' }, ['activity']],
    [
      'a review request or a resolved thread, which no live event reports',
      { asks: 'a2', updatedAt: 't2' },
      ['activity'],
    ],
    ['a review that also resolves a thread', { reviews: 'r2', asks: 'a2', updatedAt: 't2' }, ['review', 'activity']],
  ] as const)('%s', (_, after, expected) => {
    expect(pullChanges(base, { ...base, ...after })).toEqual(expected);
  });

  test('a field one read could not see (its details batch failed) is no change', () => {
    const { head: _, reviews: __, asks: _a, checks: ___, conflict: ____, ...thin } = base;
    expect(pullChanges(base, thin)).toEqual([]);
    expect(pullChanges(thin, { ...base, updatedAt: 't2' })).toEqual(['activity']);
  });
});

describe('pullSnapshot', () => {
  const node = {
    number: 1,
    title: 'x',
    state: 'OPEN',
    isDraft: false,
    isInMergeQueue: false,
    updatedAt: 't1',
    author: { login: 'me' },
    baseRefName: 'main',
    headRefName: 'b',
    repository: { owner: { login: 'o' }, name: 'r' },
  } as InboxNode;

  test('takes the head, checks, reviews and conflict from the details read', () => {
    const snapshot = pullSnapshot({
      ...node,
      additions: 1,
      deletions: 0,
      headRefOid: 'abc',
      mergeable: 'CONFLICTING',
      commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }] },
    });
    expect(snapshot).toMatchObject({ updatedAt: 't1', state: 'open', head: 'abc', checks: 'passing', conflict: true });
    expect(snapshot.reviews).toBeDefined();
  });

  test('leaves out what it could not read, and an UNKNOWN mergeability', () => {
    expect(pullSnapshot({ ...node, mergeable: 'UNKNOWN' })).toEqual({ updatedAt: 't1', state: 'open' });
  });
});
