import type {
  FileStatus,
  PullActivity,
  PullState,
  RecentTour,
  ResolvedAsset,
  StackMember,
  GithubRef,
} from '@gloss/protocol';
import { isGithubAssetUrl, serializeRef } from '@gloss/protocol';
import { CommandError, run } from './exec.ts';
import { isGenerated, parseGitattributes } from './gitattributes.ts';
import { reviewDecisionOf, reviewersOf } from './github-stack.ts';
import { assignIds, countChanges, parseHunks, parsePatch, type ParsedFile } from './patch-parser.ts';
import type { DiffSource, FetchedDiff } from './types.ts';

interface PullJson {
  title: string;
  body: string | null;
  html_url: string;
  user: { login: string } | null;
  base: { ref: string; sha: string };
  head: { ref: string; sha: string };
}

interface PullFileJson {
  filename: string;
  previous_filename?: string;
  status: string;
  additions: number;
  deletions: number;
  patch?: string;
}

interface CommitJson {
  sha: string;
  commit: { message: string };
}

/** Calls the GitHub API through the user's `gh` login, so gloss never handles a token itself. */
export async function gh(args: string[], signal?: AbortSignal, input?: string): Promise<string> {
  try {
    return await run('gh', ['api', ...args], { signal, input });
  } catch (error) {
    if (error instanceof CommandError && /auth login|not logged/i.test(error.stderr)) {
      throw new Error('The GitHub CLI is not signed in. Run `gh auth login`, then try again.', { cause: error });
    }
    throw error;
  }
}

export async function ghJson<T>(args: string[], signal?: AbortSignal): Promise<T> {
  return JSON.parse(await gh(args, signal)) as T;
}

/**
 * The `gh api` arguments for a GraphQL query: strings as `-f`, numbers as `-F` (so GitHub reads
 * an `Int`). A variable left undefined is not sent. A variable cannot be called `query`:
 * `gh api graphql` keeps that name for the query text itself.
 */
export function graphqlArgs(query: string, vars: Record<string, string | number | undefined> = {}): string[] {
  return [
    'graphql',
    '-f',
    `query=${query}`,
    ...Object.entries(vars).flatMap(([key, value]) =>
      value === undefined ? [] : [typeof value === 'number' ? '-F' : '-f', `${key}=${value}`],
    ),
  ];
}

/** GitHub's words from a failed `gh api` call, without the `gh: ` and `GraphQL: ` prefixes gh adds to each line. */
export function refusalMessage(stderr: string): string {
  return stderr.trim().replace(/^(?:gh: )?(?:GraphQL: )?/gm, '');
}

/**
 * `gh` for a change made as the user's `gh` login (a review, a merge, a reply). GitHub's refusal
 * (say, approving your own PR, or a newer head) becomes the error message, so the page can show it.
 */
export async function ghAct(args: string[], signal?: AbortSignal, input?: string): Promise<string> {
  try {
    return await gh(args, signal, input);
  } catch (error) {
    if (error instanceof CommandError && error.stderr.trim()) {
      throw new Error(refusalMessage(error.stderr), { cause: error });
    }
    throw error;
  }
}

export async function ghPaginated<T>(path: string, signal?: AbortSignal): Promise<T[]> {
  const pages = await ghJson<T[][]>(['--paginate', '--slurp', path], signal);
  return pages.flat();
}

const STATUS: Record<string, FileStatus> = {
  added: 'added',
  removed: 'removed',
  modified: 'modified',
  changed: 'modified',
  renamed: 'renamed',
  copied: 'copied',
};

/** The files API caps a patch per file and omits huge ones; used when the whole-diff endpoint refuses (too large). */
async function filesFromApi(base: string, signal?: AbortSignal): Promise<ParsedFile[]> {
  const files = await ghPaginated<PullFileJson>(`${base}/files?per_page=100`, signal);
  return files.map((file) => {
    const hunks = file.patch ? parseHunks(file.patch.split('\n')) : [];
    const counts = countChanges(hunks);
    return {
      path: file.filename,
      previousPath: file.previous_filename,
      status: STATUS[file.status] ?? 'modified',
      additions: file.additions,
      deletions: file.deletions,
      isBinary: !file.patch && file.additions + file.deletions === 0,
      truncated:
        !file.patch && file.additions + file.deletions > 0
          ? true
          : counts.additions + counts.deletions < file.additions + file.deletions,
      hunks,
    };
  });
}

