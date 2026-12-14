import type {
  DiffPayload,
  FileSummary,
  GroupView,
  ReviewRequest,
  ReviewVerdict,
  SourceRef,
  Stack,
  StackMember,
  TourEvent,
  TourState,
  GithubRef,
  PullEvent,
} from '@gloss/protocol';
import {
  describeRef,
  groupsInOrder,
  initialTourState,
  reduceTourEvent,
  reviewProblem,
  memberRef,
  serializeRef,
  tourFromState,
} from '@gloss/protocol';
import { type AskCmd, type AskModel, type AskMsg, askForDiff, emptyAsk, updateAsk } from './ask-model.ts';
import { emptyMerge, type MergeCmd, type MergeModel, type MergeMsg, updateMerge } from './merge-model.ts';
import {
  type CommentAnchor,
  emptyReview,
  type ReviewDraft,
  type SavedReview,
  composedBody,
  toReviewComments,
} from './review-draft.ts';
import {
  emptyReviewers,
  type ReviewersCmd,
  type ReviewersModel,
  type ReviewersMsg,
  updateReviewers,
} from './reviewers-model.ts';
import { readStops, type SideNote } from './side-notes.ts';
import {
  groupNode,
  initialSidebar,
  PR_NODE,
  setNodesOpen,
  type SidebarState,
  STACK_NODE,
  toggleNode,
} from './sidebar-tree.ts';
import { emptyThreads, type ThreadsCmd, type ThreadsModel, type ThreadsMsg, updateThreads } from './threads-model.ts';
import {
  defaultExpanded,
  hasWalkStop,
  isGeneratedFile,
  lfsImageOids,
  OVERVIEW,
  orderedFileIds,
  WALKTHROUGH,
  walkHomes,
} from './tour-view.ts';

/**
 * The tour page as an Elm program: one `Model`, changed only by `update`. Everything the
 * page does to the outside (the backend, the URL, scrolling, storage, the title) is a
 * `Cmd`, run by `tour-program.ts`.
 */

export type Connection = 'connecting' | 'streaming' | 'closed' | 'error';

export interface ConnectionError {
  title: string;
  message: string;
}

/** Where the reader is, as in the URL: `g` group key, `f` file id. */
export interface Position {
  g?: string;
  f?: string;
}

/**
 * What the scroll-spy read off the page: the group and file whose tops last crossed the
 * reading line. At the bottom of the page the last stops can never reach that line, so it
 * also lists the groups and files on screen there (`visible`), and a stop just jumped to
 * stays current while it is in view.
 */
export interface Spied {
  groupKey?: string;
  fileId?: string;
  visible?: { groupKeys: readonly string[]; fileIds: readonly string[] };
  /** The notes whose lines are on screen, and the last one above the middle of it. */
  notes?: { shown: readonly string[]; passed?: string };
}

export interface Model {
  ref: SourceRef;
  connection: Connection;
  connectionError?: ConnectionError;
  jobId?: string;
  tour: TourState;
  diff?: DiffPayload;
  /** The diff last asked for, so each one is fetched once. */
  diffRequested?: string;
  position: Position;
  /** A position from a reloaded or shared URL (or back/forward), until its section exists and has been scrolled to. */
  restoring?: Position;
  /** The file at the reading line (scroll-spy), or the one just jumped to. */
  activeFileId?: string;
  /** The note the reader stepped to or picked (`side-notes.ts`), while its lines are on screen. */
  activeNote?: string;
  /** The last note above the middle of the screen: where n/p step from when no note is current. */
  passedNote?: string;
  /** Files the reader expanded or collapsed themselves. */
  expanded: Readonly<Record<string, boolean>>;
  /** Files whose folded hunks the reader opened (`Section.skimHunks`). */
  unfolded: ReadonlySet<string>;
  /** Files marked viewed, kept per diff in this browser. */
  viewed: ReadonlySet<string>;
  navOpen: boolean;
  /** The reader hid the side rail (kept in this browser), giving the diffs and notes its width. */
  railHidden: boolean;
  helpOpen: boolean;
  sidebar: SidebarState;
  /** The GitHub review being written (PRs only). */
  review: ReviewDraft;
  /** The first key of a two-key shortcut (`r a`), until the second arrives. */
  chord?: 'r';
  /** The PR's stack, once the backend has walked it (PRs only). */
  stack?: Stack;
  /** Questions about the finished tour, answered by the model that wrote it. */
  ask: AskModel;
  /** The PR's comment threads already on GitHub (PRs only). */
  threads: ThreadsModel;
  /** The picker that asks for reviews (PRs only). */
  reviewers: ReviewersModel;
  /** The Merge panel in the top bar (PRs only). */
  merge: MergeModel;
  /** The page is a static export (`gloss export`): no backend, so nothing can run, ask or review. */
  exported: boolean;
  /** When GitHub reported a push to the PR since this tour was asked for (page clock): a re-run tours the new head. */
  pushed?: number;
}

export type Step = 1 | -1;

