import {
  checkDecisionRules,
  DecisionRules,
  editDecisionRules,
  ModelClient,
  nameStack,
  pickTopicIcon,
  type PullSummary,
  type RepoClones,
  Repos,
  runAsk,
  TourCache,
} from '@gloss/core';
import type {
  DecisionRuleSet,
  DiffPayload,
  GithubLogin,
  Health,
  RecentTour,
  RecentTours,
  SetupStatus,
  TourEvent,
  Trace,
  UpdateStatus,
  GithubRef,
  PullEvent,
} from '@gloss/protocol';
import {
  AskRequestSchema,
  AutoToursStateSchema,
  encodeNdjson,
  initialTourState,
  lfsPointer,
  parseGithubTarget,
  reduceTourEvent,
  renderTourMarkdown,
  tourProgress,
  JudgeKeyRequestSchema,
  LoginAnswerSchema,
  ReviewRequestSchema,
  MergeRequestSchema,
  ReviewersRequestSchema,
  reviewProblem,
  ThreadReplyRequestSchema,
  ThreadResolveRequestSchema,
  TopicIconRequestSchema,
  EditRulesRequestSchema,
  SaveDecisionRulesSchema,
  serializeRef,
  stackRefs,
  SourceRefSchema,
  StackSchema,
  StartLoginRequestSchema,
} from '@gloss/protocol';
import { Effect, type ManagedRuntime, Option, Schedule, Stream } from 'effect';
import { type Context, Hono } from 'hono';
import { bearerAuth } from 'hono/bearer-auth';
import { cors } from 'hono/cors';
import { stream, streamSSE } from 'hono/streaming';
import * as v from 'valibot';
import { Jobs } from './jobs.ts';
import { Logins } from './logins.ts';

/** How many recent tours the app lists. */
const RECENT_LIMIT = 20;

export interface AppOptions {
  /** Runs handlers' effects: the jobs, the cache and repository access, with the pipeline's services behind them. */
  runtime: ManagedRuntime.ManagedRuntime<Jobs | TourCache | Logins | Repos | ModelClient | RepoClones, never>;
  health: () => Promise<Health>;
  /** When set, every `/api` request needs `Authorization: Bearer <token>` (remote backends). */
  token?: string;
  /** Browser origins allowed to call the API cross-origin (the dev web server, a hosted frontend). */
  corsOrigins?: string[];
  /** First-run setup on the backend's machine (`/api/setup`); a remote backend leaves it out. */
  setup?: SetupHooks;
  /** Updates the backend's own checkout (`/api/update`); a backend that is not a checkout leaves it out. */
  update?: UpdateHooks;
  /** The background tours switch (`/api/auto-tours`); a backend that does not run them leaves it out. */
  autoTours?: AutoToursHooks;
  /** Follows an open PR's changes live (`/api/pulls/events`); a backend without it answers 404 and the app reads PRs on load only. */
  pullEvents?: PullEventsHook;
}

/** The CLI implements these over the `AutoTours` service. */
/** Writes the PR's events (see `PullEvent`) until it ends or `signal` aborts. The CLI runs `PullEvents.watch`. */
export type PullEventsHook = (
  ref: GithubRef,
  write: (event: PullEvent) => Promise<unknown>,
  signal: AbortSignal,
) => Promise<void>;

export interface AutoToursHooks {
  enabled(): Promise<boolean>;
  set(enabled: boolean): Promise<void>;
}

/** What the setup page asks of the backend's machine: the CLI implements these (packages/cli/src/setup.ts). */
export interface SetupHooks {
  status(): Promise<SetupStatus>;
  githubLogin(): Promise<GithubLogin>;
  installNativeHost(): Promise<void>;
  /** Saves the key, then restarts the server (a new Jev client needs a new runtime). */
  saveJudgeKey(key: string): Promise<void>;
}

/** The CLI implements these (packages/cli/src/update.ts). */
export interface UpdateHooks {
  status(): Promise<UpdateStatus>;
  /** Pulls, installs and builds, then has the server restart on the new code once the response is out. */
  apply(): Promise<void>;
}

const StartBodySchema = v.object({
  ref: SourceRefSchema,
  force: v.optional(v.boolean(), false),
  /** Join a running job only if it started less than this long ago (it may tour an older head). */
  maxJobAgeMs: v.optional(v.pipe(v.number(), v.minValue(0))),
});

