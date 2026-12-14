import * as v from 'valibot';
import { type AskEvent, type AskRequest, parseAskEvent } from './ask.ts';
import { type ResolvedAsset, ResolvedAssetSchema } from './asset.ts';
import { parseSseStream } from './codec.ts';
import type { DiffPayload, FileContents } from './diff.ts';
import { DiffPayloadSchema, FileContentsSchema } from './diff.ts';
import { isTerminal, type TourEvent } from './events.ts';
import {
  type LoginMethod,
  type LoginSession,
  LoginSessionSchema,
  ProviderLoginSchema,
  type Subscription,
} from './login.ts';
import { parsePullEvent, type PullEvent } from './pull-events.ts';
import {
  type ReviewRequest,
  type ReviewResult,
  ReviewResultSchema,
  type ReviewThread,
  ReviewThreadSchema,
  type ThreadComment,
  ThreadCommentSchema,
  type ThreadReplyRequest,
  type ThreadResolveRequest,
} from './review.ts';
import {
  type DecisionRuleSet,
  type DecisionRulesState,
  DecisionRulesStateSchema,
  type EditRulesRequest,
  type EditRulesResponse,
  EditRulesResponseSchema,
} from './rules.ts';
import { type GithubLogin, GithubLoginSchema, type SetupStatus, SetupStatusSchema } from './setup.ts';
import type { SourceRef, GithubRef } from './source-ref.ts';
import { SourceRefSchema } from './source-ref.ts';
import {
  type MergeRequest,
  PullActivitySchema,
  PullStateSchema,
  ReviewerCandidateSchema,
  type ReviewerCandidate,
  type ReviewersRequest,
  type ReviewersResult,
  ReviewersResultSchema,
  type Stack,
  type StackMember,
  StackMemberSchema,
  StackNameSchema,
  StackSchema,
  type TopicIcon,
  type TopicIconRequest,
  TopicIconResultSchema,
} from './stack.ts';
import { type Trace, TraceSchema } from './trace.ts';
import { type AutoToursState, AutoToursStateSchema, type UpdateStatus, UpdateStatusSchema } from './update.ts';

export const DEFAULT_BACKEND_URL = 'http://127.0.0.1:4777';

export const StartTourResponseSchema = v.object({
  jobId: v.string(),
  state: v.picklist(['running', 'complete', 'failed', 'aborted']),
  lastSeq: v.number(),
});
export type StartTourResponse = v.InferOutput<typeof StartTourResponseSchema>;

export const HealthSchema = v.object({
  version: v.string(),
  /** The git commit the server runs, when it runs from a checkout. */
  commit: v.optional(v.string()),
  pipelineVersion: v.string(),
  judge: v.object({ available: v.boolean(), model: v.optional(v.string()) }),
  models: v.object({ define: v.string(), followup: v.string(), notes: v.string() }),
  /** The models the Ask panel offers (fast to strong) and the one it starts on. Missing on older servers. */
  ask: v.optional(v.object({ models: v.array(v.object({ id: v.string(), name: v.string() })), default: v.string() })),
  providers: v.array(
    v.object({
      id: v.string(),
      configured: v.boolean(),
      source: v.optional(v.string()),
      /** Set when the app can sign this provider in (`startLogin`). */
      login: v.optional(ProviderLoginSchema),
    }),
  ),
});
export type Health = v.InferOutput<typeof HealthSchema>;

export const RecentTourSchema = v.object({
  ref: SourceRefSchema,
  title: v.string(),
  /** The PR author's GitHub login (PRs only). */
  author: v.optional(v.string()),
  /** The PR's state on GitHub now (PRs only; missing when GitHub won't say). */
  state: v.optional(PullStateSchema),
  /** The stack the PR sat in when the app last asked for it, with each member's state as of now (PRs only). */
  stack: v.optional(StackSchema),
  updatedAt: v.string(),
  /** Size, checks, reviewers and talk, for PRs read from the inbox. */
  activity: v.optional(PullActivitySchema),
});
export type RecentTour = v.InferOutput<typeof RecentTourSchema>;

export const RecentToursSchema = v.object({
  /** The backend's GitHub login, so the app can tell the user's PRs from others'. */
  viewer: v.optional(v.string()),
  tours: v.array(RecentTourSchema),
  /** Open PRs waiting on the viewer's review, newest first; missing when GitHub won't say. */
  reviewRequested: v.optional(v.array(RecentTourSchema)),
  /** Open PRs by others the viewer has reviewed, newest first; missing when GitHub won't say. */
  reviewed: v.optional(v.array(RecentTourSchema)),
  /** The viewer's open PRs, newest first; missing when GitHub won't say. */
  authored: v.optional(v.array(RecentTourSchema)),
});
export type RecentTours = v.InferOutput<typeof RecentToursSchema>;