export type Msg =
  | { type: 'TourStarted'; jobId: string }
  | { type: 'EventReceived'; event: TourEvent }
  | { type: 'StreamClosed' }
  | { type: 'StreamFailed'; error: ConnectionError }
  | { type: 'DiffLoaded'; diff: DiffPayload }
  | { type: 'ViewedLoaded'; diffId: string; fileIds: readonly string[] }
  | { type: 'RerunClicked' }
  | { type: 'StopClicked' }
  | { type: 'UrlChanged'; position: Position }
  | { type: 'GroupSelected'; key: string }
  | { type: 'GroupStepped'; by: Step }
  | { type: 'StackLoaded'; stack: Stack }
  /** The backend's live feed for this PR (GitHub Event Streams); none where the account has no access. */
  /** `at`: when it arrived (page clock), so a re-run after a push skips a job older than the push. */
  | { type: 'PullEventReceived'; event: PullEvent; at: number }
  /**
   * A click on a PR row in the side rail: `offset` is how far below the rail's top the row
   * was, so the next page can put that PR's row back under the pointer.
   */
  | { type: 'RailOpened'; ref: SourceRef; offset: number }
  /** Shift+K/J: opens the next PR up the stack (the one built on this one) or the previous one. */
  | { type: 'StackStepped'; by: Step }
  /** `line` (new side) lands the jump on that line of the file's diff, when the diff shows it. */
  | { type: 'FileJumped'; fileId: string; line?: number }
  /** n/p: the next note or, in a file with none, the next file. */
  | { type: 'StopStepped'; by: Step }
  /** A click on a note, or on its number on the code path. */
  | { type: 'NoteSelected'; id: string }
  /** Escape: no note is current. */
  | { type: 'NoteCleared' }
  /** The reader scrolled (or the page moved under them): the position follows the page. */
  | { type: 'Scrolled'; spied: Spied }
  | { type: 'ExpandedToggled'; fileId: string }
  /** The reader opened the hunks a file folds as unimportant. */
  | { type: 'HunksUnfolded'; fileId: string }
  | { type: 'ViewedToggled'; fileId: string }
  /** `v`: marks the current file viewed and moves on, or unmarks it. */
  | { type: 'ActiveFileViewed' }
  | { type: 'NavToggled' }
  | { type: 'RailToggled' }
  | { type: 'NavClosed' }
  | { type: 'HelpSet'; open: boolean }
  | { type: 'HelpToggled' }
  | { type: 'PipelineOpened' }
  | { type: 'SidebarToggled'; node: string; deep: boolean }
  /** A click on a PR or group row: jumps there and unfolds it. */
  | { type: 'SidebarActivated'; node: string; key: string }
  | { type: 'QueryChanged'; query: string }
  /**
   * A key outside any text field, read against the model when it is handled: the second key
   * of a chord can arrive before the first has reached the model the keyboard sees.
   */
  | { type: 'KeyPressed'; key: string }
  | { type: 'ChordCancelled' }
  | { type: 'ReviewLoaded'; diffId: string; saved: SavedReview }
  /** `r`: opens the review panel on Approve, and the next key may pick another verdict. */
  | { type: 'ChordStarted'; chord: 'r' }
  /** Opens the review panel on a verdict (`r a`, `r n`, `r c`, or the Review button). */
  | { type: 'ReviewOpened'; verdict?: ReviewVerdict }
  | { type: 'ReviewClosed' }
  | { type: 'ReviewVerdictChanged'; verdict: ReviewVerdict }
  | { type: 'ReviewBodyChanged'; body: string }
  /** Sends the review; `verdict` sends it as that without the panel (`r y`). */
  | { type: 'ReviewSubmitted'; verdict?: ReviewVerdict }
  /** `diffId` is the diff the review was written on: an answer for an older one is ignored. */
  | { type: 'ReviewSent'; diffId: string; verdict: ReviewVerdict; url: string }
  | { type: 'ReviewFailed'; diffId: string; error: string }
  | { type: 'ReviewNoticeDismissed' }
  /** `quote` is the note the comment is written from, quoted at its top unless unchecked. */
  | { type: 'CommentStarted'; anchor: CommentAnchor; place?: string; quote?: string }
  | { type: 'CommentQuoteToggled' }
  | { type: 'CommentEdited'; id: string; place?: string }
  | { type: 'CommentBodyChanged'; body: string }
  | { type: 'CommentCancelled' }
  | { type: 'CommentSaved' }
  | { type: 'CommentRemoved'; id: string }
  /** The comment box's Ask: its lines become the question's context, and its text the question. */
  | { type: 'CommentAsked' }
  | AskMsg
  | ThreadsMsg
  | ReviewersMsg
  | MergeMsg;

/** Where a rail click left the rail: the PR it opened and its row's offset. */
export interface RailAnchor {
  key: string;
  offset: number;
}

export type Cmd =
  /** `pushedAt`: join a running job only if it started after this (page clock). */
  | { type: 'StartTour'; ref: SourceRef; force: boolean; pushedAt?: number }
  | { type: 'AbortTour'; jobId: string }
  | { type: 'FetchDiff'; diffId: string }
  /** Fetches the diff's LFS images in the background, so they show at once when the reader gets there. */
  | { type: 'PrefetchLfs'; diffId: string; oids: readonly string[] }
  | { type: 'LoadViewed'; diffId: string }
  | { type: 'SaveViewed'; diffId: string; fileIds: readonly string[] }
  /**
   * A jump to a group (click, j/k, a link) pushes a history entry, so back/forward step
   * through the stops; scrolling and n/p replace it.
   */
  | { type: 'Navigate'; position: Position; replace: boolean }
  /** Jumps are instant: the reader is going there, not watching the page slide. */
  | { type: 'ScrollToTop' }
  | { type: 'ScrollToGroup'; key: string }
  /**
   * After the next render, so an expanded file's header lands under the sticky bars; with a
   * `line` (new side), that line's row lands mid-screen instead, once its hunk has rendered.
   */
  | { type: 'ScrollToFile'; fileId: string; line?: number }
  /** Puts a note's first line mid-screen once its hunk has rendered; a note on no line shows its card. */
  | { type: 'ScrollToNote'; id: string; fileId?: string; line?: number; deleted?: boolean }
  /**
   * Takes the keyboard focus off a note or call that is not the current one: a clicked note keeps
   * the focus, and its focus ring reads as a second current note after a step.
   */
  | { type: 'ReleaseNoteFocus' }
  /** Scrolls to the group or file and holds it there while the page above it still grows. */
  | { type: 'RestoreGroup'; key: string }
  | { type: 'RestoreFile'; fileId: string }
  /** Reads the position off the page once it has rendered. */
  | { type: 'MeasurePosition' }
  | { type: 'SetTitle'; title: string }
  | { type: 'LoadReview'; diffId: string }
  | { type: 'SaveReview'; diffId: string; saved: SavedReview }
  | { type: 'SubmitReview'; diffId: string; request: ReviewRequest }
  | { type: 'FetchStack'; ref: GithubRef }
  /** Reads the PR's stack or threads again after a live change, a moment later so a burst of events reads it once. */
  | { type: 'RefreshPull'; ref: GithubRef; part: 'stack' | 'threads' }
  /** Keeps where a rail click left the rail, for the page it opens (session storage). */
  | { type: 'SaveRailAnchor'; anchor: RailAnchor }
  /**
   * Puts the side rail back the way the rail click that opened this page left it, with this
   * PR's row where the clicked row was, then scrolls the rail so that row is in view.
   */
  | { type: 'RestoreRailScroll'; ref: SourceRef }
  /** Scrolls the side rail just enough to show this PR's row (the stack can move it). */
  | { type: 'RevealRailRow' }
  /** Leaves this tour for another one. */
  | { type: 'OpenRef'; ref: SourceRef }
  /** Remembers in this browser whether the side rail is hidden. */
  | { type: 'SaveRail'; hidden: boolean }
  | { type: 'OpenPipeline'; ref: SourceRef; jobId?: string }
  | AskCmd
  | ThreadsCmd
  | ReviewersCmd
  | MergeCmd;

