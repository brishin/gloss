import { it } from '@effect/vitest';
import type { GithubRef, PullEvent } from '@gloss/protocol';
import { Effect, Fiber, Stream } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, test } from 'vitest';
import {
  classifyFailure,
  EventStreamError,
  type EventStreamsGithub,
  STREAM_END,
  type StreamMessage,
  streamMessage,
  watchPull,
} from './github-events.ts';

const REF: GithubRef = { kind: 'github-pr', owner: 'o', repo: 'r', number: 1 };

const refused = (status: number, message = '') => new EventStreamError({ status, message });

/** One scripted connection: refused, or these messages and then the stream ends (or stays open). */
type Connection = EventStreamError | { messages: StreamMessage[]; hang?: boolean };

/** A GitHub that answers subscribes and opens from scripts, and records every call. */
function scripted(subscribes: (EventStreamError | undefined)[], connections: Connection[]) {
  const calls: string[] = [];
  let made = 0;
  const github: EventStreamsGithub = {
    token: Effect.succeed('t'),
    subscribe: () =>
      Effect.suspend(() => {
        const failure = subscribes.shift();
        calls.push(failure ? `subscribe ${failure.status}` : `subscribe sub${++made}`);
        return failure ? Effect.fail(failure) : Effect.succeed({ id: `sub${made}`, eventsUrl: `u${made}` });
      }),
    unsubscribe: (subscription) => Effect.sync(() => void calls.push(`delete ${subscription.id}`)),
    open: (subscription) =>
      Effect.suspend(() => {
        const next = connections.shift() ?? { messages: [], hang: true };
        calls.push(`open ${subscription.id}${next instanceof EventStreamError ? ` ${next.status}` : ''}`);
        if (next instanceof EventStreamError) {
          return Effect.fail(next);
        }
        const messages = Stream.fromIterable(next.messages);
        return Effect.succeed(next.hang ? Stream.concat(messages, Stream.never) : messages);
      }),
  };
  return { github, calls };
}

const event = (type: string, outcome?: string): StreamMessage => ({ type, ...(outcome ? { outcome } : {}) });
const HEAD = event('com.github.pull_request.head.changed.v1');
const REVIEW = event('com.github.pull_request.review.submitted.v1');

/** Runs the watcher, lets its waits pass, and returns what it emitted by then. */
const watch = (github: EventStreamsGithub, take: number) =>
  Effect.gen(function* () {
    const fiber = yield* watchPull(REF, github, { backoffMs: 1000 }).pipe(
      Stream.take(take),
      Stream.runCollect,
      Effect.forkChild,
    );
    for (let i = 0; i < 20; i++) {
      yield* TestClock.adjust('10 minutes');
    }
    return Array.from(yield* Fiber.join(fiber)) as PullEvent[];
  });

describe('watchPull', () => {
  it.effect('emits live, then each PR event as a change; ignores unknown types', () =>
    Effect.gen(function* () {
      const { github } = scripted([], [{ messages: [HEAD, event('com.github.other.v1'), REVIEW], hang: true }]);
      expect(yield* watch(github, 3)).toEqual([
        { type: 'pull.live', resumed: false },
        { type: 'pull.changed', change: 'head' },
        { type: 'pull.changed', change: 'review' },
      ]);
    }),
  );

  it.effect('an account without access hears unsupported once and the feed ends', () =>
    Effect.gen(function* () {
      const { github, calls } = scripted([refused(403, 'Event subscriptions are not enabled for this account')], []);
      expect(yield* watch(github, 10)).toEqual([
        { type: 'pull.unsupported', reason: 'Event subscriptions are not enabled for this account' },
      ]);
      expect(calls).toEqual(['subscribe 403']);
    }),
  );

  it.effect('reconnects on the same subscription when GitHub moves the stream or it drops', () =>
    Effect.gen(function* () {
      const { github, calls } = scripted(
        [],
        [{ messages: [event(STREAM_END, 'reconnect')] }, { messages: [] }, { messages: [HEAD], hang: true }],
      );
      // `pull.down` marks each lost connection, for the server to let polled changes through.
      expect(yield* watch(github, 6)).toEqual([
        { type: 'pull.live', resumed: false },
        { type: 'pull.down' },
        { type: 'pull.live', resumed: true },
        { type: 'pull.down' },
        { type: 'pull.live', resumed: true },
        { type: 'pull.changed', change: 'head' },
      ]);
      expect(calls.slice(0, 4)).toEqual(['subscribe sub1', 'open sub1', 'open sub1', 'open sub1']);
    }),
  );

  it.effect('subscribes again when the subscription ends or has expired (404 on open)', () =>
    Effect.gen(function* () {
      const { github, calls } = scripted(
        [],
        [{ messages: [event(STREAM_END, 'subscription_ended')] }, refused(404), { messages: [], hang: true }],
      );
      yield* watch(github, 2);
      expect(calls.slice(0, 5)).toEqual([
        'subscribe sub1',
        'open sub1',
        'subscribe sub2',
        'open sub2 404',
        'subscribe sub3',
      ]);
    }),
  );

  it.effect('retries a server error, then goes live as resumed', () =>
    Effect.gen(function* () {
      const { github } = scripted([refused(502)], [refused(503), { messages: [], hang: true }]);
      expect(yield* watch(github, 1)).toEqual([{ type: 'pull.live', resumed: false }]);
    }),
  );

  it.effect('deletes its subscription when the last reader stops', () =>
    Effect.gen(function* () {
      const { github, calls } = scripted([], [{ messages: [HEAD], hang: true }]);
      yield* watch(github, 2);
      expect(calls).toEqual(['subscribe sub1', 'open sub1', 'delete sub1']);
    }),
  );
});

describe('classifyFailure', () => {
  test.each([
    [403, '', false, 'stop'],
    [404, '', true, 'stop'],
    [404, '', false, 'resubscribe'],
    [422, 'Subscription limit exceeded', true, 'retry'],
    [422, 'Invalid resource_url', true, 'stop'],
    [401, '', false, 'retry'],
    [500, '', false, 'retry'],
    [undefined, 'fetch failed', false, 'retry'],
  ] as const)('%s %s (subscribing: %s) → %s', (status, message, subscribing, kind) => {
    expect(classifyFailure(new EventStreamError({ message, ...(status ? { status } : {}) }), subscribing).kind).toBe(
      kind,
    );
  });
});

describe('streamMessage', () => {
  test('takes the SSE event name, else the CloudEvent type, and the end outcome from either place', () => {
    expect(streamMessage({ event: 'com.github.x', data: '{"type":"ignored"}' })).toEqual({ type: 'com.github.x' });
    expect(streamMessage({ data: '{"specversion":"1.0","type":"com.github.y"}' })).toEqual({ type: 'com.github.y' });
    expect(streamMessage({ event: STREAM_END, data: '{"outcome":"reconnect"}' })).toEqual({
      type: STREAM_END,
      outcome: 'reconnect',
    });
    expect(streamMessage({ data: `{"type":"${STREAM_END}","data":{"outcome":"subscription_ended"}}` })).toEqual({
      type: STREAM_END,
      outcome: 'subscription_ended',
    });
    expect(streamMessage({ data: 'not json' })).toBeUndefined();
  });
});