const PING_MS = 15_000;

/** A recent tour with its PR's state, and its stack members' states, as GitHub has them now. */
export function withPullStates(tour: RecentTour, pulls: ReadonlyMap<string, PullSummary>): RecentTour {
  const state = pulls.get(serializeRef(tour.ref))?.state;
  const { stack } = tour;
  return {
    ...tour,
    ...(state ? { state } : {}),
    ...(stack
      ? {
          stack: {
            ...stack,
            members: stack.members.map((member, index) => ({
              ...member,
              state: pulls.get(serializeRef(stackRefs(stack)[index]!))?.state ?? member.state,
            })),
          },
        }
      : {}),
  };
}

/**
 * The origin the browser loaded the app from. Behind a TLS proxy such as `tailscale serve`, the
 * request reaches Node as plain http, so the URL alone says `http://` while the page's `Origin`
 * says `https://`; the proxy's `X-Forwarded-*` headers name what the browser used. A page on
 * another site cannot set these headers without a preflight that CORS refuses, so trusting them
 * here admits only the page the proxy itself served.
 */
function pageOrigin(c: Context): string {
  const url = new URL(c.req.url);
  const first = (name: string) => c.req.header(name)?.split(',')[0]?.trim() || undefined;
  const proto = first('X-Forwarded-Proto');
  const scheme = proto === 'http' || proto === 'https' ? proto : url.protocol.slice(0, -1);
  return `${scheme}://${first('X-Forwarded-Host') ?? url.host}`;
}