export type Next = readonly [Model, readonly Cmd[]];

export function initialModel(
  ref: SourceRef,
  position: Position,
  stack?: Stack,
  exported = false,
  railHidden = false,
): Model {
  return {
    ref,
    stack,
    connection: 'connecting',
    tour: initialTourState(),
    position,
    restoring: position.g !== undefined || position.f !== undefined ? position : undefined,
    expanded: {},
    unfolded: new Set(),
    viewed: new Set(),
    navOpen: false,
    railHidden,
    helpOpen: false,
    sidebar: initialSidebar,
    review: emptyReview,
    ask: emptyAsk,
    threads: emptyThreads,
    reviewers: emptyReviewers,
    merge: emptyMerge,
    exported,
  };
}

/**
 * `stack` is this PR's stack as an earlier page in this tab loaded it, so the rail opens with
 * it in place while the fresh one loads.
 */
export function init(ref: SourceRef, position: Position, stack?: Stack, exported = false, railHidden = false): Next {
  const model = initialModel(ref, position, stack, exported, railHidden);
  const fetchStack: Cmd[] =
    ref.kind === 'github-pr'
      ? [
          { type: 'FetchStack', ref },
          { type: 'FetchThreads', ref },
        ]
      : [];
  return settle(undefined, model, [
    { type: 'StartTour', ref, force: false },
    ...fetchStack,
    { type: 'RestoreRailScroll', ref },
  ]);
}

export const groupsOf = (model: Model): GroupView[] => groupsInOrder(model.tour);

/** The open group; a group can disappear while streaming (provisional groups give way to the model's), leaving the overview. */
export function currentGroup(model: Model, groups = groupsOf(model)): GroupView | undefined {
  return groups.find((group) => group.key === (model.position.g ?? OVERVIEW));
}

/** The section in view: a group, the walkthrough, or the overview. */
export const selectedKey = (model: Model, groups = groupsOf(model)): string =>
  currentGroup(model, groups)?.key ??
  (model.position.g === WALKTHROUGH && hasWalkStop(model.tour, groups) ? WALKTHROUGH : OVERVIEW);

/** Every stop down the page, in order, as j/k and the sub-bar step through them. */
export function tourStops(model: Model, groups = groupsOf(model)): { key: string; label: string }[] {
  return [
    { key: OVERVIEW, label: 'Overview' },
    ...(hasWalkStop(model.tour, groups) ? [{ key: WALKTHROUGH, label: 'Walkthrough' }] : []),
    ...groups,
  ];
}

/** Every file down the page, in reading order: the groups in tour order, each riskiest first. */
export const fileOrder = (groups: readonly GroupView[]): string[] => groups.flatMap(orderedFileIds);

export const groupOfFile = (groups: readonly GroupView[], fileId: string): GroupView | undefined =>
  groups.find((group) => group.fileIds.includes(fileId));

/** This PR as GitHub gave it when the page opened (its state, since when); undefined until the stack loads. */
/** The model with the PR as GitHub answered it, in its place in the stack. */
function withPull(model: Model, pull: StackMember | undefined): Model {
  return pull && model.stack
    ? {
        ...model,
        stack: {
          ...model.stack,
          members: model.stack.members.map((member) => (member.number === pull.number ? pull : member)),
        },
      }
    : model;
}

export function currentPull(model: Model): StackMember | undefined {
  const { ref, stack } = model;
  return ref.kind === 'github-pr' ? stack?.members.find((member) => member.number === ref.number) : undefined;
}

/**
 * A change to the PR, live or from the poll: reads again what it may have moved. A review
 * touches the threads and the reviewers' verdicts, other activity the threads and the review
 * requests, the rest the PR's state, checks and mergeability (all in the stack). After a gap in
 * the live feed anything may have moved.
 */
export function pullEvent(model: Model, event: PullEvent, at = 0): Next {
  const ref = actionRef(model);
  if (!ref || event.type === 'pull.unsupported' || (event.type === 'pull.live' && !event.resumed)) {
    return [model, []];
  }
  const change = event.type === 'pull.changed' ? event.change : undefined;
  // Not after a push: threads come anchored to the new head, while the page shows the old diff
  // until it is re-run (which reads them again).
  const threads = change === undefined || change === 'review' || change === 'activity';
  return [
    change === 'head' ? { ...model, pushed: at } : model,
    [
      { type: 'RefreshPull', ref, part: 'stack' },
      ...(threads ? [{ type: 'RefreshPull' as const, ref, part: 'threads' as const }] : []),
    ],
  ];
}

/** The PR that thread, reviewer and merge actions go to; none for a local diff or an exported page. */
function actionRef(model: Model): GithubRef | undefined {
  return model.ref.kind === 'github-pr' && !model.exported ? model.ref : undefined;
}

/** The PR `by` steps up (toward the top) or down the stack from this one, if there is one. */
export function stackNeighbour(model: Model, by: Step): SourceRef | undefined {
  const { ref, stack } = model;
  if (ref.kind !== 'github-pr' || !stack) {
    return undefined;
  }
  const at = stack.members.findIndex((member) => member.number === ref.number);
  const target = at < 0 ? undefined : stack.members[at + by];
  return target && memberRef(stack, target.number);
}

/** Reviews go to GitHub, so only a PR with its diff loaded can be reviewed. */
export const canReview = (model: Model): boolean =>
  !model.exported && model.ref.kind === 'github-pr' && model.tour.meta !== undefined;

/** Includes the moment between the job starting and its first event, so loading rows do not blink. */
export const isRunning = (model: Model): boolean =>
  model.tour.status === 'running' ||
  model.connection === 'connecting' ||
  (model.connection === 'streaming' && model.tour.status === 'idle');

