import {
  type EventStreamsGithub,
  githubEventStreams,
  type Inbox,
  pullChanges,
  type PullSnapshot,
  watchPull,
  type WatchOptions,
} from '@gloss/core';
import { type GithubRef, type PullChange, type PullEvent, serializeRef } from '@gloss/protocol';
import { Clock, Context, Effect, Layer, PubSub, RcMap, Stream } from 'effect';

export interface PullEventsOptions {
  github?: EventStreamsGithub;
  watch?: WatchOptions;
  /** How long a PR's subscription outlives its last page, so a reload does not subscribe again. */
  idleMs?: number;
  /** How long a 403 (no Event Streams for the account) stands before a page asks GitHub again. */
  unsupportedMs?: number;
}

/** A change to a PR, and where it was seen: GitHub Event Streams (`live`) or two inbox reads (`poll`). */
export interface PullChangeSeen {
  readonly ref: GithubRef;
  readonly change: PullChange;
  readonly from: 'live' | 'poll';
}

/** One PR's live feed: its watcher's events for every page on it, and what a page that joins late needs to hear. */
interface Feed {
  readonly events: PubSub.PubSub<PullEvent>;
  live: boolean;
  ended?: PullEvent;
}

/**
 * Every change to the PRs gloss follows, from two sources in one shape: GitHub Event Streams for
 * the PRs open in the app (seconds), and the inbox poll (Watch PRs, every few minutes) compared
 * read to read (`observe`, `pullChanges`). Pages hear their PR's changes from both (`watch`);
 * the background tours hear every change (`changes`).
 *
 * Each open PR has one GitHub subscription however many pages show it; it starts with the first
 * page and stops a little after the last one leaves. Where the account has no Event Streams
 * access, a page hears `pull.unsupported` and then only what the poll finds. While a PR's live
 * feed runs, its page takes from the poll only `activity`, which the feed cannot see, so a change
 * is not read twice.
 */
export class PullEvents extends Context.Service<
  PullEvents,
  {
    /** The PR's events while the stream is consumed: the live feed's, and the poll's changes. */
    watch(ref: GithubRef): Stream.Stream<PullEvent>;
    /** Every change seen from either source, for every PR. */
    readonly changes: Stream.Stream<PullChangeSeen>;
    /** Compares an inbox read with the last one and sends what moved. The first read of a PR sends nothing. */
    observe(inbox: Inbox): Effect.Effect<void>;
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
  const seen = yield* PubSub.unbounded<PullChangeSeen>();
  const send = (item: PullChangeSeen) => PubSub.publish(seen, item);
  /** The last inbox read of each PR, and the ref of each PR read. */
  let snapshots: ReadonlyMap<string, PullSnapshot> = new Map();
  const known = new Map<string, GithubRef>();

  const feeds = yield* RcMap.make({
    lookup: (key: string) =>
      Effect.gen(function* () {
        const ref = refs.get(key)!;
        const feed: Feed = { events: yield* PubSub.unbounded<PullEvent>(), live: false };
        yield* watchPull(ref, github, options.watch).pipe(
          Stream.runForEach((event) =>
            Effect.gen(function* () {
              if (event.type === 'pull.down') {
                // Polled changes reach the pages until the stream is back (`pull.live`, resumed).
                feed.live = false;
                return;
              }
              if (event.type === 'pull.live') {
                feed.live = true;
              } else if (event.type === 'pull.unsupported') {
                feed.live = false;
                feed.ended = event;
                if (/not enabled/i.test(event.reason)) {
                  unsupported = { reason: event.reason, until: (yield* Clock.currentTimeMillis) + unsupportedMs };
                }
              } else {
                yield* send({ ref, change: event.change, from: 'live' });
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

  /** The live feed's events for a page: what it is now, then what it says, up to its end. */
  const live = (ref: GithubRef) =>
    Effect.gen(function* () {
      if (unsupported && (yield* Clock.currentTimeMillis) < unsupported.until) {
        return {
          feed: undefined,
          events: Stream.make<PullEvent[]>({ type: 'pull.unsupported', reason: unsupported.reason }),
        };
      }
      const key = serializeRef(ref);
      refs.set(key, ref);
      const feed = yield* RcMap.get(feeds, key);
      // Subscribed before reading the state, so nothing published in between is missed.
      const subscription = yield* PubSub.subscribe(feed.events);
      const now: PullEvent[] = feed.ended ? [feed.ended] : feed.live ? [{ type: 'pull.live', resumed: false }] : [];
      const events = feed.ended
        ? Stream.fromIterable(now)
        : Stream.concat(Stream.fromIterable(now), Stream.fromSubscription(subscription)).pipe(
            Stream.takeUntil((event) => event.type === 'pull.unsupported'),
          );
      return { feed: feed as Feed | undefined, events };
    });

  return PullEvents.of({
    watch: (ref) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const key = serializeRef(ref);
          // Subscribed first, so a poll that lands while the live feed starts is not missed.
          const polled = yield* PubSub.subscribe(seen);
          const { feed, events } = yield* live(ref);
          const fromPoll = Stream.fromSubscription(polled).pipe(
            Stream.filter(
              (item) =>
                item.from === 'poll' && serializeRef(item.ref) === key && (item.change === 'activity' || !feed?.live),
            ),
            Stream.map((item): PullEvent => ({ type: 'pull.changed', change: item.change })),
          );
          return Stream.merge(events, fromPoll);
        }),
      ),
    changes: Stream.fromPubSub(seen),
    observe: (inbox) =>
      Effect.gen(function* () {
        const next = inbox.snapshots;
        if (!next) {
          return;
        }
        const before = snapshots;
        // A field this read could not see (a failed details batch) keeps its last value, so the
        // next read that sees it compares against that, not against nothing.
        snapshots = new Map([...next].map(([key, after]) => [key, { ...before.get(key), ...after }]));
        const refsOf = new Map(
          [...inbox.reviewRequested, ...inbox.reviewed, ...inbox.authored].flatMap((pr) =>
            pr.ref.kind === 'github-pr' ? [[serializeRef(pr.ref), pr.ref] as const] : [],
          ),
        );
        // A PR gone from every list was merged or closed (the searches hold open PRs only).
        for (const key of before.keys()) {
          const ref = known.get(key);
          if (!next.has(key) && ref) {
            yield* send({ ref, change: 'state', from: 'poll' });
          }
        }
        for (const [key, ref] of refsOf) {
          known.set(key, ref);
        }
        for (const [key, after] of next) {
          const previous = before.get(key);
          const ref = refsOf.get(key);
          if (!previous || !ref) {
            continue;
          }
          for (const change of pullChanges(previous, after)) {
            yield* send({ ref, change, from: 'poll' });
          }
        }
      }),
  });
});