async function gitattributesAt(owner: string, repo: string, sha: string, signal?: AbortSignal) {
  try {
    const content = await ghJson<{ content: string; encoding: string }>(
      [`repos/${owner}/${repo}/contents/.gitattributes?ref=${sha}`],
      signal,
    );
    return parseGitattributes(Buffer.from(content.content, 'base64').toString('utf8'));
  } catch {
    return [];
  }
}

export function createGithubSource(ref: GithubRef): DiffSource {
  const base = `repos/${ref.owner}/${ref.repo}/pulls/${ref.number}`;
  return {
    ref,
    async fingerprint(signal) {
      return (await gh([base, '--jq', '.head.sha'], signal)).trim();
    },
    async fetch(signal): Promise<FetchedDiff> {
      const [pull, commits] = await Promise.all([
        ghJson<PullJson>([base], signal),
        ghPaginated<CommitJson>(`${base}/commits?per_page=100`, signal),
      ]);
      let parsed: ParsedFile[];
      try {
        parsed = parsePatch(await gh(['-H', 'Accept: application/vnd.github.v3.diff', base], signal));
      } catch (error) {
        if (signal?.aborted) {
          throw error;
        }
        parsed = await filesFromApi(base, signal);
      }
      const rules = await gitattributesAt(ref.owner, ref.repo, pull.head.sha, signal);
      const files = assignIds(parsed).map((file) =>
        isGenerated(rules, file.path) ? { ...file, generated: 'gitattributes' as const } : file,
      );
      return {
        meta: {
          title: pull.title,
          description: pull.body ?? undefined,
          url: pull.html_url,
          author: pull.user?.login,
          baseRef: pull.base.ref,
          headRef: pull.head.ref,
          baseSha: pull.base.sha,
          headSha: pull.head.sha,
          commits: commits.map((commit) => ({ sha: commit.sha, subject: commit.commit.message.split('\n')[0] ?? '' })),
        },
        files,
      };
    },
  };
}

/**
 * Resolves a PR body attachment to GitHub's short-lived signed URL (about five minutes),
 * so the page can show images and videos from private repos. GitHub only accepts a token
 * here, not `gh api`, so this reads the `gh` token for the one request and keeps nothing.
 * Returns undefined when GitHub does not redirect (unknown asset, or no access).
 */
export async function resolveGithubAsset(url: string, signal?: AbortSignal): Promise<ResolvedAsset | undefined> {
  if (!isGithubAssetUrl(url)) {
    return undefined;
  }
  const token = (await run('gh', ['auth', 'token', '--hostname', 'github.com'], { signal })).trim();
  const response = await fetch(url, { headers: { Authorization: `token ${token}` }, redirect: 'manual', signal });
  const location = response.headers.get('location');
  if (response.status < 300 || response.status >= 400 || !location) {
    return undefined;
  }
  return { url: location, contentType: new URL(location).searchParams.get('response-content-type') ?? undefined };
}

/** PRs per GraphQL query; well under GitHub's node limits. */
const PULLS_PER_QUERY = 50;

/** GitHub's flags as one state. A merged PR is closed too, so merged wins over closed. */
export function pullState(pull: { open: boolean; merged: boolean; draft?: boolean; queued?: boolean }): PullState {
  if (!pull.open) {
    return pull.merged ? 'merged' : 'closed';
  }
  return pull.queued ? 'queued' : pull.draft ? 'draft' : 'open';
}

/** The state of a PR as GraphQL gives it. */
export const graphqlPullState = (pull: {
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  isDraft: boolean;
  isInMergeQueue?: boolean;
}): PullState =>
  pullState({
    open: pull.state === 'OPEN',
    merged: pull.state === 'MERGED',
    draft: pull.isDraft,
    queued: pull.isInMergeQueue,
  });

/** A PR's author and current state, as the side rail shows them. */
export interface PullSummary {
  author?: string;
  state: PullState;
}

/** One GraphQL query that asks for each PR's author and state, aliased `p0`, `p1`, … in `refs` order. */
export function pullsQuery(refs: readonly GithubRef[]): string {
  // JSON string literals are valid GraphQL string literals, so owner and repo names stay quoted.
  const fields = refs.map(
    (ref, index) =>
      `p${index}: repository(owner: ${JSON.stringify(ref.owner)}, name: ${JSON.stringify(ref.repo)}) { pullRequest(number: ${ref.number}) { author { login } state isDraft isInMergeQueue } }`,
  );
  return `query { ${fields.join(' ')} }`;
}

