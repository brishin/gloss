import { describe, expect, it } from 'vitest';
import {
  activityOf,
  createInboxReader,
  githubPulls,
  graphqlArgs,
  type InboxJson,
  type InboxNode,
  inboxTours,
  type PullsJson,
  pullsQuery,
  refusalMessage,
  talkOf,
} from './github.ts';

describe('pullsQuery', () => {
  it('asks for every PR in one query, aliased by position, with names quoted', () => {
    const query = pullsQuery([
      { kind: 'github-pr', owner: 'o', repo: 'r', number: 1 },
      { kind: 'github-pr', owner: 'a"b', repo: 'r.js', number: 22 },
    ]);
    expect(query).toBe(
      'query { p0: repository(owner: "o", name: "r") { pullRequest(number: 1) { author { login } state isDraft isInMergeQueue } } ' +
        'p1: repository(owner: "a\\"b", name: "r.js") { pullRequest(number: 22) { author { login } state isDraft isInMergeQueue } } }',
    );
  });
});

describe('githubPulls', () => {
  it('splits a batch GitHub refuses until only the missing PR is left out', async () => {
    const refs = [1, 2, 3, 4, 5].map((number) => ({ kind: 'github-pr' as const, owner: 'o', repo: 'r', number }));
    let calls = 0;
    const pulls = await githubPulls(refs, undefined, async (text) => {
      calls++;
      const numbers = [...text.matchAll(/number: (\d+)/g)].map((match) => Number(match[1]));
      if (numbers.includes(3)) {
        throw new Error('Could not resolve to a PullRequest');
      }
      return {
        data: Object.fromEntries(
          numbers.map((n, i) => [
            `p${i}`,
            {
              pullRequest: {
                author: { login: `u${n}` },
                state: n === 5 ? 'MERGED' : 'OPEN',
                isDraft: n === 2,
                isInMergeQueue: n === 4,
              },
            },
          ]),
        ),
      } satisfies PullsJson;
    });
    expect([...pulls]).toEqual([
      ['github:o/r#1', { author: 'u1', state: 'open' }],
      ['github:o/r#2', { author: 'u2', state: 'draft' }],
      ['github:o/r#4', { author: 'u4', state: 'queued' }],
      ['github:o/r#5', { author: 'u5', state: 'merged' }],
    ]);
    expect(calls).toBe(5);
  });
});

describe('inboxTours', () => {
  const node = (number: number, base: string, head: string, repo = 'r') => ({
    number,
    title: `#${number}`,
    state: 'OPEN' as const,
    isDraft: number === 3,
    isInMergeQueue: false,
    updatedAt: '2026-11-02T00:00:00Z',
    author: { login: 'me' },
    baseRefName: base,
    headRefName: head,
    repository: { owner: { login: 'o' }, name: repo },
  });

  it('chains PRs on each other into one stack, bottom first, and leaves the rest alone', () => {
    const tours = inboxTours([
      node(3, 'b', 'c'),
      node(9, 'main', 'x'),
      node(1, 'main', 'a'),
      node(2, 'a', 'b'),
      node(4, 'a', 'b', 'other'),
    ]);
    expect(tours.map((tour) => [tour.title, tour.state, tour.stack?.members.map((m) => m.number)])).toEqual([
      ['#3', 'draft', [1, 2, 3]],
      ['#9', 'open', undefined],
      ['#1', 'open', [1, 2, 3]],
      ['#2', 'open', [1, 2, 3]],
      ['#4', 'open', undefined],
    ]);
    expect(tours[0]!.stack?.base).toBe('main');
  });

  it('stops at a cycle of branches', () => {
    expect(inboxTours([node(1, 'b', 'a'), node(2, 'a', 'b')]).map((tour) => tour.stack?.members.length)).toEqual([
      2, 2,
    ]);
  });
});