/**
 * Everything a frontend may ask a gloss backend. The HTTP implementation below works
 * against the local CLI server today and a remote one later (base URL + bearer token).
 */
export interface GlossClient {
  /** `maxJobAgeMs`: join a running job only if it started less than this long ago (after a push, an older one tours the old head). */
  startTour(ref: SourceRef, options?: { force?: boolean; maxJobAgeMs?: number }): Promise<StartTourResponse>;
  /** Replays the job's log after `after`, then follows it live until a terminal event. */
  events(jobId: string, options?: { after?: number; signal?: AbortSignal }): AsyncIterable<TourEvent>;
  abort(jobId: string): Promise<void>;
  /** Asks the model that wrote a finished tour about it; the answer streams until done or failed. Abort to stop it. */
  ask(request: AskRequest, options?: { signal?: AbortSignal }): AsyncIterable<AskEvent>;
  diff(diffId: string): Promise<DiffPayload>;
  /** What each pipeline step of the job read and returned, for the pipeline debug view. */
  trace(jobId: string): Promise<Trace>;
  /** One changed file of a diff in full, for expanding the unchanged lines around its hunks. */
  fileContents(diffId: string, fileId: string): Promise<FileContents>;
  /** A Git LFS object the diff names, such as one side of a changed image. */
  lfsObject(diffId: string, oid: string): Promise<Blob>;
  health(): Promise<Health>;
  recent(): Promise<RecentTours>;
  /** Resolves a GitHub attachment URL (see `isGithubAssetUrl`) to one the browser can load. */
  asset(url: string): Promise<ResolvedAsset>;
  /** The stack a GitHub PR sits in (a stack of one when it has no neighbours). */
  stack(ref: GithubRef): Promise<Stack>;
  /** A short name for a stack of two or more PRs, from its titles, branches and descriptions (cached on the backend). */
  stackName(stack: Stack): Promise<string>;
  /** An icon for a PR or stack's topic, from its titles (the backend's fast model picks it). */
  topicIcon(request: TopicIconRequest): Promise<TopicIcon>;
  /** Submits a GitHub review (approve, request changes, or comment) as the backend's `gh` login. */
  review(review: ReviewRequest): Promise<ReviewResult>;
  /** Asks for reviews on a PR or withdraws asks, as the backend's `gh` login; resolves with the reviewers after. */
  requestReviewers(request: ReviewersRequest): Promise<ReviewersResult>;
  /** Merges a PR, queues it, or turns auto-merge on or off, as the backend's `gh` login; resolves with the PR after. */
  merge(request: MergeRequest): Promise<StackMember>;
  /** Collaborators of the repo matching `query`, who can be asked to review. */
  searchReviewers(owner: string, repo: string, query: string): Promise<ReviewerCandidate[]>;
  /** The PR's line comment threads already on GitHub, resolved ones too. */
  threads(ref: GithubRef): Promise<ReviewThread[]>;
  /**
   * What moves on the PR while it is open (see `PullEvent`): live where the account has GitHub
   * Event Streams, else from the inbox poll after a `pull.unsupported`. Fails (404) on a backend
   * that offers no feed. Abort to stop listening.
   */
  pullEvents(ref: GithubRef, options?: { signal?: AbortSignal }): AsyncIterable<PullEvent>;
  /** Replies to a thread as the backend's `gh` login; resolves with the new comment. */
  replyToThread(reply: ThreadReplyRequest): Promise<ThreadComment>;
  resolveThread(request: ThreadResolveRequest): Promise<void>;
  /** Starts signing a provider in on the backend (replacing any login already running for it). */
  startLogin(subscription: Subscription, method: LoginMethod): Promise<LoginSession>;
  /** The login's current state: the page to open, the question it waits on, or how it ended. */
  login(loginId: string): Promise<LoginSession>;
  /** Answers the login's current question (`prompt.id`). */
  answerLogin(loginId: string, promptId: number, value: string): Promise<LoginSession>;
  cancelLogin(loginId: string): Promise<void>;
  /** GitHub, the extension's native host and Jev, as the setup page shows them. */
  setup(): Promise<SetupStatus>;
  /** Starts `gh auth login --web` on the backend; resolves with the code to enter. */
  githubLogin(): Promise<GithubLogin>;
  /** Registers the extension's native host, so its button can start the server. */
  installNativeHost(): Promise<void>;
  /** Saves a TypeSafe key for Jev in the backend's `~/.gloss/.env`, then the backend restarts to use it. */
  saveJudgeKey(key: string): Promise<void>;
  /** The user's rule sets for which decisions to flag, with what Jev found when it checked them. */
  decisionRules(): Promise<DecisionRulesState>;
  /** Saves the rule sets in the backend's `~/.gloss/config.json`; later tours use them. Jev checks them on the way. */
  saveDecisionRules(sets: readonly DecisionRuleSet[]): Promise<DecisionRulesState>;
  /** Has the backend's model rewrite the rules from an instruction; nothing is saved. */
  editDecisionRules(request: EditRulesRequest): Promise<EditRulesResponse>;
  /** Whether the backend's checkout has newer code (fetches its upstream at most every few minutes). */
  updateStatus(): Promise<UpdateStatus>;
  /** Pulls, installs and builds on the backend, then restarts it; resolves before the restart. */
  update(): Promise<void>;
  /** Whether the backend tours review requests in the background; fails (404) when it cannot. */
  autoTours(): Promise<AutoToursState>;
  /** Switches the background tours on or off; the backend saves the choice. */
  setAutoTours(enabled: boolean): Promise<AutoToursState>;
}