export function pageTitle(model: Model): string {
  return [currentGroup(model)?.label, model.tour.meta?.title ?? describeRef(model.ref), 'gloss']
    .filter(Boolean)
    .join(' · ');
}

export function isFileExpanded(
  model: Pick<Model, 'expanded' | 'viewed'>,
  group: GroupView | undefined,
  file: FileSummary,
): boolean {
  // A file the group's walk marks skippable starts folded; the rest follow the usual default.
  if (model.expanded[file.id] === undefined && group?.notes?.section?.skim?.includes(file.id)) {
    return false;
  }
  return model.expanded[file.id] ?? defaultExpanded(file, isGeneratedFile(group, file), model.viewed.has(file.id));
}

/** Keys typed into these elements are text, not shortcuts. */
export const EDITABLE = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])';

/** Keys that may be shortcuts, so the browser's own use of them is held back. */
export const SHORTCUT_KEYS: ReadonlySet<string> = new Set('jkJKonpxv?raycdq');

/** Questions can be asked once the tour is finished: the model answers from the whole tour. */
export const canAsk = (model: Model): boolean => !model.exported && model.tour.status === 'complete';

/** The shortcut for a key (listed in ShortcutHelp), or undefined to leave the key alone. */
export function keyToMsg(model: Model, key: string): Msg | undefined {
  if (model.helpOpen && key !== '?') {
    return undefined;
  }
  if (model.chord === 'r') {
    // Graphite's review chords. `r` has opened the panel on Approve; the next key picks the verdict.
    switch (key) {
      case 'a':
        return { type: 'ReviewOpened', verdict: 'APPROVE' };
      case 'y':
        return { type: 'ReviewSubmitted', verdict: 'APPROVE' };
      case 'n':
        return { type: 'ReviewOpened', verdict: 'REQUEST_CHANGES' };
      case 'c':
        return { type: 'ReviewOpened', verdict: 'COMMENT' };
      case 'Escape':
        return { type: 'ReviewClosed' };
      default:
        return { type: 'ChordCancelled' };
    }
  }
  if (model.review.open) {
    return undefined;
  }
  const active = model.activeFileId;
  switch (key) {
    case 'r':
      return canReview(model) && !model.review.sending ? { type: 'ChordStarted', chord: 'r' } : undefined;
    case 'j':
      return { type: 'GroupStepped', by: 1 };
    case 'k':
      return { type: 'GroupStepped', by: -1 };
    case 'K':
      return { type: 'StackStepped', by: 1 };
    case 'J':
      return { type: 'StackStepped', by: -1 };
    case 'o':
      return { type: 'GroupSelected', key: OVERVIEW };
    case 'n':
      return { type: 'StopStepped', by: 1 };
    case 'p':
      return { type: 'StopStepped', by: -1 };
    case 'x':
      return active ? { type: 'ExpandedToggled', fileId: active } : undefined;
    case 'v':
      return active ? { type: 'ActiveFileViewed' } : undefined;
    case '?':
      return { type: 'HelpToggled' };
    case 'd':
      return { type: 'PipelineOpened' };
    case 'q':
      return canAsk(model) || model.ask.open ? { type: 'AskToggled' } : undefined;
    case 'c':
      return model.threads.list?.length || model.threads.open ? { type: 'CommentsToggled' } : undefined;
    case 'Escape':
      return model.ask.open
        ? { type: 'AskClosed' }
        : model.threads.open
          ? { type: 'CommentsClosed' }
          : model.navOpen
            ? { type: 'NavClosed' }
            : model.activeNote
              ? { type: 'NoteCleared' }
              : undefined;
    default:
      return undefined;
  }
}

export function update(model: Model, msg: Msg): Next {
  const [next, cmds] = step(model, msg);
  return next === model && cmds.length === 0 ? [model, cmds] : settle(model, next, cmds, msg.type === 'UrlChanged');
}