describe('activityOf', () => {
  const bot = { __typename: 'Bot', login: 'devin-ai-integration' };
  const user = (login: string) => ({ __typename: 'User', login, avatarUrl: `https://a/${login}` });
  const pull: InboxNode = {
    id: 'PR_7',
    number: 7,
    title: 't',
    state: 'OPEN',
    isDraft: false,
    isInMergeQueue: false,
    updatedAt: '2026-11-24T10:00:00Z',
    author: { login: 'ana' },
    baseRefName: 'main',
    headRefName: 'x',
    repository: { owner: { login: 'o' }, name: 'r' },
    additions: 120,
    deletions: 30,
    reviewDecision: null,
    commits: {
      nodes: [{ commit: { statusCheckRollup: { state: 'FAILURE' } } }],
    },
    latestReviews: {
      nodes: [
        { author: bot, state: 'COMMENTED', submittedAt: '2026-11-24T08:00:00Z' },
        { author: user('me'), state: 'APPROVED', submittedAt: '2026-11-24T08:30:00Z' },
      ],
    },
    latestOpinionatedReviews: { nodes: [{ author: user('me'), state: 'APPROVED' }] },
    reviewRequests: {
      nodes: [{ requestedReviewer: user('li') }, { requestedReviewer: { __typename: 'Bot', login: 'copilot' } }],
    },
    reviewThreads: { nodes: [{ isResolved: false }, { isResolved: true }] },
  };

  it('leaves bots out of the reviewers and keeps the viewer review time', () => {
    expect(activityOf(pull, 'me', { people: 3, bots: 3 })).toEqual({
      additions: 120,
      deletions: 30,
      checks: 'failing',
      updatedAt: '2026-11-24T10:00:00Z',
      reviewers: [
        { login: 'me', state: 'approved', avatar: 'https://a/me' },
        { login: 'li', state: 'pending', avatar: 'https://a/li' },
      ],
      reviewDecision: 'approved',
      openThreads: 1,
      comments: { people: 3, bots: 3 },
      viewerReviewedAt: '2026-11-24T08:30:00Z',
    });
  });

  it('keeps a change request when its reviewer is asked again', () => {
    const asked: InboxNode = {
      ...pull,
      latestReviews: { nodes: [{ author: user('ana'), state: 'APPROVED', submittedAt: null }] },
      latestOpinionatedReviews: {
        nodes: [
          { author: user('ana'), state: 'APPROVED' },
          { author: user('li'), state: 'CHANGES_REQUESTED' },
        ],
      },
    };
    expect(activityOf(asked, 'me').reviewDecision).toBe('changes');
  });

  it('reads an old inbox answer without the new fields', () => {
    const bare: InboxNode = {
      number: pull.number,
      title: pull.title,
      state: pull.state,
      isDraft: pull.isDraft,
      isInMergeQueue: pull.isInMergeQueue,
      updatedAt: pull.updatedAt,
      author: pull.author,
      baseRefName: pull.baseRefName,
      headRefName: pull.headRefName,
      repository: pull.repository,
    };
    expect(activityOf(bare)).toEqual({
      additions: 0,
      deletions: 0,
      updatedAt: pull.updatedAt,
      reviewers: [],
      openThreads: 0,
    });
  });

  it('counts talk from people and bots; an empty review note is not talk', () => {
    expect(
      talkOf({
        id: 'PR_7',
        comments: { nodes: [{ author: bot }, { author: user('ana') }] },
        reviews: {
          nodes: [
            { author: bot, body: 'Summary' },
            { author: user('me'), body: ' ' },
          ],
        },
        reviewThreads: {
          nodes: [
            { comments: { nodes: [{ author: bot }, { author: user('ana') }] } },
            { comments: { nodes: [{ author: null }] } },
          ],
        },
      }),
    ).toEqual({ people: 3, bots: 3 });
  });

  it('reads details every time and talk only for PRs that changed', async () => {
    let updatedAt = pull.updatedAt;
    let failDetails = false;
    const { number, title, state, isDraft, isInMergeQueue, author, baseRefName, headRefName, repository } = pull;
    const thin: InboxNode = {
      id: pull.id,
      number,
      title,
      state,
      isDraft,
      isInMergeQueue,
      updatedAt,
      author,
      baseRefName,
      headRefName,
      repository,
    };
    const asked: string[][] = [];
    const detailed: string[][] = [];
    const read = createInboxReader({
      inbox: async () =>
        ({
          data: {
            viewer: { login: 'me' },
            review: { nodes: [] },
            reviewed: { nodes: [{ ...thin, updatedAt }] },
            authored: {
              nodes: [
                { ...thin, id: 'PR_8', number: 8, author: { login: 'me' }, assignees: { nodes: [{ login: 'me' }] } },
                { ...thin, id: 'PR_9', number: 9, author: { login: 'me' }, assignees: { nodes: [{ login: 'li' }] } },
              ],
            },
          },
        }) satisfies InboxJson,
      details: async (ids) => {
        detailed.push([...ids]);
        if (failDetails) throw new Error('502');
        return ids.map((id) => ({ id, additions: 5, deletions: 1 }));
      },
      talk: async (ids) => {
        asked.push([...ids]);
        return ids.map((id) => ({ id, comments: { nodes: [{ author: user('ana') }] } }));
      },
    });
    const first = await read();
    await read();
    updatedAt = '2026-11-25T00:00:00Z';
    await read();
    expect(asked).toEqual([['PR_7', 'PR_8', 'PR_9'], ['PR_7']]);
    expect(detailed).toEqual([
      ['PR_7', 'PR_8', 'PR_9'],
      ['PR_7', 'PR_8', 'PR_9'],
      ['PR_7', 'PR_8', 'PR_9'],
    ]);
    expect(first.reviewed[0]!.activity).toMatchObject({ additions: 5, comments: { people: 1, bots: 0 } });
    // Only the viewer's own PRs assigned to them are followed by the background tours.
    expect(first.assigned.map((tour) => (tour.ref as { number: number }).number)).toEqual([8]);
    failDetails = true;
    const failed = await read();
    expect(failed.authored[0]!.activity).toBeUndefined();
  });
});

describe('graphqlArgs', () => {
  it('sends strings as -f, numbers as -F, and leaves out undefined', () => {
    expect(graphqlArgs('query { x }', { owner: 'o', number: 7, after: undefined })).toEqual([
      'graphql',
      '-f',
      'query=query { x }',
      '-f',
      'owner=o',
      '-F',
      'number=7',
    ]);
  });
});

describe('refusalMessage', () => {
  it("drops gh's prefixes, GraphQL's too, on every line", () => {
    expect(refusalMessage('gh: Can not approve your own pull request (HTTP 422)\n')).toBe(
      'Can not approve your own pull request (HTTP 422)',
    );
    expect(refusalMessage('GraphQL: Pull request is not mergeable (mergePullRequest)')).toBe(
      'Pull request is not mergeable (mergePullRequest)',
    );
    expect(refusalMessage('GraphQL: Thread is locked (addPullRequestReviewThreadReply)\nGraphQL: Second')).toBe(
      'Thread is locked (addPullRequestReviewThreadReply)\nSecond',
    );
  });
});
