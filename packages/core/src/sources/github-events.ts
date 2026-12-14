import { type GithubRef, type PullChange, type PullEvent, parseSseMessages } from '@gloss/protocol';
import { Data, Duration, Effect, Queue, type Scope, Stream } from 'effect';
import { run } from './exec.ts';

/**
 * GitHub Event Streams (public preview): a subscription per PR, then a server-sent event stream
 * of what moves on it. Access is per account; GitHub answers 403 where it is not enabled.
 * https://docs.github.com/en/integrations/how-tos/using-github-event-streams
 */

/** The PR event types followed, and the change each one means. */
export const PULL_EVENT_TYPES: Readonly<Record<string, PullChange>> = {
  'com.github.pull_request.head.changed.v1': 'head',
  'com.github.pull_request.state.changed.v1': 'state',
  'com.github.pull_request.review.submitted.v1': 'review',
  'com.github.pull_request.check_suite.status.changed.v1': 'checks',
  'com.github.pull_request.merge_conflict.v1': 'conflict',
};

/** The last event of a stream; its `outcome` says whether to reconnect or subscribe again. */
export const STREAM_END = 'github.stream.end';

/** A refused or failed GitHub call: `status` is the HTTP status, if GitHub answered. */
export class EventStreamError extends Data.TaggedError('EventStreamError')<{
  message: string;
  status?: number;
  /** Seconds GitHub asked to wait (`Retry-After`). */
  retryAfter?: number;
}> {}

export interface EventSubscription {
  id: string;
  eventsUrl: string;
}

/** One message of the events stream: its type (the SSE `event:` or the CloudEvent's `type`) and, for the end, its outcome. */
export interface StreamMessage {
  type: string;
  outcome?: string;
}

/** The GitHub calls the watcher makes; tests swap in a script. */
export interface EventStreamsGithub {
  /** A token for the `gh` login, read again before each connection so a refreshed one is used. */
  readonly token: Effect.Effect<string, EventStreamError>;
  subscribe(ref: GithubRef, token: string): Effect.Effect<EventSubscription, EventStreamError>;
  unsubscribe(subscription: EventSubscription, token: string): Effect.Effect<void>;
  /** Opens the events stream; the effect succeeds once GitHub accepted it, and the scope holds the connection. */
  open(
    subscription: EventSubscription,
    token: string,
  ): Effect.Effect<Stream.Stream<StreamMessage, EventStreamError>, EventStreamError, Scope.Scope>;
}

/**
 * What `watchPull` emits: the page's `PullEvent`s, and `pull.down` when a live connection is lost
 * (until the next `pull.live`), for the server alone: it lets polled changes through meanwhile.
 */
export type WatchEvent = PullEvent | { type: 'pull.down' };

export interface WatchOptions {
  /** The first wait after a failure, doubled after each failure in a row. */
  backoffMs?: number;
  /** The longest wait between attempts. */
  maxBackoffMs?: number;
}

/** What a failed attempt means for the watcher. */
type Failed =
  /** No feed here: the account has no access, or the PR is out of reach. */
  | { kind: 'stop'; reason: string }
  /** The subscription is gone (expired): subscribe again. */
  | { kind: 'resubscribe' }
  /** Worth trying again later. */
  | { kind: 'retry'; afterMs?: number };

/** How the watcher reads a refused call; `subscribing` because a 404 there means the PR, not the subscription. */
export function classifyFailure(error: EventStreamError, subscribing: boolean): Failed {
  switch (error.status) {
    case 403:
      return { kind: 'stop', reason: error.message || 'Event subscriptions are not enabled for this account' };
    case 404:
      return subscribing
        ? { kind: 'stop', reason: error.message || 'GitHub cannot reach this pull request' }
        : { kind: 'resubscribe' };
    case 422:
      // Over the 100 subscriptions: others may end; a bad resource or type will not change.
      return /limit/i.test(error.message)
        ? { kind: 'retry', afterMs: 60_000 }
        : { kind: 'stop', reason: error.message || 'GitHub refused the subscription' };
    default:
      return { kind: 'retry', ...(error.retryAfter !== undefined ? { afterMs: error.retryAfter * 1000 } : {}) };
  }
}

