import * as v from 'valibot';

/**
 * What moved on a PR, as GitHub Event Streams reports it: a push (`head`), merged, closed,
 * reopened or draft toggled (`state`), a review or review comment (`review`), a check suite
 * finished (`checks`), a merge conflict found (`conflict`). GitHub's events say only that
 * something changed: the app reads the PR again to see what.
 */
export const PullChangeSchema = v.picklist(['head', 'state', 'review', 'checks', 'conflict']);
export type PullChange = v.InferOutput<typeof PullChangeSchema>;

/**
 * The backend's live feed for one open PR (`/api/pulls/events`).
 * - `pull.live`: the feed is (again) listening. `resumed` is set after a gap (a dropped stream,
 *   an expired subscription), when changes may have been missed: read the PR again.
 * - `pull.changed`: something moved on the PR.
 * - `pull.unsupported`: GitHub offers no feed here (the account has no Event Streams access, or
 *   the PR is out of reach); the feed ends and the page stays as it is.
 */
export const PullEventSchema = v.variant('type', [
  v.object({ type: v.literal('pull.live'), resumed: v.boolean() }),
  v.object({ type: v.literal('pull.changed'), change: PullChangeSchema }),
  v.object({ type: v.literal('pull.unsupported'), reason: v.string() }),
]);
export type PullEvent = v.InferOutput<typeof PullEventSchema>;

export const parsePullEvent = (json: unknown): PullEvent => v.parse(PullEventSchema, json);