function step(model: Model, msg: Msg): Next {
  switch (msg.type) {
    case 'AskToggled':
    case 'AskOpened':
    case 'AskClosed':
    case 'AskDraftChanged':
    case 'AskContextCleared':
    case 'AskSubmitted':
    case 'AskEventReceived':
    case 'AskStreamFailed':
    case 'AskStopClicked':
    case 'AskModelPicked':
    case 'AskLoaded': {
      const [ask, cmds] = updateAsk(model.ask, msg, canAsk(model) ? tourFromState(model.tour) : undefined);
      if (ask === model.ask) {
        return [model, cmds];
      }
      // Ask and Comments share the right edge: one opening closes the other.
      return [{ ...model, ask, threads: ask.open ? { ...model.threads, open: false } : model.threads }, cmds];
    }
    case 'ThreadsLoaded':
    case 'CommentsToggled':
    case 'CommentsClosed':
    case 'ResolvedShownToggled':
    case 'ThreadFoldToggled':
    case 'ReplyStarted':
    case 'ReplyChanged':
    case 'ReplyCancelled':
    case 'ReplySubmitted':
    case 'ReplySent':
    case 'ThreadResolveClicked':
    case 'ThreadResolved':
    case 'ThreadActionFailed': {
      const ref = actionRef(model);
      const [threads, cmds] = updateThreads(model.threads, msg, ref);
      if (threads === model.threads) {
        return [model, cmds];
      }
      return [{ ...model, threads, ask: threads.open ? { ...model.ask, open: false } : model.ask }, cmds];
    }
    case 'ReviewersOpened':
    case 'ReviewersClosed':
    case 'ReviewerQueryChanged':
    case 'ReviewersFound':
    case 'ReviewerAdded':
    case 'ReviewerRemoved':
    case 'ReviewersChanged':
    case 'ReviewersFailed': {
      const ref = actionRef(model);
      const next = updateReviewers(model.reviewers, msg, ref, currentPull(model));
      const refetch: Cmd[] = next.refetch && ref ? [{ type: 'FetchStack', ref }] : [];
      return [{ ...withPull(model, next.pull), reviewers: next.state }, [...next.cmds, ...refetch]];
    }
    case 'MergeOpened':
    case 'MergeClosed':
    case 'MergeClicked':
    case 'MergeDone':
    case 'MergeFailed': {
      const ref = actionRef(model);
      const next = updateMerge(model.merge, msg, ref, currentPull(model), model.tour.meta?.headSha);
      const refetch: Cmd[] = next.refetch && ref ? [{ type: 'FetchStack', ref }] : [];
      return [{ ...withPull(model, next.pull), merge: next.state }, [...next.cmds, ...refetch]];
    }
    case 'CommentAsked': {
      const composing = model.review.composing;
      if (!composing) {
        return [model, []];
      }
      const context = {
        fileId: composing.fileId,
        side: composing.side,
        from: composing.startLine ?? composing.line,
        to: composing.line,
      };
      const opened: Model = {
        ...model,
        review: { ...model.review, composing: undefined },
        threads: { ...model.threads, open: false },
        ask: { ...model.ask, open: true, context, draft: composing.body.trim() || model.ask.draft },
      };
      if (!composing.body.trim()) {
        return [opened, [{ type: 'FocusAsk' }]];
      }
      const [ask, cmds] = updateAsk(
        opened.ask,
        { type: 'AskSubmitted' },
        canAsk(model) ? tourFromState(model.tour) : undefined,
      );
      return [{ ...opened, ask }, [...cmds, { type: 'FocusAsk' }]];
    }
    case 'TourStarted':
      return [{ ...model, jobId: msg.jobId, connection: 'streaming' }, []];
    case 'EventReceived':
      return [{ ...model, tour: reduceTourEvent(model.tour, msg.event) }, []];
    case 'StreamClosed':
      return [{ ...model, connection: 'closed' }, []];
    case 'StreamFailed':
      return [{ ...model, connection: 'error', connectionError: msg.error }, []];
    case 'DiffLoaded':
      return msg.diff.id === model.tour.diffId ? [{ ...model, diff: msg.diff }, []] : [model, []];
    case 'ViewedLoaded':
      return msg.diffId === model.tour.diffId ? [{ ...model, viewed: new Set(msg.fileIds) }, []] : [model, []];
    case 'RerunClicked':
      return [
        { ...model, connection: 'connecting', connectionError: undefined, pushed: undefined },
        [
          // After a push the new head tours fresh anyway, and Watch PRs may already be touring it:
          // join a job started since the push, or the cached tour, instead of skipping the cache.
          // A job from before the push tours the old head, so it is replaced.
          model.pushed === undefined
            ? { type: 'StartTour', ref: model.ref, force: true }
            : { type: 'StartTour', ref: model.ref, force: false, pushedAt: model.pushed },
          // The fresh diff may have moved lines: anchor threads against GitHub's view of it.
          ...(model.ref.kind === 'github-pr' ? [{ type: 'FetchThreads' as const, ref: model.ref }] : []),
        ],
      ];
    case 'StopClicked':
      return [model, model.jobId ? [{ type: 'AbortTour', jobId: model.jobId }] : []];
    case 'UrlChanged': {
      const { g, f } = msg.position;
      if (g === model.position.g && f === model.position.f) {
        return [model, []];
      }
      return [{ ...model, position: { g, f }, restoring: { g, f } }, []];
    }
    case 'GroupSelected':
      return select(model, msg.key);
    case 'GroupStepped': {
      const groups = groupsOf(model);
      const stops = tourStops(model, groups).map((stop) => stop.key);
      const target = stops[stops.indexOf(selectedKey(model, groups)) + msg.by];
      return target ? select(model, target) : [model, []];
    }
    case 'StackLoaded':
      return [{ ...model, stack: msg.stack }, [{ type: 'RevealRailRow' }]];
    case 'PullEventReceived':
      return pullEvent(model, msg.event, msg.at);
    case 'RailOpened':
      // An export holds one PR of the stack, so the others stay where they are.
      return model.exported
        ? [model, []]
        : [
            model,
            [
              {
                type: 'SaveRailAnchor',
                anchor: { key: serializeRef(msg.ref), offset: msg.offset },
              },
              { type: 'OpenRef', ref: msg.ref },
            ],
          ];
    case 'StackStepped': {
      const target = model.exported ? undefined : stackNeighbour(model, msg.by);
      return target ? [model, [{ type: 'OpenRef', ref: target }]] : [model, []];
    }
    case 'FileJumped':
      return jump(model, msg.fileId, true, msg.line);
    case 'StopStepped': {
      const [stepped, cmds] = stepStop(model, msg.by);
      return [stepped, cmds.length > 0 ? [...cmds, { type: 'ReleaseNoteFocus' }] : cmds];
    }
    case 'NoteSelected': {
      const note = notesOf(model).find((candidate) => candidate.id === msg.id);
      return note ? jumpToNote(model, note) : [model, []];
    }
    case 'NoteCleared':
      return model.activeNote ? [{ ...model, activeNote: undefined }, []] : [model, []];
    case 'Scrolled':
      return scrolled(model, msg.spied);
    case 'ExpandedToggled': {
      const file = model.tour.files.find((candidate) => candidate.id === msg.fileId);
      if (!file) {
        return [model, []];
      }
      const expanded = isFileExpanded(model, groupOfFile(groupsOf(model), file.id), file);
      return [{ ...model, expanded: { ...model.expanded, [msg.fileId]: !expanded } }, []];
    }
    case 'HunksUnfolded':
      return [{ ...model, unfolded: new Set(model.unfolded).add(msg.fileId) }, []];
    case 'ViewedToggled':
      return toggleViewed(model, msg.fileId);
    case 'ActiveFileViewed': {
      const fileId = model.activeFileId;
      if (!fileId) {
        return [model, []];
      }
      const wasViewed = model.viewed.has(fileId);
      const [toggled, cmds] = toggleViewed(model, fileId);
      if (wasViewed) {
        return [toggled, cmds];
      }
      const [stepped, more] = stepFile(toggled, 1);
      return [stepped, [...cmds, ...more]];
    }
    case 'NavToggled':
      return [{ ...model, navOpen: !model.navOpen }, []];
    case 'RailToggled':
      return [
        { ...model, railHidden: !model.railHidden, navOpen: false },
        [{ type: 'SaveRail', hidden: !model.railHidden }],
      ];
    case 'NavClosed':
      return model.navOpen ? [{ ...model, navOpen: false }, []] : [model, []];
    case 'HelpSet':
      return model.helpOpen === msg.open ? [model, []] : [{ ...model, helpOpen: msg.open }, []];
    case 'PipelineOpened':
      return [model, [{ type: 'OpenPipeline', ref: model.ref, jobId: model.jobId }]];
    case 'HelpToggled':
      return [{ ...model, helpOpen: !model.helpOpen }, []];
    case 'SidebarToggled':
      return [{ ...model, sidebar: toggleNode(model.sidebar, groupsOf(model), msg.node, msg.deep) }, []];
    case 'SidebarActivated': {
      // A row is a way to its place on the page, even the current one; its chevron folds it.
      const [selected, cmds] = select(model, msg.key);
      return [{ ...selected, sidebar: setNodesOpen(selected.sidebar, [msg.node], true) }, cmds];
    }
    case 'QueryChanged':
      return [{ ...model, sidebar: { ...model.sidebar, query: msg.query } }, []];
    case 'KeyPressed': {
      const action = keyToMsg(model, msg.key);
      return action ? step(model, action) : [model, []];
    }
    case 'ChordStarted': {
      const [opened, cmds] = stepReview(model, { type: 'ReviewOpened', verdict: 'APPROVE' });
      return [{ ...opened, chord: msg.chord }, cmds];
    }
    case 'ChordCancelled':
      return model.chord ? [{ ...model, chord: undefined }, []] : [model, []];
    default:
      return stepReview(model.chord ? { ...model, chord: undefined } : model, msg);
  }
}