export interface HttpGlossClientOptions {
  baseUrl: string;
  token?: string;
  fetch?: typeof fetch;
}

/** A backend answer that is not 2xx; `message` is its body. */
export class GlossHttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'GlossHttpError';
    this.status = status;
  }

  /** The backend's words from its `{ error }` body (say, GitHub's reason for a refusal), else the body itself. */
  get reason(): string {
    try {
      const { error } = JSON.parse(this.message) as { error?: unknown };
      return typeof error === 'string' ? error : this.message;
    } catch {
      return this.message;
    }
  }
}

export function createHttpGlossClient({ baseUrl, token, fetch: doFetch = fetch }: HttpGlossClientOptions): GlossClient {
  const root = baseUrl.replace(/\/+$/, '');
  const headers = (extra?: Record<string, string>) => ({
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...extra,
  });

  async function request(path: string, init?: RequestInit): Promise<Response> {
    const response = await doFetch(`${root}${path}`, {
      ...init,
      headers: headers(init?.headers as Record<string, string>),
    });
    if (!response.ok) {
      const body = await response.text().catch(() => '');
      throw new GlossHttpError(response.status, body || `${response.status} ${response.statusText}`);
    }
    return response;
  }

  async function json<S extends v.GenericSchema>(schema: S, path: string, init?: RequestInit) {
    return v.parse(schema, await (await request(path, init)).json());
  }

  return {
    startTour: (ref, options) =>
      json(StartTourResponseSchema, '/api/tours', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ref,
          force: options?.force ?? false,
          ...(options?.maxJobAgeMs !== undefined ? { maxJobAgeMs: options.maxJobAgeMs } : {}),
        }),
      }),

    async *events(jobId, options = {}) {
      let after = options.after ?? 0;
      // Reconnect after a dropped connection; the server replays from `after`.
      for (let attempt = 0; ; attempt++) {
        try {
          const response = await request(`/api/tours/${encodeURIComponent(jobId)}/events?after=${after}`, {
            headers: { Accept: 'text/event-stream' },
            signal: options.signal,
          });
          if (!response.body) {
            throw new Error('Event stream has no body');
          }
          for await (const event of parseSseStream(response.body)) {
            after = event.seq;
            attempt = 0;
            yield event;
            if (isTerminal(event)) {
              return;
            }
          }
        } catch (error) {
          // Only a dropped connection or a server error is worth retrying; a bad event is a protocol bug.
          const retryable = error instanceof TypeError || (error instanceof GlossHttpError && error.status >= 500);
          if (options.signal?.aborted || !retryable || attempt >= 5) {
            throw error;
          }
        }
        await new Promise((resolve) => setTimeout(resolve, Math.min(8000, 250 * 2 ** attempt)));
      }
    },

    async *ask(body, options = {}) {
      const response = await request('/api/ask', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
        body: JSON.stringify(body),
        signal: options.signal,
      });
      if (!response.body) {
        throw new Error('Answer stream has no body');
      }
      for await (const event of parseSseStream(response.body, parseAskEvent)) {
        yield event;
        if (event.type === 'ask.done' || event.type === 'ask.failed') {
          return;
        }
      }
      // A dropped connection ends the body without an error; the answer must not hang as streaming.
      throw new Error('The answer stream ended early');
    },

    async abort(jobId) {
      await request(`/api/tours/${encodeURIComponent(jobId)}/abort`, { method: 'POST' });
    },
    diff: (diffId) => json(DiffPayloadSchema, `/api/diffs/${encodeURIComponent(diffId)}`),
    trace: (jobId) => json(TraceSchema, `/api/tours/${encodeURIComponent(jobId)}/trace`),
    fileContents: (diffId, fileId) =>
      json(FileContentsSchema, `/api/diffs/${encodeURIComponent(diffId)}/files/${encodeURIComponent(fileId)}`),
    lfsObject: async (diffId, oid) =>
      (await request(`/api/diffs/${encodeURIComponent(diffId)}/lfs/${encodeURIComponent(oid)}`)).blob(),
    health: () => json(HealthSchema, '/api/health'),
    recent: () => json(RecentToursSchema, '/api/recent'),
    asset: (url) => json(ResolvedAssetSchema, `/api/assets?url=${encodeURIComponent(url)}`),
    stack: (ref) =>
      json(
        StackSchema,
        `/api/stack?${new URLSearchParams({ owner: ref.owner, repo: ref.repo, number: String(ref.number) })}`,
      ),
    stackName: async (stack) =>
      (
        await json(StackNameSchema, '/api/stack/name', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(stack),
        })
      ).name,
    topicIcon: async (body) =>
      (
        await json(TopicIconResultSchema, '/api/topic/icon', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
      ).icon,
    review: (review) =>
      json(ReviewResultSchema, '/api/reviews', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(review),
      }),
    requestReviewers: (body) =>
      json(ReviewersResultSchema, '/api/reviewers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
    merge: (body) =>
      json(StackMemberSchema, '/api/merge', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
    searchReviewers: (owner, repo, query) =>
      json(v.array(ReviewerCandidateSchema), `/api/reviewers?${new URLSearchParams({ owner, repo, q: query })}`),
    threads: (ref) =>
      json(
        v.array(ReviewThreadSchema),
        `/api/threads?${new URLSearchParams({ owner: ref.owner, repo: ref.repo, number: String(ref.number) })}`,
      ),
    async *pullEvents(ref, options = {}) {
      const query = new URLSearchParams({ owner: ref.owner, repo: ref.repo, number: String(ref.number) });
      const response = await request(`/api/pulls/events?${query}`, {
        headers: { Accept: 'text/event-stream' },
        signal: options.signal,
      });
      if (!response.body) {
        throw new Error('Event stream has no body');
      }
      yield* parseSseStream(response.body, parsePullEvent);
    },
    replyToThread: (reply) =>
      json(ThreadCommentSchema, '/api/threads/reply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(reply),
      }),
    async resolveThread(body) {
      await request('/api/threads/resolve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    },
    startLogin: (subscription, method) =>
      json(LoginSessionSchema, '/api/logins', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ subscription, method }),
      }),
    login: (loginId) => json(LoginSessionSchema, `/api/logins/${encodeURIComponent(loginId)}`),
    answerLogin: (loginId, promptId, value) =>
      json(LoginSessionSchema, `/api/logins/${encodeURIComponent(loginId)}/answer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ promptId, value }),
      }),
    async cancelLogin(loginId) {
      await request(`/api/logins/${encodeURIComponent(loginId)}/cancel`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });
    },
    setup: () => json(SetupStatusSchema, '/api/setup'),
    githubLogin: () =>
      json(GithubLoginSchema, '/api/setup/github', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      }),
    async installNativeHost() {
      await request('/api/setup/extension', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
    },
    async saveJudgeKey(key) {
      await request('/api/setup/judge', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key }),
      });
    },
    decisionRules: () => json(DecisionRulesStateSchema, '/api/rules'),
    saveDecisionRules: (sets) =>
      json(DecisionRulesStateSchema, '/api/rules', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sets }),
      }),
    editDecisionRules: (request) =>
      json(EditRulesResponseSchema, '/api/rules/edit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
      }),
    updateStatus: () => json(UpdateStatusSchema, '/api/update'),
    async update() {
      await request('/api/update', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    },
    autoTours: () => json(AutoToursStateSchema, '/api/auto-tours'),
    setAutoTours: (enabled) =>
      json(AutoToursStateSchema, '/api/auto-tours', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled }),
      }),
  };
}