export type PullsJson = {
  data: Record<
    string,
    {
      pullRequest: {
        author: { login: string } | null;
        state: 'OPEN' | 'CLOSED' | 'MERGED';
        isDraft: boolean;
        isInMergeQueue: boolean;
      } | null;
    } | null
  >;
};

/**
 * Each PR's author and state, keyed by `serializeRef`, in one `gh` call per 50 PRs instead of
 * one REST call each. GitHub fails a whole query when one PR in it is gone or out of reach, so
 * a failed batch is split in half and retried, until the PRs it cannot see are left out alone.
 */
export async function githubPulls(
  refs: readonly GithubRef[],
  signal?: AbortSignal,
  query: (text: string) => Promise<PullsJson> = (text) => ghJson(graphqlArgs(text), signal),
): Promise<Map<string, PullSummary>> {
  const pulls = new Map<string, PullSummary>();
  const lookup = async (batch: readonly GithubRef[]): Promise<void> => {
    let json: PullsJson;
    try {
      json = await query(pullsQuery(batch));
    } catch (error) {
      if (signal?.aborted) {
        throw error;
      }
      if (batch.length === 1) {
        return;
      }
      const half = Math.ceil(batch.length / 2);
      await lookup(batch.slice(0, half));
      await lookup(batch.slice(half));
      return;
    }
    batch.forEach((ref, index) => {
      const pull = json.data?.[`p${index}`]?.pullRequest;
      if (pull) {
        const state = graphqlPullState(pull);
        pulls.set(serializeRef(ref), { ...(pull.author?.login ? { author: pull.author.login } : {}), state });
      }
    });
  };
  for (let start = 0; start < refs.length; start += PULLS_PER_QUERY) {
    await lookup(refs.slice(start, start + PULLS_PER_QUERY));
  }
  return pulls;
}

/** The `gh` login: whose PRs are "mine". */
export async function githubViewer(signal?: AbortSignal): Promise<string> {
  return (await gh(['user', '--jq', '.login'], signal)).trim();
}

// Limits sized from a busy repo (200 recent PRs, 2026-11-24):
// up to 87 open PRs in one list; per PR at most 4 latest reviews, 2 requests, 12 threads,
// 15 reviews, 6 comments, 6 comments in one thread. Each per-PR limit is about twice the largest
// seen: GitHub's rate-limit cost and time grow with each nested `first`.

/** Open PRs per inbox list; the side rail shows them all. */
const INBOX_LIMIT = 100;

/** How many PRs one details or talk query reads. */
const NODE_BATCH = 25;

const AVATAR = 'avatarUrl(size: 40)';

/** What a search gives of each PR: enough for a row and its stack. */
const INBOX_FIELDS = `nodes { ... on PullRequest {
  id number title state isDraft isInMergeQueue updatedAt author { login } baseRefName headRefName
  repository { owner { login } name }
} }`;

/** The authored search also reads who is assigned, for the background tours (`Inbox.assigned`). */
const AUTHORED_FIELDS = INBOX_FIELDS.replace('repository {', 'assignees(first: 10) { nodes { login } } repository {');

/**
 * What the dashboard shows of some PRs, by node id. Kept out of the searches: with these fields,
 * three lists of up to 100 PRs pass GitHub's 10 s limit, while batches of 25 by id take about 1.5 s.
 */
export const detailsQuery = (ids: readonly string[]) => `query {
  nodes(ids: ${JSON.stringify(ids)}) { ... on PullRequest {
    id additions deletions reviewDecision
    commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
    latestReviews(first: 10) { nodes { author { __typename login ${AVATAR} } state submittedAt } }
    latestOpinionatedReviews(first: 10) { nodes { author { __typename login } state } }
    reviewRequests(first: 10) { nodes { requestedReviewer {
      __typename
      ... on User { login ${AVATAR} }
      ... on Bot { login ${AVATAR} }
      ... on Mannequin { login ${AVATAR} }
      ... on Team { combinedSlug }
    } } }
    reviewThreads(first: 30) { nodes { isResolved } }
  } }
}`;

/**
 * Who said what on some PRs, by node id. Kept apart from the details: a thread's comments are a
 * connection per thread, which costs GitHub's rate limit far more, so they are read only for PRs
 * that changed since the last read.
 */
export const talkQuery = (ids: readonly string[]) => `query {
  nodes(ids: ${JSON.stringify(ids)}) { ... on PullRequest {
    id
    comments(first: 30) { nodes { author { __typename } } }
    reviews(first: 30) { nodes { author { __typename } body } }
    reviewThreads(first: 30) { nodes { comments(first: 10) { nodes { author { __typename } } } } }
  } }
}`;