/** The review: a panel for the verdict and summary, and line comments that wait in it until it is sent. */
function stepReview(model: Model, msg: Msg): Next {
  const review = model.review;
  const set = (patch: Partial<ReviewDraft>): Model => ({ ...model, review: { ...review, ...patch } });
  switch (msg.type) {
    case 'ReviewLoaded':
      return msg.diffId === model.tour.diffId
        ? [set({ body: msg.saved.body, comments: msg.saved.comments }), []]
        : [model, []];
    case 'ReviewOpened':
      return canReview(model)
        ? [
            set({
              open: true,
              verdict: msg.verdict ?? review.verdict,
              problem: undefined,
              error: undefined,
              sent: undefined,
            }),
            [],
          ]
        : [model, []];
    case 'ReviewClosed':
      return review.open ? [set({ open: false }), []] : [model, []];
    case 'ReviewVerdictChanged':
      return [set({ verdict: msg.verdict, problem: undefined, error: undefined }), []];
    case 'ReviewBodyChanged':
      return save(set({ body: msg.body, problem: undefined }));
    case 'ReviewSubmitted': {
      const verdict = msg.verdict ?? review.verdict;
      const meta = model.tour.meta;
      const diffId = model.tour.diffId;
      if (model.ref.kind !== 'github-pr' || !meta || !diffId || review.sending) {
        return [model, []];
      }
      const request: ReviewRequest = {
        owner: model.ref.owner,
        repo: model.ref.repo,
        number: model.ref.number,
        verdict,
        body: review.body,
        comments: toReviewComments(review.comments),
        commitId: meta.headSha,
      };
      const problem = reviewProblem(request);
      if (problem) {
        return [set({ open: true, verdict, problem, sent: undefined }), []];
      }
      const sending = { body: review.body, ids: review.comments.map((comment) => comment.id) };
      return [
        set({ verdict, sending, problem: undefined, error: undefined, sent: undefined }),
        [{ type: 'SubmitReview', diffId, request }],
      ];
    }
    case 'ReviewSent': {
      if (msg.diffId !== model.tour.diffId || !review.sending) {
        return [model, []];
      }
      // Only what went out leaves the draft: words written while it was on its way stay.
      const sent = review.sending;
      return save(
        set({
          open: false,
          sending: undefined,
          body: review.body === sent?.body ? '' : review.body,
          comments: review.comments.filter((comment) => !sent?.ids.includes(comment.id)),
          sent: { verdict: msg.verdict, url: msg.url },
        }),
        // The review's line comments are threads on GitHub now, and the reviewer's face in the
        // head shows the verdict they just gave.
        model.ref.kind === 'github-pr'
          ? [
              { type: 'FetchThreads', ref: model.ref },
              { type: 'FetchStack', ref: model.ref },
            ]
          : [],
      );
    }
    case 'ReviewFailed':
      if (msg.diffId !== model.tour.diffId || !review.sending) {
        return [model, []];
      }
      return [set({ sending: undefined, open: true, error: msg.error }), []];
    case 'ReviewNoticeDismissed':
      return [set({ sent: undefined }), []];
    case 'CommentStarted':
      return canReview(model)
        ? [
            set({
              composing: {
                ...msg.anchor,
                body: '',
                place: msg.place,
                ...(msg.quote ? { quote: msg.quote, quoting: true } : {}),
              },
            }),
            [],
          ]
        : [model, []];
    case 'CommentEdited': {
      const draft = review.comments.find((comment) => comment.id === msg.id);
      return draft ? [set({ composing: { ...draft, editing: draft.id, place: msg.place } }), []] : [model, []];
    }
    case 'CommentBodyChanged':
      return review.composing ? [set({ composing: { ...review.composing, body: msg.body } }), []] : [model, []];
    case 'CommentQuoteToggled':
      return review.composing?.quote
        ? [set({ composing: { ...review.composing, quoting: !review.composing.quoting } }), []]
        : [model, []];
    case 'CommentCancelled':
      return review.composing ? [set({ composing: undefined }), []] : [model, []];
    case 'CommentSaved': {
      const composing = review.composing;
      const path = composing && model.tour.files.find((file) => file.id === composing.fileId)?.path;
      if (!composing || !path || !composing.body.trim()) {
        return [model, []];
      }
      const { editing, place: _place, quote: _quote, quoting: _quoting, ...anchor } = composing;
      const draft = {
        ...anchor,
        body: composedBody(composing),
        id: editing ?? `${anchor.fileId}:${anchor.side}:${anchor.line}:${Date.now()}`,
        path,
      };
      const comments = editing
        ? review.comments.map((comment) => (comment.id === editing ? draft : comment))
        : [...review.comments, draft];
      return save(set({ comments, composing: undefined }));
    }
    case 'CommentRemoved':
      return save(set({ comments: review.comments.filter((comment) => comment.id !== msg.id) }));
    default:
      return [model, []];
  }
}