/** The wait before the next attempt: exponential with jitter, so tabs and PRs do not reconnect in step. */
const jittered = (ms: number) => Math.round(ms * (0.5 + Math.random() / 2));

/**
 * Follows one PR on GitHub Event Streams for as long as the stream is consumed: subscribes, emits
 * `pull.live` once the stream is open (again), `pull.changed` for each PR event, reconnects on a
 * drop or when GitHub ends the stream to move it, and subscribes again when the subscription
 * expires (after 24 hours). Events are not replayed across a gap, so a `pull.live` after one says
 * `resumed`. Where GitHub offers no stream it emits `pull.unsupported` and ends. Interrupting it
 * deletes the subscription.
 */
export function watchPull(
  ref: GithubRef,
  github: EventStreamsGithub,
  options: WatchOptions = {},
): Stream.Stream<WatchEvent> {
  const backoffMs = options.backoffMs ?? 1000;
  const maxBackoffMs = options.maxBackoffMs ?? 120_000;
  return Stream.callback<WatchEvent>((queue) =>
    Effect.gen(function* () {
      let subscription: EventSubscription | undefined;
      let token: string | undefined;
      yield* Effect.addFinalizer(() => (subscription && token ? github.unsubscribe(subscription, token) : Effect.void));
      let resumed = false;
      let failures = 0;
      /** A connection is open and said `pull.live`. */
      let up = false;

      /** One connection: subscribes if needed, then reads the stream until it ends; says what to do next. */
      const connect = Effect.gen(function* () {
        token = yield* github.token;
        let subscribing = false;
        const attempt = Effect.gen(function* () {
          if (!subscription) {
            subscribing = true;
            subscription = yield* github.subscribe(ref, token!);
            subscribing = false;
          }
          const messages = yield* github.open(subscription, token!);
          yield* Queue.offer(queue, { type: 'pull.live', resumed });
          resumed = true;
          up = true;
          failures = 0;
          let outcome: string | undefined;
          yield* Stream.runForEachWhile(messages, (message) =>
            Effect.gen(function* () {
              if (message.type === STREAM_END) {
                outcome = message.outcome;
                return false;
              }
              const change = PULL_EVENT_TYPES[message.type];
              if (change) {
                yield* Queue.offer(queue, { type: 'pull.changed', change });
              }
              return true;
            }),
          );
          return outcome;
        }).pipe(Effect.scoped);
        return yield* attempt.pipe(
          Effect.map((outcome): Failed | 'reconnect' =>
            // `subscription_ended`: expired, or access lost (the next subscribe tells which).
            outcome === 'subscription_ended' ? { kind: 'resubscribe' } : 'reconnect',
          ),
          Effect.catchTag('EventStreamError', (error) => Effect.succeed(classifyFailure(error, subscribing))),
        );
      }).pipe(Effect.catchTag('EventStreamError', (error) => Effect.succeed(classifyFailure(error, false))));

      while (true) {
        const next = yield* connect;
        if (up) {
          up = false;
          yield* Queue.offer(queue, { type: 'pull.down' });
        }
        if (next === 'reconnect') {
          // GitHub moved the stream (or it dropped after working): back soon, with jitter.
          yield* Effect.sleep(Duration.millis(jittered(backoffMs)));
          continue;
        }
        if (next.kind === 'stop') {
          if (subscription && token) {
            yield* github.unsubscribe(subscription, token);
          }
          subscription = undefined;
          yield* Queue.offer(queue, { type: 'pull.unsupported', reason: next.reason });
          yield* Queue.end(queue);
          return;
        }
        if (next.kind === 'resubscribe') {
          // An expired subscription needs no delete; a new one may still be refused (403/404).
          subscription = undefined;
          continue;
        }
        failures++;
        yield* Effect.sleep(
          Duration.millis(next.afterMs ?? jittered(Math.min(maxBackoffMs, backoffMs * 2 ** (failures - 1)))),
        );
      }
    }),
  );
}

const API = 'https://api.github.com';