/** The gloss HTTP API: start a tour, stream its events (SSE or NDJSON), fetch diffs. */
export function createApp({
  runtime,
  health,
  token,
  corsOrigins = [],
  setup,
  update,
  autoTours,
  pullEvents,
}: AppOptions): Hono {
  const app = new Hono();
  type Services = Jobs | TourCache | Logins | Repos | ModelClient | RepoClones;
  const run = <A>(effect: Effect.Effect<A, never, Services>, signal?: AbortSignal) =>
    runtime.runPromise(effect, { signal });
  /** The effect's value as JSON, or its error as `{ error }` with 502: GitHub or the model failed, not the request. */
  const answer = <A>(c: Context, effect: Effect.Effect<A, { message: string }, Services>, signal?: AbortSignal) =>
    run(
      effect.pipe(
        Effect.match({
          onSuccess: (value) => c.json(value as object),
          onFailure: (error) => c.json({ error: error.message }, 502),
        }),
      ),
      signal,
    );
  if (corsOrigins.length) {
    app.use('/api/*', cors({ origin: corsOrigins, allowHeaders: ['Authorization', 'Content-Type', 'Last-Event-ID'] }));
  }
  if (token) {
    app.use('/api/*', bearerAuth({ token }));
  }

  app.get('/api/health', async (c) => c.json(await health()));

  app.get('/api/recent', async (c) =>
    c.json(
      await run(
        Effect.gen(function* () {
          const cache = yield* TourCache;
          const repos = yield* Repos;
          const tours = cache.listRecent(RECENT_LIMIT);
          // One batched GraphQL lookup for every PR the side rail shows: its state now, and the
          // author of tours recorded before authors were kept (stored for good).
          const refs = new Map<string, GithubRef>();
          for (const tour of tours) {
            if (tour.ref.kind === 'github-pr') {
              refs.set(serializeRef(tour.ref), tour.ref);
            }
            for (const ref of tour.stack ? stackRefs(tour.stack) : []) {
              refs.set(serializeRef(ref), ref);
            }
          }
          const [pulls, viewer, inbox] = yield* Effect.all(
            [
              refs.size ? repos.pulls([...refs.values()]) : Effect.succeed(new Map<string, PullSummary>()),
              repos.viewer,
              repos.inbox,
            ],
            { concurrency: 'unbounded' },
          );
          const authors = new Map(
            tours.flatMap((tour) => {
              const author = !tour.author && pulls.get(serializeRef(tour.ref))?.author;
              return author ? [[serializeRef(tour.ref), author] as const] : [];
            }),
          );
          if (authors.size) {
            cache.recordAuthors(authors);
          }
          const recent: RecentTours = {
            ...(viewer ? { viewer } : {}),
            ...(inbox
              ? { reviewRequested: inbox.reviewRequested, reviewed: inbox.reviewed, authored: inbox.authored }
              : {}),
            tours: (authors.size ? cache.listRecent(RECENT_LIMIT) : tours).map((tour) => withPullStates(tour, pulls)),
          };
          return recent;
        }),
        c.req.raw.signal,
      ),
    ),
  );

  app.post('/api/tours', async (c) => {
    const parsed = v.safeParse(StartBodySchema, await c.req.json().catch(() => undefined));
    if (!parsed.success) {
      return c.json({ error: 'Invalid request', issues: v.flatten(parsed.issues) }, 400);
    }
    const { ref, force, maxJobAgeMs } = parsed.output;
    const job = await run(Jobs.use((jobs) => jobs.start(ref, force, maxJobAgeMs)));
    return c.json({ jobId: job.id, state: job.state, lastSeq: job.log.length }, 202);
  });

  app.get('/api/tours/:id/events', async (c) => {
    const id = c.req.param('id');
    const job = await run(Jobs.use((jobs) => Effect.sync(() => jobs.get(id))));
    if (!job) {
      return c.json({ error: 'Unknown or expired job' }, 404);
    }
    const after = Number(c.req.header('Last-Event-ID') ?? c.req.query('after') ?? 0) || 0;

    /** Writes the job's events until its terminal one, with a ping every 15 s so proxies keep the stream open. */
    const pump = (
      out: { onAbort(fn: () => void): void },
      write: (event: TourEvent) => Promise<unknown>,
      ping: () => Promise<unknown>,
    ) => {
      const controller = new AbortController();
      out.onAbort(() => controller.abort());
      const events = Jobs.use((jobs) =>
        Stream.runForEach(jobs.events(job, after), (event) => Effect.promise(() => write(event))),
      );
      const pings = Effect.promise(ping).pipe(Effect.delay(PING_MS), Effect.repeat(Schedule.forever));
      return run(Effect.raceFirst(events, Effect.asVoid(pings)), controller.signal).catch(() => {});
    };

    if (c.req.header('Accept')?.includes('application/x-ndjson')) {
      c.header('Content-Type', 'application/x-ndjson');
      return stream(c, (out) =>
        pump(
          out,
          (event) => out.write(encodeNdjson(event)),
          () => out.write('\n'),
        ),
      );
    }
    return streamSSE(c, (out) =>
      pump(
        out,
        (event) => out.writeSSE({ id: String(event.seq), event: event.type, data: JSON.stringify(event) }),
        () => out.write(': ping\n\n'),
      ),
    );
  });

  /**
   * The tour for a PR as compact markdown for agents: starts the tour or joins its running job,
   * waits up to `wait` seconds (default 25, at most 300), then answers 200 with the markdown, or
   * 202 with the stage it reached and `Retry-After`. Calling again joins the same job.
   */
  app.get('/api/tour.md', async (c) => {
    const ref = parseGithubTarget(c.req.query('target') ?? '');
    if (!ref) {
      return c.text('Pass target as a PR URL or owner/repo#123.', 400);
    }
    const waitMs = Math.min(300, Math.max(0, Number(c.req.query('wait') ?? 25) || 0)) * 1000;
    const flag = (name: string) => ['1', 'true'].includes(c.req.query(name) ?? '');
    const result = await run(
      Effect.gen(function* () {
        const jobs = yield* Jobs;
        const job = yield* jobs.start(ref, flag('force'));
        const last = yield* jobs.events(job, 0).pipe(Stream.runLast, Effect.timeoutOption(waitMs));
        const event = Option.flatten(last);
        if (Option.isNone(event)) {
          return {
            status: 202 as const,
            text: `${tourProgress(job.log.reduce(reduceTourEvent, initialTourState()))}\n`,
          };
        }
        if (event.value.type !== 'tour.complete') {
          const reason = event.value.type === 'job.error' ? event.value.message : 'The tour was aborted.';
          return { status: 502 as const, text: `${reason}\n` };
        }
        const { tour } = event.value;
        const diff = flag('code') ? (yield* TourCache).get<DiffPayload>(tour.diffId) : undefined;
        const detail = c.req.query('detail') === 'brief' ? 'brief' : 'full';
        return { status: 200 as const, text: renderTourMarkdown(tour, { detail, files: diff?.files }) };
      }),
      c.req.raw.signal,
    );
    if (result.status === 202) {
      c.header('Retry-After', '5');
    }
    c.header('Content-Type', result.status === 200 ? 'text/markdown; charset=utf-8' : 'text/plain; charset=utf-8');
    return c.body(result.text, result.status);
  });

  app.post('/api/tours/:id/abort', async (c) => {
    const id = c.req.param('id');
    const found = await run(
      Jobs.use((jobs) => {
        const job = jobs.get(id);
        return job ? Effect.as(jobs.abort(job), true) : Effect.succeed(false);
      }),
    );
    return found ? c.body(null, 204) : c.json({ error: 'Unknown or expired job' }, 404);
  });

  app.get('/api/tours/:id/trace', async (c) => {
    const job = await run(Jobs.use((jobs) => Effect.sync(() => jobs.get(c.req.param('id')))));
    if (!job) {
      return c.json({ error: 'Unknown or expired job' }, 404);
    }
    const trace: Trace = { steps: [...job.trace.values()], done: job.state !== 'running' };
    return c.json(trace);
  });

  app.post('/api/ask', async (c) => {
    const parsed = v.safeParse(AskRequestSchema, await c.req.json().catch(() => undefined));
    if (!parsed.success) {
      return c.json({ error: 'Invalid request', issues: v.flatten(parsed.issues) }, 400);
    }
    const { tour, question, context, history, model: picked } = parsed.output;
    // Only a model the backend offers; any other (a stale pick, a remote client) gets the default.
    const offered = await run(ModelClient.use((client) => Effect.sync(() => client.config().ask.models)));
    const model = picked && offered.includes(picked) ? picked : undefined;
    const diff = await run(TourCache.use((cache) => Effect.sync(() => cache.get<DiffPayload>(tour.diffId))));
    if (!diff) {
      return c.json({ error: 'Unknown diff: re-run the tour' }, 404);
    }
    // Closing the request interrupts the answer, which stops the model.
    return streamSSE(c, (out) => {
      const controller = new AbortController();
      out.onAbort(() => controller.abort());
      return run(
        Stream.runForEach(runAsk({ tour, diff, question, context, history, model }), (event) =>
          Effect.promise(() => out.writeSSE({ event: event.type, data: JSON.stringify(event) })),
        ),
        controller.signal,
      ).catch(() => {});
    });
  });

  app.get('/api/diffs/:id', async (c) => {
    const id = c.req.param('id');
    const diff = await run(TourCache.use((cache) => Effect.sync(() => cache.get<DiffPayload>(id))));
    return diff ? c.json(diff) : c.json({ error: 'Unknown diff' }, 404);
  });

  app.get('/api/diffs/:id/files/:fileId', async (c) => {
    const diff = await run(TourCache.use((cache) => Effect.sync(() => cache.get<DiffPayload>(c.req.param('id')))));
    const file = diff?.files.find((candidate) => candidate.id === c.req.param('fileId'));
    if (!diff || !file) {
      return c.json({ error: 'Unknown diff or file' }, 404);
    }
    // Not cached: a PR's head is a fixed sha, and the page keeps what it loaded.
    return run(
      Repos.use((repos) => repos.contents(diff, file)).pipe(
        Effect.match({
          onSuccess: (contents) =>
            contents ? c.json(contents) : c.json({ error: 'This file has no unchanged lines to show' }, 404),
          onFailure: (error) => c.json({ error: error.message }, error._tag === 'StaleFileError' ? 409 : 502),
        }),
      ),
      c.req.raw.signal,
    );
  });

  app.get('/api/diffs/:id/lfs/:oid', async (c) => {
    const diff = await run(TourCache.use((cache) => Effect.sync(() => cache.get<DiffPayload>(c.req.param('id')))));
    const oid = c.req.param('oid');
    // Only objects the diff names: the route must not fetch arbitrary objects from the repository.
    const found = diff?.files.flatMap((file) => {
      const pointer = lfsPointer(file);
      const object = [pointer?.old, pointer?.new].find((side) => side?.oid === oid);
      return object ? [{ file, object }] : [];
    })[0];
    if (!diff || !found) {
      return c.json({ error: 'Unknown diff or LFS object' }, 404);
    }
    return run(
      Repos.use((repos) => repos.lfs(diff, found.object)).pipe(
        Effect.match({
          onSuccess: (bytes) =>
            c.body(bytes as Uint8Array<ArrayBuffer>, 200, {
              'Content-Type': mediaType(found.file.path),
              // Content-addressed: the same oid is always the same bytes.
              'Cache-Control': 'private, max-age=31536000, immutable',
              // An SVG opened on its own must not run script on the API's origin.
              'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
              'X-Content-Type-Options': 'nosniff',
            }),
          onFailure: (error) => c.json({ error: error.message }, 502),
        }),
      ),
      c.req.raw.signal,
    );
  });

  app.get('/api/assets', async (c) => {
    const asset = await run(
      Repos.use((repos) => repos.asset(c.req.query('url') ?? '')),
      c.req.raw.signal,
    );
    // Signed URLs expire within minutes, so neither side may cache the answer.
    c.header('Cache-Control', 'no-store');
    return asset ? c.json(asset) : c.json({ error: 'Unknown asset' }, 404);
  });

  /** The PR named by `?owner=&repo=&number=`, or undefined when one is missing or not a PR number. */
  const pullQuery = (c: Context): GithubRef | undefined => {
    const parsed = v.safeParse(SourceRefSchema, {
      kind: 'github-pr',
      owner: c.req.query('owner'),
      repo: c.req.query('repo'),
      number: Number(c.req.query('number')),
    });
    return parsed.success && parsed.output.kind === 'github-pr' ? parsed.output : undefined;
  };

  app.get('/api/stack', async (c) => {
    const ref = pullQuery(c);
    if (!ref) {
      return c.json({ error: 'Expected owner, repo and number' }, 400);
    }
    // Not cached: stacks change as PRs merge and retarget.
    return answer(
      c,
      Repos.use((repos) => repos.stack(ref)).pipe(
        Effect.tap((stack) => TourCache.use((cache) => Effect.sync(() => cache.recordStack(stack)))),
      ),
      c.req.raw.signal,
    );
  });

  /**
   * A review acts as the user on GitHub, and a login writes their credentials, so only this app
   * or an allowed origin may send one. JSON is not a "simple" content type: a browser asks
   * first, and CORS turns other sites away.
   */
  const fromApp = (c: Context) => {
    const origin = c.req.header('Origin');
    return (
      !!c.req.header('Content-Type')?.startsWith('application/json') &&
      (origin === undefined || origin === pageOrigin(c) || corsOrigins.includes(origin))
    );
  };

  // A POST only so the stack can ride in the body; it spends model tokens, so only the app may ask.
  app.post('/api/stack/name', async (c) => {
    if (!fromApp(c)) {
      return c.json({ error: 'Stack names are given only as JSON to the gloss app' }, 403);
    }
    const parsed = v.safeParse(StackSchema, await c.req.json().catch(() => undefined));
    if (!parsed.success || parsed.output.members.length < 2) {
      return c.json({ error: 'Expected a stack of two or more PRs' }, 400);
    }
    return answer(c, nameStack(parsed.output).pipe(Effect.map((name) => ({ name }))), c.req.raw.signal);
  });

  // A POST for the same reason as stack names: it spends model tokens, so only the app may ask.
  app.post('/api/topic/icon', async (c) => {
    if (!fromApp(c)) {
      return c.json({ error: 'Topic icons are given only as JSON to the gloss app' }, 403);
    }
    const parsed = v.safeParse(TopicIconRequestSchema, await c.req.json().catch(() => undefined));
    if (!parsed.success) {
      return c.json({ error: 'Expected the titles of a PR or stack' }, 400);
    }
    return answer(c, pickTopicIcon(parsed.output).pipe(Effect.map((icon) => ({ icon }))), c.req.raw.signal);
  });

  app.post('/api/reviews', async (c) => {
    if (!fromApp(c)) {
      return c.json({ error: 'Reviews are accepted only as JSON from the gloss app' }, 403);
    }
    const parsed = v.safeParse(ReviewRequestSchema, await c.req.json().catch(() => undefined));
    if (!parsed.success) {
      return c.json({ error: 'Invalid review', issues: v.flatten(parsed.issues) }, 400);
    }
    const problem = reviewProblem(parsed.output);
    if (problem) {
      return c.json({ error: problem }, 400);
    }
    // Not interrupted with the request: once sent, a review should land even if the tab closes.
    return answer(
      c,
      Repos.use((repos) => repos.review(parsed.output)),
    );
  });

  // Asking for a review acts as the user on GitHub (and notifies the reviewer): only the app may send one.
  app.post('/api/reviewers', async (c) => {
    if (!fromApp(c)) {
      return c.json({ error: 'Review requests are accepted only as JSON from the gloss app' }, 403);
    }
    const parsed = v.safeParse(ReviewersRequestSchema, await c.req.json().catch(() => undefined));
    if (!parsed.success || !(parsed.output.add?.length || parsed.output.remove?.length)) {
      return c.json({ error: 'Expected reviewers to add or remove' }, 400);
    }
    return answer(
      c,
      Repos.use((repos) => repos.requestReviewers(parsed.output)),
    );
  });

  // Merging acts as the user on GitHub and cannot be taken back: only the app may send one.
  app.post('/api/merge', async (c) => {
    if (!fromApp(c)) {
      return c.json({ error: 'Merges are accepted only as JSON from the gloss app' }, 403);
    }
    const parsed = v.safeParse(MergeRequestSchema, await c.req.json().catch(() => undefined));
    if (!parsed.success) {
      return c.json({ error: 'Expected a pull request and a merge action' }, 400);
    }
    return answer(
      c,
      Repos.use((repos) => repos.merge(parsed.output)),
    );
  });

  app.get('/api/reviewers', async (c) => {
    const owner = c.req.query('owner');
    const repo = c.req.query('repo');
    const query = c.req.query('q')?.trim() ?? '';
    if (!owner || !repo) {
      return c.json({ error: 'Expected owner and repo' }, 400);
    }
    if (!query) {
      return c.json([]);
    }
    return answer(
      c,
      Repos.use((repos) => repos.searchReviewers(owner, repo, query)),
      c.req.raw.signal,
    );
  });

  /**
   * What moves on an open PR, live, as SSE: `pull.live`, then `pull.changed` as GitHub reports
   * pushes, reviews, checks and state changes, with a ping every 15 s. Ends after
   * `pull.unsupported` when GitHub offers no feed for the account or the PR.
   */
  app.get('/api/pulls/events', async (c) => {
    const ref = pullQuery(c);
    if (!ref) {
      return c.json({ error: 'Expected owner, repo and number' }, 400);
    }
    if (!pullEvents) {
      return c.json({ error: 'This backend does not follow PRs live' }, 404);
    }
    return streamSSE(c, async (out) => {
      const controller = new AbortController();
      out.onAbort(() => controller.abort());
      const pings = setInterval(() => void out.write(': ping\n\n').catch(() => controller.abort()), PING_MS);
      try {
        await pullEvents(
          ref,
          (event) => out.writeSSE({ event: event.type, data: JSON.stringify(event) }),
          controller.signal,
        ).catch(() => {});
      } finally {
        clearInterval(pings);
      }
    });
  });

  app.get('/api/threads', async (c) => {
    const ref = pullQuery(c);
    if (!ref) {
      return c.json({ error: 'Expected owner, repo and number' }, 400);
    }
    // Comments come and go between page loads, so neither side may cache them.
    c.header('Cache-Control', 'no-store');
    return answer(
      c,
      Repos.use((repos) => repos.threads(ref)),
      c.req.raw.signal,
    );
  });

  // Like a review, a reply or a resolve acts as the user on GitHub: only the app may send one.
  app.post('/api/threads/reply', async (c) => {
    if (!fromApp(c)) {
      return c.json({ error: 'Replies are accepted only as JSON from the gloss app' }, 403);
    }
    const parsed = v.safeParse(ThreadReplyRequestSchema, await c.req.json().catch(() => undefined));
    if (!parsed.success) {
      return c.json({ error: 'Invalid reply', issues: v.flatten(parsed.issues) }, 400);
    }
    return answer(
      c,
      Repos.use((repos) => repos.replyToThread(parsed.output)),
    );
  });

  app.post('/api/threads/resolve', async (c) => {
    if (!fromApp(c)) {
      return c.json({ error: 'Resolves are accepted only as JSON from the gloss app' }, 403);
    }
    const parsed = v.safeParse(ThreadResolveRequestSchema, await c.req.json().catch(() => undefined));
    if (!parsed.success) {
      return c.json({ error: 'Invalid request', issues: v.flatten(parsed.issues) }, 400);
    }
    return answer(c, Repos.use((repos) => repos.resolveThread(parsed.output)).pipe(Effect.map(() => ({ ok: true }))));
  });

  /** The provider logins, as the runtime's `Logins` layer scopes them. */
  const withLogins = <A>(f: (logins: Logins['Service']) => A) =>
    run(Logins.use((logins) => Effect.sync(() => f(logins))));

  app.post('/api/logins', async (c) => {
    if (!fromApp(c)) {
      return c.json({ error: 'Logins are accepted only as JSON from the gloss app' }, 403);
    }
    const parsed = v.safeParse(StartLoginRequestSchema, await c.req.json().catch(() => undefined));
    if (!parsed.success) {
      return c.json({ error: 'Invalid login', issues: v.flatten(parsed.issues) }, 400);
    }
    const { subscription, method } = parsed.output;
    return c.json(await withLogins((logins) => logins.start(subscription, method)), 201);
  });

  app.get('/api/logins/:id', async (c) => {
    const id = c.req.param('id');
    const session = await withLogins((logins) => logins.get(id));
    c.header('Cache-Control', 'no-store');
    return session ? c.json(session) : c.json({ error: 'Unknown or expired login' }, 404);
  });

  app.post('/api/logins/:id/answer', async (c) => {
    if (!fromApp(c)) {
      return c.json({ error: 'Logins are accepted only as JSON from the gloss app' }, 403);
    }
    const id = c.req.param('id');
    const parsed = v.safeParse(LoginAnswerSchema, await c.req.json().catch(() => undefined));
    if (!parsed.success) {
      return c.json({ error: 'Invalid answer', issues: v.flatten(parsed.issues) }, 400);
    }
    const { promptId, value } = parsed.output;
    const answered = await withLogins((logins) =>
      logins.get(id) ? (logins.answer(id, promptId, value) ? logins.get(id) : ('closed' as const)) : undefined,
    );
    if (!answered) {
      return c.json({ error: 'Unknown or expired login' }, 404);
    }
    if (answered === 'closed') {
      return c.json({ error: 'That question is no longer open' }, 409);
    }
    return c.json(answered);
  });

  app.post('/api/logins/:id/cancel', async (c) => {
    if (!fromApp(c)) {
      return c.json({ error: 'Logins are accepted only as JSON from the gloss app' }, 403);
    }
    const id = c.req.param('id');
    return (await withLogins((logins) => logins.cancel(id)))
      ? c.body(null, 204)
      : c.json({ error: 'Unknown or expired login' }, 404);
  });

  // The user's decision rule sets: read with what Jev finds in them (cached), saved the same way.
  const rulesState = (save?: readonly DecisionRuleSet[]) =>
    Effect.gen(function* () {
      const service = yield* Effect.serviceOption(DecisionRules);
      if (service._tag === 'None') {
        return undefined;
      }
      if (save) {
        yield* service.value.save(save);
      }
      const sets = save ?? (yield* service.value.get);
      return { sets: [...sets], ...(yield* checkDecisionRules(sets)) };
    });

  app.get('/api/rules', async (c) => {
    const state = await run(rulesState());
    return state ? c.json(state) : c.json({ error: 'This backend keeps no decision rules' }, 404);
  });

  // It writes the backend's config, so like setup it takes JSON from the app only.
  app.put('/api/rules', async (c) => {
    if (!fromApp(c)) return c.json({ error: 'Rules are accepted only as JSON from the gloss app' }, 403);
    const parsed = v.safeParse(SaveDecisionRulesSchema, await c.req.json().catch(() => undefined));
    if (!parsed.success) return c.json({ error: v.summarize(parsed.issues) }, 400);
    try {
      const state = await run(rulesState(parsed.output.sets));
      return state ? c.json(state) : c.json({ error: 'This backend keeps no decision rules' }, 404);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 500);
    }
  });

  // Rewrites the rules from a request in words; spends model tokens, so only the app may ask.
  app.post('/api/rules/edit', async (c) => {
    if (!fromApp(c)) return c.json({ error: 'Edits are accepted only as JSON from the gloss app' }, 403);
    const parsed = v.safeParse(EditRulesRequestSchema, await c.req.json().catch(() => undefined));
    if (!parsed.success) return c.json({ error: v.summarize(parsed.issues) }, 400);
    const edited = await run(
      editDecisionRules(parsed.output).pipe(
        Effect.map((result) => ({ ok: true as const, result })),
        Effect.catchTag('ModelError', (error) => Effect.succeed({ ok: false as const, message: error.message })),
      ),
      c.req.raw.signal,
    );
    return edited.ok ? c.json(edited.result) : c.json({ error: edited.message }, 502);
  });

  if (setup) {
    const failed = (c: Context, error: unknown) =>
      c.json({ error: error instanceof Error ? error.message : String(error) }, 500);

    app.get('/api/setup', async (c) => c.json(await setup.status()));

    // Each changes the backend's machine, so like logins they take JSON from the app only.
    app.post('/api/setup/github', async (c) => {
      if (!fromApp(c)) return c.json({ error: 'Setup is accepted only as JSON from the gloss app' }, 403);
      return setup.githubLogin().then(
        (login) => c.json(login, 201),
        (error) => failed(c, error),
      );
    });

    app.post('/api/setup/extension', async (c) => {
      if (!fromApp(c)) return c.json({ error: 'Setup is accepted only as JSON from the gloss app' }, 403);
      return setup.installNativeHost().then(
        () => c.body(null, 204),
        (error) => failed(c, error),
      );
    });

    app.post('/api/setup/judge', async (c) => {
      if (!fromApp(c)) return c.json({ error: 'Setup is accepted only as JSON from the gloss app' }, 403);
      const parsed = v.safeParse(JudgeKeyRequestSchema, await c.req.json().catch(() => undefined));
      if (!parsed.success) return c.json({ error: 'Enter a key' }, 400);
      return setup.saveJudgeKey(parsed.output.key).then(
        () => c.body(null, 202),
        (error) => failed(c, error),
      );
    });
  }

  app.get('/api/auto-tours', async (c) => {
    if (!autoTours) {
      return c.json({ error: 'This backend does not tour in the background' }, 404);
    }
    c.header('Cache-Control', 'no-store');
    return c.json({ enabled: await autoTours.enabled() });
  });

  // It writes the backend's config and spends model tokens, so it takes JSON from the app only.
  app.put('/api/auto-tours', async (c) => {
    if (!autoTours) {
      return c.json({ error: 'This backend does not tour in the background' }, 404);
    }
    if (!fromApp(c)) return c.json({ error: 'The switch is accepted only as JSON from the gloss app' }, 403);
    const parsed = v.safeParse(AutoToursStateSchema, await c.req.json().catch(() => undefined));
    if (!parsed.success) return c.json({ error: v.summarize(parsed.issues) }, 400);
    await autoTours.set(parsed.output.enabled);
    return c.json({ enabled: await autoTours.enabled() });
  });

  app.get('/api/update', async (c) => {
    if (!update) {
      return c.json({ error: 'This backend does not update itself' }, 404);
    }
    c.header('Cache-Control', 'no-store');
    return c.json(await update.status());
  });

  app.post('/api/update', async (c) => {
    if (!update) {
      return c.json({ error: 'This backend does not update itself' }, 404);
    }
    // An update runs pnpm and restarts the server, so like a login only the app may ask for one.
    if (!fromApp(c)) {
      return c.json({ error: 'Updates are accepted only as JSON from the gloss app' }, 403);
    }
    try {
      await update.apply();
      return c.body(null, 202);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 500);
    }
  });

  return app;
}

const MEDIA_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  svg: 'image/svg+xml',
};

function mediaType(path: string): string {
  return MEDIA_TYPES[path.slice(path.lastIndexOf('.') + 1).toLowerCase()] ?? 'application/octet-stream';
}