/** Keeps the review's words in this browser, per diff, so a reload does not lose them. */
function save(model: Model, also: readonly Cmd[] = []): Next {
  const diffId = model.tour.diffId;
  const { body, comments } = model.review;
  return [model, [...(diffId ? [{ type: 'SaveReview' as const, diffId, saved: { body, comments } }] : []), ...also]];
}

/** Jumps to a group (or the overview) on the page. */
function select(model: Model, key: string): Next {
  const position = { g: key === OVERVIEW ? undefined : key, f: undefined };
  return [
    { ...model, navOpen: false, position, activeFileId: undefined, activeNote: undefined },
    [
      { type: 'Navigate', position, replace: false },
      key === OVERVIEW ? { type: 'ScrollToTop' } : { type: 'ScrollToGroup', key },
    ],
  ];
}

/** Jumps to a file (at `line`, if given), opening it; `push` makes a jump into another group a history entry. */
function jump(model: Model, fileId: string, push = false, line?: number): Next {
  const group = groupOfFile(groupsOf(model), fileId);
  const moved = group !== undefined && group.key !== selectedKey(model);
  const position = moved ? { g: group.key, f: undefined } : model.position;
  return [
    {
      ...model,
      navOpen: false,
      position,
      activeFileId: fileId,
      activeNote: undefined,
      expanded: { ...model.expanded, [fileId]: model.expanded[fileId] ?? true },
    },
    [
      ...(moved && push ? [{ type: 'Navigate', position, replace: false } as const] : []),
      line === undefined ? { type: 'ScrollToFile', fileId } : { type: 'ScrollToFile', fileId, line },
    ],
  ];
}

/** Every note down the page, in reading order. */
function notesOf(model: Model, groups = groupsOf(model)): SideNote[] {
  return readStops(model.tour, groups, walkHomes(groups)).flatMap((stop) => ('note' in stop ? [stop.note] : []));
}

/** Makes a note current and brings its lines mid-screen, opening its file. */
function jumpToNote(model: Model, note: SideNote): Next {
  const moved = note.groupKey !== selectedKey(model);
  const position = moved ? { g: note.groupKey, f: undefined } : model.position;
  const fileId = note.fileId;
  return [
    {
      ...model,
      navOpen: false,
      position,
      activeNote: note.id,
      passedNote: note.id,
      activeFileId: fileId ?? (moved ? undefined : model.activeFileId),
      // Also a file the reader collapsed: the note is about lines in it.
      expanded: fileId ? { ...model.expanded, [fileId]: true } : model.expanded,
    },
    [{ type: 'ScrollToNote', id: note.id, fileId, line: note.from, deleted: note.side === 'deletions' }],
  ];
}

/**
 * n/p walk every stop down the page, across groups: each note, and each file that has none.
 * With no note current they start from where the reader is: the last note above the middle of
 * the screen when it is in the current file, else the current file.
 */
function stepStop(model: Model, by: Step): Next {
  const groups = groupsOf(model);
  const stops = readStops(model.tour, groups, walkHomes(groups));
  const noteAt = (id: string | undefined) =>
    id === undefined ? -1 : stops.findIndex((stop) => 'note' in stop && stop.note.id === id);
  const fileOf = (stop: (typeof stops)[number]) => ('note' in stop ? stop.note.fileId : stop.fileId);
  const go = (index: number): Next => {
    const stop = stops[index];
    return !stop ? [model, []] : 'note' in stop ? jumpToNote(model, stop.note) : jump(model, stop.fileId);
  };
  const current = noteAt(model.activeNote);
  if (current >= 0) {
    return go(current + by);
  }
  const active = model.activeFileId;
  if (!active) {
    // At a group's head (or the overview): forward is the group's first stop.
    const group = currentGroup(model, groups);
    const first = group
      ? stops.findIndex((stop) =>
          'note' in stop ? stop.note.groupKey === group.key : group.fileIds.includes(stop.fileId),
        )
      : 0;
    return by > 0 ? go(first) : [model, []];
  }
  const passed = noteAt(model.passedNote);
  if (passed >= 0 && fileOf(stops[passed]!) === active) {
    return go(by > 0 ? passed + 1 : passed);
  }
  const first = stops.findIndex((stop) => fileOf(stop) === active);
  if (first < 0) {
    return [model, []];
  }
  // Still at the group's head (none of its notes is passed): its notes about the group come first.
  const group = groupOfFile(groups, active);
  const lead = stops.findIndex((stop) => 'note' in stop && stop.note.groupKey === group?.key);
  if (lead >= 0 && lead < first && passed < lead) {
    return go(by > 0 ? lead : lead - 1);
  }
  // A file's first note is still ahead; a file with none is itself the stop the reader is at.
  return go(by > 0 && 'note' in stops[first]! ? first : first + by);
}

/** `v` moves on to the next file down the page, across groups. */
function stepFile(model: Model, by: Step): Next {
  const groups = groupsOf(model);
  const order = fileOrder(groups);
  const at = model.activeFileId ? order.indexOf(model.activeFileId) : -1;
  const first = orderedFileIds(currentGroup(model, groups))[0] ?? order[0];
  const target = at === -1 ? (by > 0 ? first : undefined) : order[at + by];
  return target ? jump(model, target) : [model, []];
}

/**
 * The position follows the page as it scrolls. A group with no file at the reading line yet
 * (its summary is) makes its first file current, so x and v work as soon as it is reached.
 */
function scrolled(model: Model, { groupKey, fileId, visible, notes }: Spied): Next {
  // A position being restored is where the page is headed; what passes by on the way is not.
  if (model.restoring) {
    return [model, []];
  }
  const groups = groupsOf(model);
  const selected = selectedKey(model, groups);
  let key = groupKey ?? OVERVIEW;
  if (visible) {
    key = visible.groupKeys.includes(selected) ? selected : (visible.groupKeys.at(-1) ?? key);
  }
  const group = groups.find((candidate) => candidate.key === key);
  const order = orderedFileIds(group);
  const kept = model.activeFileId;
  const active =
    kept && visible?.fileIds.includes(kept) && order.includes(kept)
      ? kept
      : fileId && order.includes(fileId)
        ? fileId
        : order[0];
  const g = group?.key ?? (key === WALKTHROUGH && hasWalkStop(model.tour, groups) ? WALKTHROUGH : undefined);
  // A note stays current while its lines are on screen; the group it is in does not matter.
  const activeNote =
    model.activeNote && notes && !notes.shown.includes(model.activeNote) ? undefined : model.activeNote;
  const passedNote = notes ? notes.passed : model.passedNote;
  if (
    (g ?? OVERVIEW) === selected &&
    active === model.activeFileId &&
    activeNote === model.activeNote &&
    passedNote === model.passedNote
  ) {
    return [model, []];
  }
  return [
    {
      ...model,
      position: g === model.position.g ? model.position : { g, f: undefined },
      activeFileId: active,
      activeNote,
      passedNote,
    },
    [],
  ];
}