async function githubError(response: Response): Promise<EventStreamError> {
  const body = await response.text().catch(() => '');
  let message = body || `${response.status} ${response.statusText}`;
  try {
    const parsed = JSON.parse(body) as { message?: unknown };
    if (typeof parsed.message === 'string') {
      message = parsed.message;
    }
  } catch {
    // Not JSON: keep the body.
  }
  const retryAfter = Number(response.headers.get('retry-after'));
  return new EventStreamError({
    message,
    status: response.status,
    ...(Number.isFinite(retryAfter) && retryAfter > 0 ? { retryAfter } : {}),
  });
}

const networkError = (cause: unknown) =>
  new EventStreamError({ message: cause instanceof Error ? cause.message : String(cause) });

const headers = (token: string, accept = 'application/vnd.github+json') => ({
  Authorization: `Bearer ${token}`,
  Accept: accept,
  'X-GitHub-Api-Version': '2022-11-28',
});

/** A stream message's type: the SSE `event:` field, else the CloudEvent's own `type`. */
export function streamMessage(message: { event?: string; data: string }): StreamMessage | undefined {
  let data: { type?: unknown; outcome?: unknown; data?: { outcome?: unknown } } = {};
  try {
    data = JSON.parse(message.data) as typeof data;
  } catch {
    // A message that is not JSON still has its `event:` type.
  }
  const type = message.event ?? (typeof data.type === 'string' ? data.type : undefined);
  if (!type) {
    return undefined;
  }
  const outcome = data.outcome ?? data.data?.outcome;
  return { type, ...(typeof outcome === 'string' ? { outcome } : {}) };
}

/** Event Streams on github.com through the `gh` login's token. */
export const githubEventStreams: EventStreamsGithub = {
  token: Effect.tryPromise({
    try: (signal) => run('gh', ['auth', 'token', '--hostname', 'github.com'], { signal }),
    catch: networkError,
  }).pipe(Effect.map((token) => token.trim())),

  subscribe: (ref, token) =>
    Effect.tryPromise({
      try: (signal) =>
        fetch(`${API}/event-subscriptions`, {
          method: 'POST',
          headers: { ...headers(token), 'Content-Type': 'application/json' },
          body: JSON.stringify({
            resource_url: `https://github.com/${ref.owner}/${ref.repo}/pull/${ref.number}`,
            event_types: Object.keys(PULL_EVENT_TYPES),
          }),
          signal,
        }),
      catch: networkError,
    }).pipe(
      Effect.flatMap((response) =>
        response.ok
          ? Effect.tryPromise({
              try: () => response.json() as Promise<{ id: string; events_url: string }>,
              catch: networkError,
            })
          : Effect.flatMap(
              Effect.promise(() => githubError(response)),
              Effect.fail,
            ),
      ),
      Effect.map((body) => ({ id: body.id, eventsUrl: body.events_url })),
    ),

  unsubscribe: (subscription, token) =>
    Effect.tryPromise((signal) =>
      fetch(`${API}/event-subscriptions/${encodeURIComponent(subscription.id)}`, {
        method: 'DELETE',
        headers: headers(token),
        signal,
      }),
    ).pipe(Effect.timeout('10 seconds'), Effect.ignore),

  open: (subscription, token) =>
    Effect.gen(function* () {
      // Held by the scope: closing it ends the connection, even mid-read.
      const controller = yield* Effect.acquireRelease(
        Effect.sync(() => new AbortController()),
        (controller) => Effect.sync(() => controller.abort()),
      );
      const response = yield* Effect.tryPromise({
        try: () =>
          fetch(subscription.eventsUrl, { headers: headers(token, 'text/event-stream'), signal: controller.signal }),
        catch: networkError,
      });
      if (!response.ok || !response.body) {
        return yield* Effect.flatMap(
          Effect.promise(() => githubError(response)),
          Effect.fail,
        );
      }
      return Stream.fromAsyncIterable(parseSseMessages(response.body), networkError).pipe(
        Stream.map(streamMessage),
        Stream.filter((message): message is StreamMessage => message !== undefined),
      );
    }),
};
