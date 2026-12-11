import { it } from '@effect/vitest';
import { EventStreamError, type EventStreamsGithub } from '@gloss/core';
import type { GithubRef, PullEvent } from '@gloss/protocol';
import { Effect, Fiber, Stream } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect } from 'vitest';
import { PullEvents } from './pull-events.ts';

const pr = (number: number): GithubRef => ({ kind: 'github-pr', owner: 'o', repo: 'r', number });

/** A GitHub whose streams stay open with no events, or that refuses every subscription with `refuse`. */
function github(refuse?: EventStreamError) {
  const calls: string[] = [];
  const fake: EventStreamsGithub = {
    token: Effect.succeed('t'),
    subscribe: (ref) =>
      Effect.suspend(() => {
        calls.push(`subscribe #${ref.number}`);
        return refuse ? Effect.fail(refuse) : Effect.succeed({ id: `s${ref.number}`, eventsUrl: '' });
      }),
    unsubscribe: (subscription) => Effect.sync(() => void calls.push(`delete ${subscription.id}`)),
    open: () => Effect.succeed(Stream.never),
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
      expect(yield* first(pr(1), 5)).toEqual([unsupported]);
      expect(yield* first(pr(2), 5)).toEqual([unsupported]);
      expect(calls).toEqual(['subscribe #1']);
      yield* TestClock.adjust('2 hours');
      yield* first(pr(2), 5);
      expect(calls).toEqual(['subscribe #1', 'subscribe #2']);
    }).pipe(Effect.provide(PullEvents.layer({ github: fake, idleMs: 0, unsupportedMs: 60 * 60_000 })));
  });
});