function toggleViewed(model: Model, fileId: string): Next {
  const viewed = new Set(model.viewed);
  if (!viewed.delete(fileId)) {
    viewed.add(fileId);
  }
  // Back to the default for the new viewed state: viewed files collapse, unviewed reopen.
  const { [fileId]: _, ...expanded } = model.expanded;
  const diffId = model.tour.diffId;
  return [{ ...model, viewed, expanded }, diffId ? [{ type: 'SaveViewed', diffId, fileIds: [...viewed] }] : []];
}

/**
 * What follows from any change, whatever caused it: fetch a new diff, load its viewed files,
 * unfold the sidebar to the current group, restore a position from the URL once it can be
 * shown, mirror the position into the URL, and keep the title.
 */
function settle(prev: Model | undefined, model: Model, cmds: readonly Cmd[], fromUrl = false): Next {
  let next = model;
  let out = [...cmds];
  const groups = groupsOf(next);
  const current = currentGroup(next, groups);
  const selected = current?.key ?? OVERVIEW;
  const prevGroups = prev && (prev.tour === next.tour ? groups : groupsOf(prev));
  const prevCurrent = prev && currentGroup(prev, prevGroups);
  const prevSelected = prev && (prevCurrent?.key ?? OVERVIEW);

  const diffId = next.tour.diffId;
  if (diffId && next.diff?.id !== diffId && next.diffRequested !== diffId) {
    next = { ...next, diffRequested: diffId };
    out.push({ type: 'FetchDiff', diffId });
  }
  if (diffId && prev?.tour.diffId !== diffId) {
    out.push({ type: 'LoadViewed', diffId }, { type: 'LoadReview', diffId });
    const [ask, askCmds] = askForDiff(next.ask, diffId);
    next = { ...next, ask };
    out.push(...askCmds);
    const oids = lfsImageOids(next.tour.files);
    if (oids.length) {
      out.push({ type: 'PrefetchLfs', diffId, oids });
    }
    // A draft belongs to the lines of the diff it was written on (and stays saved under it).
    if (prev?.tour.diffId) {
      next = { ...next, review: { ...emptyReview, sent: next.review.sent } };
    }
  }

  // Reaching a group (a jump, scrolling into it, history) unfolds the sidebar to it.
  if (prevSelected !== selected || prevCurrent?.category !== current?.category) {
    next = {
      ...next,
      sidebar: setNodesOpen(
        next.sidebar,
        current ? [STACK_NODE, PR_NODE, groupNode(current.key)] : [STACK_NODE, PR_NODE],
        true,
      ),
    };
  }

  if (next.restoring) {
    const [restored, more] = restore(next);
    next = restored;
    out.push(...more);
  }

  const scrolling = out.some((cmd) => SCROLLS.has(cmd.type));
  const order = fileOrder(groups);
  const prevOrder = prev ? fileOrder(prevGroups ?? []) : [];
  // The page grew or shrank under the reader (groups and hunks stream in): read where they are now.
  if (!scrolling && !next.restoring && (prevOrder.length !== order.length || prev?.diff !== next.diff)) {
    out.push({ type: 'MeasurePosition' });
  }

  // The file in view goes in the URL. A group's first file is left out: restoring it would
  // scroll past the group summary.
  if (!next.restoring) {
    const groupOrder = orderedFileIds(currentGroup(next, groups));
    const active = next.activeFileId;
    const f = active && groupOrder.includes(active) && active !== groupOrder[0] ? active : undefined;
    if (f !== next.position.f) {
      next = { ...next, position: { ...next.position, f } };
    }
  }
  // One URL write per change: a jump's history entry carries where it landed; anything else replaces.
  const navigations = out.filter((cmd) => cmd.type === 'Navigate');
  out = out.filter((cmd) => cmd.type !== 'Navigate');
  if (prev && !fromUrl && !samePosition(prev.position, next.position)) {
    const replace = navigations.every((cmd) => cmd.replace);
    out.push({ type: 'Navigate', position: next.position, replace });
  }

  const title = pageTitle(next);
  if (!prev || pageTitle(prev) !== title) {
    out.push({ type: 'SetTitle', title });
  }
  return [next, out];
}

const SCROLLS: ReadonlySet<Cmd['type']> = new Set([
  'ScrollToTop',
  'ScrollToGroup',
  'ScrollToFile',
  'ScrollToNote',
  'RestoreGroup',
  'RestoreFile',
]);

const samePosition = (a: Position, b: Position) => a.g === b.g && a.f === b.f;

/**
 * A file or group from the URL, once its section is on the page. Waits for the diff too:
 * files above it grow when their hunks arrive and would push it away. Gives up once a
 * finished tour turns out not to have it.
 */
function restore(model: Model): Next {
  const { g, f } = model.restoring ?? {};
  const groups = groupsOf(model);
  const settled = { ...model, restoring: undefined };
  const finished = model.tour.status !== 'idle' && !isRunning(model);
  if (f !== undefined) {
    const shown = fileOrder(groups).includes(f) && model.tour.files.some((file) => file.id === f);
    if (shown && model.diff) {
      const [jumped] = jump(settled, f);
      return [{ ...jumped, position: { ...jumped.position, f } }, [{ type: 'RestoreFile', fileId: f }]];
    }
    return [!shown && finished ? settled : model, []];
  }
  if (g === undefined) {
    return [{ ...settled, activeFileId: undefined }, [{ type: 'ScrollToTop' }]];
  }
  const shown = groups.some((group) => group.key === g) || (g === WALKTHROUGH && hasWalkStop(model.tour, groups));
  if (shown && model.diff) {
    return [{ ...settled, activeFileId: undefined }, [{ type: 'RestoreGroup', key: g }]];
  }
  return [!shown && finished ? settled : model, []];
}
