import { type EventStreamsGithub, githubEventStreams, watchPull, type WatchOptions } from '@gloss/core';
import { type GithubRef, type PullEvent, serializeRef } from '@gloss/protocol';
import { Clock, Context, Effect, Layer, PubSub, RcMap, Stream } from 'effect';

export interface PullEventsOptions {
  github?: EventStreamsGithub;
  watch?: WatchOptions;
  /** How long a PR's subscription outlives its last page, so a reload does not subscribe again. */
  idleMs?: number;
  /** How long a 403 (no Event Streams for the account) stands before a page asks GitHub again. */
  unsupportedMs?: number;
}

/** One PR's feed: its watcher's events for every page on it, and what a page that joins late needs to hear. */
interface Feed {
  readonly events: PubSub.PubSub<PullEvent>;
  live: boolean;
  ended?: PullEvent;
}

/**
 * Live changes to the PRs open in the app, from GitHub Event Streams. Each PR has one watcher
 * (one GitHub subscription, see `watchPull`) however many pages show it; it starts with the
 * first page and stops a little after the last one leaves. Where the account has no Event
 * Streams access, every page hears `pull.unsupported` at once until the next check, so the
 * app keeps its load-time reads and nothing else changes.
 */
export class PullEvents extends Context.Service<
  PullEvents,
  {
    /** The PR's events while the stream is consumed; ends after `pull.unsupported`. */
    watch(ref: GithubRef): Stream.Stream<PullEvent>;
  }
>()('@gloss/server/PullEvents') {
  static layer(options: PullEventsOptions = {}): Layer.Layer<PullEvents> {
    return Layer.effect(PullEvents, makePullEvents(options));
  }
}

const makePullEvents = Effect.fnUntraced(function* (options: PullEventsOptions) {
  const github = options.github ?? githubEventStreams;
  const unsupportedMs = options.unsupportedMs ?? 60 * 60_000;
  /** Set by a 403: the account has no access, so no page subscribes until this time. */
  let unsupported: { reason: string; until: number } | undefined;
  /** The ref behind each feed's key, for its lookup. */
  const refs = new Map<string, GithubRef>();

  const feeds = yield* RcMap.make({
    lookup: (key: string) =>
      Effect.gen(function* () {
        const ref = refs.get(key)!;
        const feed: Feed = { events: yield* PubSub.unbounded<PullEvent>(), live: false };
        yield* watchPull(ref, github, options.watch).pipe(
          Stream.runForEach((event) =>
            Effect.gen(function* () {
              if (event.type === 'pull.live') {
                feed.live = true;
              } else if (event.type === 'pull.unsupported') {
                feed.live = false;
                feed.ended = event;
                if (/not enabled/i.test(event.reason)) {
                  unsupported = { reason: event.reason, until: (yield* Clock.currentTimeMillis) + unsupportedMs };
                }
              }
              yield* PubSub.publish(feed.events, event);
            }),
          ),
          Effect.forkScoped,
        );
        return feed;
      }),
    idleTimeToLive: options.idleMs ?? 30_000,
  });

  return PullEvents.of({
    watch: (ref) =>
      Stream.unwrap(
        Effect.gen(function* () {
          if (unsupported && (yield* Clock.currentTimeMillis) < unsupported.until) {
            return Stream.make<PullEvent[]>({ type: 'pull.unsupported', reason: unsupported.reason });
          }
          const key = serializeRef(ref);
          refs.set(key, ref);
          const feed = yield* RcMap.get(feeds, key);
          // Subscribed before reading the state, so nothing published in between is missed.
          const subscription = yield* PubSub.subscribe(feed.events);
          const now: PullEvent[] = feed.ended ? [feed.ended] : feed.live ? [{ type: 'pull.live', resumed: false }] : [];
          return Stream.concat(Stream.fromIterable(now), Stream.fromSubscription(subscription)).pipe(
            Stream.takeUntil((event) => event.type === 'pull.unsupported'),
          );
        }),
      ),
  });
});