/**
 * One GraphQL query for the open PRs that ask for the viewer's review, the open PRs by others
 * they have already reviewed (GitHub drops the review request once they review, so a push after
 * it is only found here), and the open PRs they wrote, with who is assigned to them (no extra
 * search or request). `detailsQuery` adds what the dashboard shows.
 */
export const INBOX_QUERY = `query {
  viewer { login }
  review: search(query: "is:pr is:open archived:false review-requested:@me sort:updated-desc", type: ISSUE, first: ${INBOX_LIMIT}) { ${INBOX_FIELDS} }
  reviewed: search(query: "is:pr is:open archived:false reviewed-by:@me -author:@me sort:updated-desc", type: ISSUE, first: ${INBOX_LIMIT}) { ${INBOX_FIELDS} }
  authored: search(query: "is:pr is:open archived:false author:@me sort:updated-desc", type: ISSUE, first: ${INBOX_LIMIT}) { ${AUTHORED_FIELDS} }
}`;

/** An author as the inbox reads it; `Bot` covers GitHub Apps such as review bots. */
interface InboxAuthor {
  __typename?: string;
  login?: string;
  avatarUrl?: string;
}

export interface InboxNode {
  id?: string;
  number: number;
  title: string;
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  isDraft: boolean;
  isInMergeQueue: boolean;
  updatedAt: string;
  author: { login: string } | null;
  baseRefName: string;
  headRefName: string;
  repository: { owner: { login: string }; name: string };
  /** Only the authored search reads it. */
  assignees?: { nodes: { login: string }[] } | null;
  additions?: number;
  deletions?: number;
  reviewDecision?: 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | null;
  commits?: {
    nodes: { commit: { statusCheckRollup: { state: string } | null } }[];
  } | null;
  latestReviews?: {
    nodes: {
      author: InboxAuthor | null;
      state: 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED' | 'DISMISSED' | 'PENDING';
      submittedAt: string | null;
    }[];
  } | null;
  latestOpinionatedReviews?: {
    nodes: {
      author: InboxAuthor | null;
      state: 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED' | 'DISMISSED' | 'PENDING';
    }[];
  } | null;
  reviewRequests?: { nodes: { requestedReviewer: (InboxAuthor & { combinedSlug?: string }) | null }[] } | null;
  reviewThreads?: { nodes: { isResolved: boolean }[] } | null;
}

/** A PR's talk as `talkQuery` reads it. */
export interface TalkNode {
  id: string;
  comments?: { nodes: { author: InboxAuthor | null }[] } | null;
  reviews?: { nodes: { author: InboxAuthor | null; body: string }[] } | null;
  reviewThreads?: { nodes: { comments: { nodes: { author: InboxAuthor | null }[] } | null }[] } | null;
}

/** Comments, line comments and review notes, from people and from bots; a review counts only when it says something. */
export function talkOf(node: TalkNode): { people: number; bots: number } {
  const talk = [
    ...(node.comments?.nodes ?? []),
    ...(node.reviews?.nodes ?? []).filter((review) => review.body.trim() !== ''),
    ...(node.reviewThreads?.nodes ?? []).flatMap((thread) => thread.comments?.nodes ?? []),
  ];
  const bots = talk.filter((each) => isBot(each.author)).length;
  return { people: talk.length - bots, bots };
}

export type InboxJson = {
  data: {
    viewer?: { login: string };
    review: { nodes: InboxNode[] };
    reviewed: { nodes: InboxNode[] };
    authored: { nodes: InboxNode[] };
  };
};

/** The viewer's open PRs and the open PRs by others waiting on, or already given, their review, newest first, each in its stack. */
export interface Inbox {
  reviewRequested: RecentTour[];
  /** Open PRs by others the viewer has reviewed, whether or not they ask again. */
  reviewed: RecentTour[];
  authored: RecentTour[];
  /** The viewer's open PRs that are also assigned to them, as in `authored`. */
  assigned: RecentTour[];
}

/** Review bots (Devin, Cursor, Codex, ...) are GitHub Apps: GraphQL types their author `Bot`. */
const isBot = (author: InboxAuthor | null | undefined) => author?.__typename === 'Bot';

const CHECKS: Record<string, PullActivity['checks']> = {
  SUCCESS: 'passing',
  FAILURE: 'failing',
  ERROR: 'failing',
  PENDING: 'pending',
  EXPECTED: 'pending',
};

