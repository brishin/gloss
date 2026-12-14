import { it } from '@effect/vitest';
import { EventStreamError, type EventStreamsGithub, type StreamMessage } from '@gloss/core';
import type { Inbox, PullSnapshot } from '@gloss/core';
import type { GithubRef, PullEvent, RecentTour } from '@gloss/protocol';
import { Effect, Fiber, Queue, Stream } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect } from 'vitest';
import { PullEvents } from './pull-events.ts';

const pr = (number: number): GithubRef => ({ kind: 'github-pr', owner: 'o', repo: 'r', number });

/** A GitHub whose streams stay open with no events, or that refuses every subscription with `refuse`. */
function github(refuse?: EventStreamError, live?: Queue.Queue<StreamMessage>) {
  const calls: string[] = [];
  const fake: EventStreamsGithub = {
    token: Effect.succeed('t'),
    subscribe: (ref) =>
      Effect.suspend(() => {
        calls.push(`subscribe #${ref.number}`);
        return refuse ? Effect.fail(refuse) : Effect.succeed({ id: `s${ref.number}`, eventsUrl: '' });
      }),
    unsubscribe: (subscription) => Effect.sync(() => void calls.push(`delete ${subscription.id}`)),
    open: () => Effect.succeed(live ? Stream.fromQueue(live) : Stream.never),
  };
  return { fake, calls };
}

const first = (ref: GithubRef, take = 1) =>
  PullEvents.use((events) => events.watch(ref).pipe(Stream.take(take), Stream.runCollect)).pipe(
    Effect.map((chunk) => Array.from(chunk) as PullEvent[]),
  );

describe('PullEvents', () => {
  it.effect('pages on one PR share its subscription; it is deleted once the last page has been gone a while', () => {
    const { fake, calls } = github();
    return Effect.gen(function* () {
      const a = yield* Effect.forkChild(first(pr(1)));
      const b = yield* Effect.forkChild(first(pr(1)));
      yield* TestClock.adjust('1 second');
      expect(yield* Fiber.join(a)).toEqual([{ type: 'pull.live', resumed: false }]);
      // A page that joins a live feed hears it is live without a new subscription.
      expect(yield* Fiber.join(b)).toEqual([{ type: 'pull.live', resumed: false }]);
      expect(calls).toEqual(['subscribe #1']);
      yield* TestClock.adjust('1 minute');
      expect(calls).toEqual(['subscribe #1', 'delete s1']);
    }).pipe(Effect.provide(PullEvents.layer({ github: fake, idleMs: 30_000 })));
  });

  it.effect('an account without access is not asked again for every PR', () => {
    const { fake, calls } = github(
      new EventStreamError({ status: 403, message: 'Event subscriptions are not enabled for this account' }),
    );
    const unsupported = { type: 'pull.unsupported', reason: 'Event subscriptions are not enabled for this account' };
    return Effect.gen(function* () {
      expect(yield* first(pr(1))).toEqual([unsupported]);
      expect(yield* first(pr(2))).toEqual([unsupported]);
      expect(calls).toEqual(['subscribe #1']);
      yield* TestClock.adjust('2 hours');
      yield* first(pr(2));
      expect(calls).toEqual(['subscribe #1', 'subscribe #2']);
    }).pipe(Effect.provide(PullEvents.layer({ github: fake, idleMs: 0, unsupportedMs: 60 * 60_000 })));
  });
});

/** An inbox read holding these PRs, each with its snapshot. */
const read = (pulls: Record<number, Partial<PullSnapshot>>): Inbox => {
  const entries = Object.entries(pulls).map(([number, snapshot]) => ({ number: Number(number), snapshot }));
  return {
    reviewRequested: entries.map(({ number }) => ({ ref: pr(number), title: '', updatedAt: '' }) as RecentTour),
    reviewed: [],
    authored: [],
    snapshots: new Map(
      entries.map(({ number, snapshot }) => [`github:o/r#${number}`, { updatedAt: 't1', state: 'open', ...snapshot }]),
    ),
  };
};