/** What the dashboard shows of a PR. Bots are left out of the reviewers; `comments` comes from `talkOf`. */
export function activityOf(
  node: InboxNode,
  viewer?: string,
  comments?: { people: number; bots: number },
): PullActivity {
  const head = node.commits?.nodes.at(-1)?.commit;
  const reviews = (node.latestReviews?.nodes ?? []).filter((review) => !isBot(review.author));
  const requests = (node.reviewRequests?.nodes ?? []).filter((request) => !isBot(request.requestedReviewer));
  const reviewers = reviewersOf(
    reviews.map((review) => ({
      author: review.author?.login ? { login: review.author.login, avatarUrl: review.author.avatarUrl } : null,
      state: review.state,
    })),
    requests.map((request) => ({ requestedReviewer: request.requestedReviewer })),
    node.author?.login,
  );
  const viewerReview =
    viewer && node.author?.login !== viewer ? reviews.find((review) => review.author?.login === viewer) : undefined;
  const viewerReviewedAt = viewerReview?.submittedAt ?? undefined;
  // Without repo rules, each reviewer's latest approval or change request decides, as in `githubStackLookup`:
  // the display reviewers lose a verdict to a later comment or a new request.
  const verdicts = (node.latestOpinionatedReviews?.nodes ?? [])
    .filter((review) => !isBot(review.author))
    .map((review) => ({ author: review.author?.login ? { login: review.author.login } : null, state: review.state }));
  const reviewDecision = reviewDecisionOf(node.reviewDecision, reviewersOf(verdicts, [], node.author?.login));
  const checks = head?.statusCheckRollup ? CHECKS[head.statusCheckRollup.state] : undefined;
  return {
    additions: node.additions ?? 0,
    deletions: node.deletions ?? 0,
    ...(checks ? { checks } : {}),
    updatedAt: node.updatedAt,
    reviewers,
    ...(reviewDecision ? { reviewDecision } : {}),
    openThreads: (node.reviewThreads?.nodes ?? []).filter((thread) => !thread.isResolved).length,
    ...(comments ? { comments } : {}),
    ...(viewerReviewedAt ? { viewerReviewedAt } : {}),
  };
}

/**
 * PRs from a search as rows, newest first. PRs in one repo whose base branch is another's
 * head branch chain into a stack (bottom first), so a stack of open PRs shows as one, without
 * walking it on GitHub.
 */
export function inboxTours(
  nodes: readonly InboxNode[],
  viewer?: string,
  talk: ReadonlyMap<string, { people: number; bots: number }> = new Map(),
): RecentTour[] {
  const pulls = nodes.filter((node) => node.number !== undefined && node.repository);
  const repoOf = (node: InboxNode) => `${node.repository.owner.login}/${node.repository.name}`.toLowerCase();
  const byHead = new Map(pulls.map((node) => [`${repoOf(node)}:${node.headRefName}`, node]));
  const above = new Map(pulls.map((node) => [`${repoOf(node)}:${node.baseRefName}`, node]));
  const member = (node: InboxNode): StackMember => ({
    number: node.number,
    title: node.title,
    state: graphqlPullState(node),
    ...(node.author?.login ? { author: node.author.login } : {}),
    baseRef: node.baseRefName,
    headRef: node.headRefName,
    // Without details (their read failed) a PR has no activity rather than made-up zeros.
    ...(node.additions !== undefined
      ? { activity: activityOf(node, viewer, node.id ? talk.get(node.id) : undefined) }
      : {}),
  });
  return pulls.map((node) => {
    // Walk down to the bottom, then up to the top; `seen` stops a cycle of branches.
    const seen = new Set([node]);
    let bottom = node;
    for (let below = byHead.get(`${repoOf(bottom)}:${bottom.baseRefName}`); below && !seen.has(below);) {
      seen.add(below);
      bottom = below;
      below = byHead.get(`${repoOf(bottom)}:${bottom.baseRefName}`);
    }
    const chain = [bottom];
    for (let next = above.get(`${repoOf(bottom)}:${bottom.headRefName}`); next && !chain.includes(next);) {
      chain.push(next);
      next = above.get(`${repoOf(next)}:${next.headRefName}`);
    }
    const ref: GithubRef = {
      kind: 'github-pr',
      owner: node.repository.owner.login,
      repo: node.repository.name,
      number: node.number,
    };
    const own = member(node);
    return {
      ref,
      title: node.title,
      ...(own.author ? { author: own.author } : {}),
      state: own.state,
      updatedAt: node.updatedAt,
      ...(own.activity ? { activity: own.activity } : {}),
      ...(chain.length > 1
        ? { stack: { owner: ref.owner, repo: ref.repo, base: bottom.baseRefName, members: chain.map(member) } }
        : {}),
    };
  });
}

/** A PR's details as `detailsQuery` reads them. */
export type DetailsNode = Omit<
  InboxNode,
  | 'number'
  | 'title'
  | 'state'
  | 'isDraft'
  | 'isInMergeQueue'
  | 'updatedAt'
  | 'author'
  | 'baseRefName'
  | 'headRefName'
  | 'repository'
> & { id: string };

const batches = <T>(items: readonly T[]) =>
  Array.from({ length: Math.ceil(items.length / NODE_BATCH) }, (_, index) =>
    items.slice(index * NODE_BATCH, (index + 1) * NODE_BATCH),
  );

const readNodes = async <T>(query: string, signal?: AbortSignal) =>
  (await ghJson<{ data: { nodes: (T | null)[] } }>(graphqlArgs(query), signal)).data.nodes.filter(
    (node): node is T => !!node,
  );

/**
 * Reads the viewer's inbox: the searches, then each PR's details in batches, all at once. Each
 * PR's talk is kept by node id and `updatedAt` (a new comment moves it), so after the first read
 * only PRs that changed are asked for again. Details are read every time: checks finish without
 * moving `updatedAt`. A failed batch leaves those PRs without activity or counts rather than
 * failing the inbox.
 */
export function createInboxReader(
  run: {
    inbox: (signal?: AbortSignal) => Promise<InboxJson>;
    details: (ids: readonly string[], signal?: AbortSignal) => Promise<DetailsNode[]>;
    talk: (ids: readonly string[], signal?: AbortSignal) => Promise<TalkNode[]>;
  } = {
    inbox: (signal) => ghJson(graphqlArgs(INBOX_QUERY), signal),
    details: (ids, signal) => readNodes<DetailsNode>(detailsQuery(ids), signal),
    talk: (ids, signal) => readNodes<TalkNode>(talkQuery(ids), signal),
  },
): (signal?: AbortSignal) => Promise<Inbox> {
  const kept = new Map<string, { updatedAt: string; talk: { people: number; bots: number } }>();
  return async (signal) => {
    const { data } = await run.inbox(signal);
    const viewer = data.viewer?.login;
    const nodes = [...data.review.nodes, ...data.reviewed.nodes, ...data.authored.nodes];
    const updatedAt = new Map(nodes.flatMap((node) => (node.id ? [[node.id, node.updatedAt] as const] : [])));
    const ids = [...updatedAt.keys()];
    const stale = ids.filter((id) => kept.get(id)?.updatedAt !== updatedAt.get(id));
    const [details, talkRead] = await Promise.all([
      Promise.all(batches(ids).map((batch) => run.details(batch, signal).catch(() => []))),
      Promise.all(batches(stale).map((batch) => run.talk(batch, signal).catch(() => []))),
    ]);
    for (const node of talkRead.flat()) {
      kept.set(node.id, { updatedAt: updatedAt.get(node.id) ?? '', talk: talkOf(node) });
    }
    const byId = new Map(details.flat().map((node) => [node.id, node]));
    const full = (list: readonly InboxNode[]) =>
      list.map((node) => (node.id && byId.get(node.id) ? { ...node, ...byId.get(node.id) } : node));
    const talk = new Map([...kept].map(([id, entry]) => [id, entry.talk]));
    const authored = inboxTours(full(data.authored.nodes), viewer, talk);
    const key = (owner: string, repo: string, number: number) => `${owner}/${repo}#${number}`.toLowerCase();
    const assigned = new Set(
      data.authored.nodes
        .filter((node) => !!viewer && !!node.assignees?.nodes.some((each) => each.login === viewer))
        .map((node) => key(node.repository.owner.login, node.repository.name, node.number)),
    );
    return {
      reviewRequested: inboxTours(full(data.review.nodes), viewer, talk),
      reviewed: inboxTours(full(data.reviewed.nodes), viewer, talk),
      authored,
      assigned: authored.filter(
        (tour) => tour.ref.kind === 'github-pr' && assigned.has(key(tour.ref.owner, tour.ref.repo, tour.ref.number)),
      ),
    };
  };
}