describe('PullEvents, the poll half', () => {
  const refused = new EventStreamError({
    status: 403,
    message: 'Event subscriptions are not enabled for this account',
  });

  it.effect('without Event Streams, a page still hears what two inbox reads differ by', () => {
    const { fake } = github(refused);
    return Effect.gen(function* () {
      const events = yield* PullEvents;
      const page = yield* Effect.forkChild(first(pr(1), 3));
      yield* TestClock.adjust('1 second');
      yield* events.observe(read({ 1: { head: 'a' }, 2: {} }));
      yield* events.observe(read({ 1: { head: 'b', updatedAt: 't2' }, 2: { updatedAt: 't2' } }));
      yield* events.observe(read({ 1: { head: 'b', updatedAt: 't3' }, 2: { updatedAt: 't2' } }));
      expect(yield* Fiber.join(page)).toEqual([
        { type: 'pull.unsupported', reason: 'Event subscriptions are not enabled for this account' },
        { type: 'pull.changed', change: 'head' },
        { type: 'pull.changed', change: 'activity' },
      ]);
    }).pipe(Effect.provide(PullEvents.layer({ github: fake, idleMs: 0 })));
  });

  it.effect('while the live feed runs, a page takes from the poll only the activity the feed cannot see', () => {
    return Effect.gen(function* () {
      const live = yield* Queue.unbounded<StreamMessage>();
      const { fake } = github(undefined, live);
      return yield* Effect.gen(function* () {
        const events = yield* PullEvents;
        const page = yield* Effect.forkChild(first(pr(1), 3));
        yield* TestClock.adjust('1 second');
        yield* events.observe(read({ 1: { head: 'a' } }));
        yield* Queue.offer(live, { type: 'com.github.pull_request.head.changed.v1' });
        yield* TestClock.adjust('1 second');
        // The poll sees the same push later, then a comment.
        yield* events.observe(read({ 1: { head: 'b', updatedAt: 't2' } }));
        yield* events.observe(read({ 1: { head: 'b', updatedAt: 't3' } }));
        expect(yield* Fiber.join(page)).toEqual([
          { type: 'pull.live', resumed: false },
          { type: 'pull.changed', change: 'head' },
          { type: 'pull.changed', change: 'activity' },
        ]);
      }).pipe(Effect.provide(PullEvents.layer({ github: fake, idleMs: 0 })));
    });
  });

  it.effect('a read that could not see a field (failed details) keeps its last value to compare with', () => {
    const { fake } = github(refused);
    return Effect.gen(function* () {
      const events = yield* PullEvents;
      const page = yield* Effect.forkChild(first(pr(1), 2));
      yield* TestClock.adjust('1 second');
      yield* events.observe(read({ 1: { checks: 'pending' } }));
      yield* events.observe(read({ 1: {} }));
      yield* events.observe(read({ 1: { checks: 'passing' } }));
      expect((yield* Fiber.join(page)).at(-1)).toEqual({ type: 'pull.changed', change: 'checks' });
    }).pipe(Effect.provide(PullEvents.layer({ github: fake, idleMs: 0 })));
  });

  it.effect('a PR gone from every inbox list (merged or closed) is a state change', () => {
    const { fake } = github(refused);
    return Effect.gen(function* () {
      const events = yield* PullEvents;
      const page = yield* Effect.forkChild(first(pr(1), 2));
      yield* TestClock.adjust('1 second');
      yield* events.observe(read({ 1: {}, 2: {} }));
      yield* events.observe(read({ 2: {} }));
      expect((yield* Fiber.join(page)).at(-1)).toEqual({ type: 'pull.changed', change: 'state' });
    }).pipe(Effect.provide(PullEvents.layer({ github: fake, idleMs: 0 })));
  });
});

describe('PullEvents, while the live stream is down', () => {
  it.effect('lets the poll changes through until the stream is back', () =>
    Effect.gen(function* () {
      const live = yield* Queue.unbounded<StreamMessage>();
      let opens = 0;
      const { fake } = github(undefined, live);
      // The first connection ends at once (a drop); the next ones fail until later.
      const flaky: EventStreamsGithub = {
        ...fake,
        open: () =>
          ++opens === 1
            ? Effect.succeed(Stream.empty)
            : Effect.fail(new EventStreamError({ status: 502, message: 'bad gateway' })),
      };
      return yield* Effect.gen(function* () {
        const events = yield* PullEvents;
        const page = yield* Effect.forkChild(first(pr(1), 2));
        yield* TestClock.adjust('100 millis');
        yield* events.observe(read({ 1: { head: 'a' } }));
        yield* events.observe(read({ 1: { head: 'b', updatedAt: 't2' } }));
        expect(yield* Fiber.join(page)).toEqual([
          { type: 'pull.live', resumed: false },
          { type: 'pull.changed', change: 'head' },
        ]);
      }).pipe(Effect.provide(PullEvents.layer({ github: flaky, idleMs: 0, watch: { backoffMs: 60_000 } })));
    }),
  );
});
