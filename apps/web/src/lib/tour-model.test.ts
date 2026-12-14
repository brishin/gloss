import type { DiffPayload, FileSummary, Stack, TourState } from '@gloss/protocol';
import { initialTourState } from '@gloss/protocol';
import { describe, expect, test } from 'vitest';
import { groupNode, isNodeOpen } from './sidebar-tree.ts';
import {
  type Cmd,
  init,
  initialModel,
  isRunning,
  keyToMsg,
  type Model,
  type Msg,
  currentPull,
  type Spied,
  update,
} from './tour-model.ts';
import { OVERVIEW, WALKTHROUGH } from './tour-view.ts';

const REF = { kind: 'github-pr', owner: 'o', repo: 'r', number: 1 } as const;

function file(id: string): FileSummary {
  return { id, path: `src/${id}.ts`, additions: 1, deletions: 0, isBinary: false, truncated: false } as FileSummary;
}

/** Two resolved groups: `a` holds f1, f2; `b` holds f3. */
function tour(overrides: Partial<TourState> = {}): TourState {
  return {
    ...initialTourState(),
    status: 'running',
    diffId: 'd1',
    files: ['f1', 'f2', 'f3'].map(file),
    resolved: [
      { key: 'a', label: 'Alpha', category: 'core', critical: false, fileIds: ['f1', 'f2'] },
      { key: 'b', label: 'Beta', category: 'tests', critical: false, fileIds: ['f3'] },
    ],
    ...overrides,
  } as TourState;
}

const DIFF = { id: 'd1', files: [] } as unknown as DiffPayload;

function model(overrides: Partial<Model> = {}): Model {
  return {
    ...initialModel(REF, {}),
    connection: 'streaming',
    tour: tour(),
    diff: DIFF,
    diffRequested: 'd1',
    ...overrides,
  };
}

/** Runs messages through `update`, returning the final model and every command along the way. */
function run(start: Model, ...msgs: Msg[]): [Model, Cmd[]] {
  let current = start;
  const cmds: Cmd[] = [];
  for (const msg of msgs) {
    const [next, out] = update(current, msg);
    current = next;
    cmds.push(...out);
  }
  return [current, cmds];
}

const types = (cmds: readonly Cmd[]) => cmds.map((cmd) => cmd.type);

describe('init', () => {
  test('starts the tour and holds the position from the URL until it can be shown', () => {
    const [start, cmds] = init(REF, { g: 'a', f: 'f2' });
    expect(cmds[0]).toEqual({ type: 'StartTour', ref: REF, force: false });
    expect(types(cmds)).toContain('SetTitle');
    expect(start.restoring).toEqual({ g: 'a', f: 'f2' });
    expect(start.connection).toBe('connecting');
    expect(init(REF, {})[0].restoring).toBeUndefined();
  });

  test('a PR fetches its stack; a local diff has none', () => {
    expect(init(REF, {})[1]).toContainEqual({ type: 'FetchStack', ref: REF });
    expect(init(REF, {})[1]).toContainEqual({ type: 'RestoreRailScroll', ref: REF });
    expect(types(init({ kind: 'local', repo: '/r', target: '' }, {})[1])).not.toContain('FetchStack');
  });
});

const scrolled = (spied: Spied): Msg => ({ type: 'Scrolled', spied });

describe('jumping', () => {
  test('a group jump pushes history, scrolls to the group and unfolds the sidebar to it', () => {
    const [next, cmds] = run(model({ activeFileId: 'f1' }), { type: 'GroupSelected', key: 'b' });
    expect(next.position).toEqual({ g: 'b', f: undefined });
    expect(next.activeFileId).toBeUndefined();
    expect(cmds.filter((cmd) => cmd.type === 'Navigate')).toEqual([
      { type: 'Navigate', position: { g: 'b', f: undefined }, replace: false },
    ]);
    expect(cmds).toContainEqual({ type: 'ScrollToGroup', key: 'b' });
    expect(isNodeOpen(next.sidebar, groupNode('b'))).toBe(true);
    expect(run(next, { type: 'GroupSelected', key: OVERVIEW })[1]).toContainEqual({ type: 'ScrollToTop' });
  });

  test('jumping to where the reader already is scrolls there without a new history entry', () => {
    const [, cmds] = run(model({ position: { g: 'a' } }), { type: 'GroupSelected', key: 'a' });
    expect(cmds).toContainEqual({ type: 'ScrollToGroup', key: 'a' });
    expect(types(cmds)).not.toContain('Navigate');
  });

  test('j and k walk overview → groups and stop at the ends', () => {
    const [atA] = run(model(), { type: 'GroupStepped', by: 1 });
    expect(atA.position.g).toBe('a');
    const [atB] = run(atA, { type: 'GroupStepped', by: 1 }, { type: 'GroupStepped', by: 1 });
    expect(atB.position.g).toBe('b');
    const [back] = run(atA, { type: 'GroupStepped', by: -1 }, { type: 'GroupStepped', by: -1 });
    expect(back.position.g).toBeUndefined();
  });

  test('a file in another group moves there at the file, with one history entry', () => {
    const [next, cmds] = run(model({ position: { g: 'a' } }), { type: 'FileJumped', fileId: 'f3' });
    expect(next.position.g).toBe('b');
    expect(next.activeFileId).toBe('f3');
    expect(types(cmds)).toContain('ScrollToFile');
    expect(types(cmds)).not.toContain('ScrollToGroup');
    expect(cmds.filter((cmd) => cmd.type === 'Navigate')).toEqual([
      { type: 'Navigate', position: { g: 'b', f: undefined }, replace: false },
    ]);
  });

  test('a jump to a line scrolls to that line of the file', () => {
    const [, cmds] = run(model({ position: { g: 'a' } }), { type: 'FileJumped', fileId: 'f3', line: 12 });
    expect(cmds).toContainEqual({ type: 'ScrollToFile', fileId: 'f3', line: 12 });
  });

  test('n and p walk every file down the page, across groups', () => {
    const [atF2] = run(model({ position: { g: 'a' }, activeFileId: 'f1' }), { type: 'StopStepped', by: 1 });
    expect(atF2.activeFileId).toBe('f2');
    const [atF3, cmds] = run(atF2, { type: 'StopStepped', by: 1 });
    expect(atF3.activeFileId).toBe('f3');
    expect(atF3.position.g).toBe('b');
    expect(cmds.filter((cmd) => cmd.type === 'Navigate').every((cmd) => cmd.type === 'Navigate' && cmd.replace)).toBe(
      true,
    );
    expect(run(atF3, { type: 'StopStepped', by: 1 })[0].activeFileId).toBe('f3');
    expect(run(model(), { type: 'StopStepped', by: 1 })[0].activeFileId).toBe('f1');
  });

  test('the walkthrough is a stop between the overview and the groups, only when the tour has one', () => {
    // A decision no group's walk reads, once the walks are written.
    const walk = { decision: 0, title: '', why: '', snippets: [], refs: [], links: [] };
    const walkthrough = { decisions: [walk], frames: [], steps: [] };
    const stages = { ...tour().stages, notes: { state: 'done' as const } };
    const walking = model({ tour: tour({ walkthrough, stages }) });
    const [atWalk, cmds] = run(walking, { type: 'GroupStepped', by: 1 });
    expect(atWalk.position.g).toBe(WALKTHROUGH);
    expect(cmds).toContainEqual({ type: 'ScrollToGroup', key: WALKTHROUGH });
    expect(run(atWalk, { type: 'GroupStepped', by: 1 })[0].position.g).toBe('a');
    expect(run(atWalk, { type: 'GroupStepped', by: -1 })[0].position.g).toBeUndefined();
    // Scrolling into it makes it current, with no file active.
    const [scrolledIn] = run(walking, scrolled({ groupKey: WALKTHROUGH }));
    expect(scrolledIn.position.g).toBe(WALKTHROUGH);
    expect(scrolledIn.activeFileId).toBeUndefined();
    // A URL into it restores once the diff is there; without one it is the overview.
    const [restored, restoring] = run(
      model({ ...walking, position: { g: WALKTHROUGH }, restoring: { g: WALKTHROUGH } }),
      {
        type: 'NavToggled',
      },
    );
    expect(restored.restoring).toBeUndefined();
    expect(restoring).toContainEqual({ type: 'RestoreGroup', key: WALKTHROUGH });
    expect(run(model(), { type: 'GroupStepped', by: 1 })[0].position.g).toBe('a');
  });

  test('hiding the rail is remembered, and closes a drawer it came back as', () => {
    const [hidden, saved] = run(model(), { type: 'RailToggled' });
    expect(hidden.railHidden).toBe(true);
    expect(saved).toEqual([{ type: 'SaveRail', hidden: true }]);
    const [shown, cmds] = run(hidden, { type: 'NavToggled' }, { type: 'RailToggled' });
    expect(shown).toMatchObject({ railHidden: false, navOpen: false });
    expect(cmds).toEqual([{ type: 'SaveRail', hidden: false }]);
    expect(initialModel(REF, {}, undefined, false, true).railHidden).toBe(true);
  });

  test('a vanished group falls back to the overview', () => {
    const [stepped] = run(model({ position: { g: 'gone' } }), { type: 'GroupStepped', by: 1 });
    expect(stepped.position.g).toBe('a');
  });
});

describe('scrolling', () => {
  test('the position follows the page and replaces the URL entry; a group starts at its first file', () => {
    const [inA, cmds] = run(model(), scrolled({ groupKey: 'a' }));
    expect(inA.position).toEqual({ g: 'a', f: undefined });
    expect(inA.activeFileId).toBe('f1');
    expect(cmds).toContainEqual({ type: 'Navigate', position: { g: 'a', f: undefined }, replace: true });
    expect(types(cmds)).not.toContain('ScrollToGroup');
    const [atF2, more] = run(inA, scrolled({ groupKey: 'a', fileId: 'f2' }));
    expect(atF2.position).toEqual({ g: 'a', f: 'f2' });
    expect(more).toContainEqual({ type: 'Navigate', position: { g: 'a', f: 'f2' }, replace: true });
    const [top] = run(atF2, scrolled({}));
    expect(top.position).toEqual({ g: undefined, f: undefined });
    expect(top.activeFileId).toBeUndefined();
  });

  test('a file still above the next group header is not that group’s current file', () => {
    const [next] = run(model({ position: { g: 'a' } }), scrolled({ groupKey: 'b', fileId: 'f2' }));
    expect(next.position.g).toBe('b');
    expect(next.activeFileId).toBe('f3');
  });

  test('at the bottom of the page, a stop just jumped to stays current while it is on screen', () => {
    const [jumped] = run(model(), { type: 'GroupSelected', key: 'a' });
    const bottom = { groupKeys: ['a', 'b'], fileIds: ['f2', 'f3'] };
    const [kept] = run(jumped, scrolled({ visible: bottom }));
    expect(kept.position.g).toBe('a');
    const [last] = run(model({ position: { g: 'gone' } }), scrolled({ visible: bottom }));
    expect(last.position.g).toBe('b');
    const [file] = run(
      model({ position: { g: 'a' }, activeFileId: 'f2' }),
      scrolled({ groupKey: 'a', visible: bottom }),
    );
    expect(file.activeFileId).toBe('f2');
  });

  test('back/forward to another file restores it', () => {
    const [next, cmds] = run(model({ position: { g: 'a' } }), { type: 'UrlChanged', position: { g: 'a', f: 'f2' } });
    expect(next.restoring).toBeUndefined();
    expect(next.activeFileId).toBe('f2');
    expect(cmds).toContainEqual({ type: 'RestoreFile', fileId: 'f2' });
    expect(types(cmds)).not.toContain('Navigate');
  });

  test('back/forward to another group or the overview scrolls there', () => {
    const [inB, cmds] = run(model({ position: { g: 'a' } }), { type: 'UrlChanged', position: { g: 'b' } });
    expect(inB.position.g).toBe('b');
    expect(cmds).toContainEqual({ type: 'RestoreGroup', key: 'b' });
    expect(run(inB, { type: 'UrlChanged', position: {} })[1]).toContainEqual({ type: 'ScrollToTop' });
  });

  test('the position the page wrote itself is a no-op', () => {
    const start = model({ position: { g: 'a', f: 'f2' } });
    const [next, cmds] = update(start, { type: 'UrlChanged', position: { g: 'a', f: 'f2' } });
    expect(next).toBe(start);
    expect(cmds).toEqual([]);
  });
});

describe('restoring', () => {
  test('waits for the diff, then scrolls to the file and opens it; scrolling meanwhile does not move it', () => {
    const start = model({ position: { g: 'a', f: 'f2' }, restoring: { g: 'a', f: 'f2' }, diff: undefined });
    const [waiting, none] = run(start, { type: 'NavClosed' }, scrolled({}));
    expect(waiting.restoring).toEqual({ g: 'a', f: 'f2' });
    expect(waiting.position).toEqual({ g: 'a', f: 'f2' });
    expect(types(none)).not.toContain('Navigate');
    const [restored, cmds] = run(waiting, { type: 'DiffLoaded', diff: DIFF });
    expect(restored.restoring).toBeUndefined();
    expect(restored.activeFileId).toBe('f2');
    expect(restored.expanded.f2).toBe(true);
    expect(cmds).toContainEqual({ type: 'RestoreFile', fileId: 'f2' });
    expect(types(cmds)).not.toContain('MeasurePosition');
  });

  test('a group waits for the diff too', () => {
    const start = model({ position: { g: 'b' }, restoring: { g: 'b' }, diff: undefined });
    const [restored, cmds] = run(start, { type: 'DiffLoaded', diff: DIFF });
    expect(restored.restoring).toBeUndefined();
    expect(cmds).toContainEqual({ type: 'RestoreGroup', key: 'b' });
  });

  test('gives up once a finished tour turns out not to have it', () => {
    const start = model({ position: { g: 'a', f: 'gone' }, restoring: { g: 'a', f: 'gone' } });
    const [running] = run(start, { type: 'NavToggled' });
    expect(running.restoring).toEqual({ g: 'a', f: 'gone' });
    const [done] = run(running, { type: 'EventReceived', event: aborted() });
    expect(done.restoring).toBeUndefined();
  });
});

describe('data', () => {
  test('fetches each diff once and loads its viewed files', () => {
    const start = model({ tour: tour({ diffId: undefined }), diff: undefined, diffRequested: undefined });
    const [next, cmds] = run(start, { type: 'EventReceived', event: diffReady('d2') }, { type: 'NavToggled' });
    expect(cmds.filter((cmd) => cmd.type === 'FetchDiff')).toEqual([{ type: 'FetchDiff', diffId: 'd2' }]);
    expect(cmds).toContainEqual({ type: 'LoadViewed', diffId: 'd2' });
    const [loaded] = run(next, { type: 'ViewedLoaded', diffId: 'd2', fileIds: ['f1'] });
    expect([...loaded.viewed]).toEqual(['f1']);
    const [stale] = run(loaded, { type: 'ViewedLoaded', diffId: 'old', fileIds: [] });
    expect([...stale.viewed]).toEqual(['f1']);
  });

  test('prefetches the LFS images of a new diff', () => {
    const oid = 'a'.repeat(64);
    const image = { ...file('f9'), path: 'snap/home.png', lfs: { new: { oid, size: 1 } } } as FileSummary;
    const start = model({ tour: tour({ diffId: undefined }), diff: undefined, diffRequested: undefined });
    const event = { ...(diffReady('d2') as object), files: [...tour().files, image] } as never;
    const [, cmds] = run(start, { type: 'EventReceived', event });
    expect(cmds).toContainEqual({ type: 'PrefetchLfs', diffId: 'd2', oids: [oid] });
    const [, none] = run(start, { type: 'EventReceived', event: diffReady('d2') });
    expect(types(none)).not.toContain('PrefetchLfs');
  });

  test('re-run restarts the session with force; stop aborts the job', () => {
    const [next, cmds] = run(model({ jobId: 'j1', connection: 'error' }), { type: 'RerunClicked' });
    expect(next.connection).toBe('connecting');
    expect(cmds).toContainEqual({ type: 'StartTour', ref: REF, force: true });
    expect(cmds).toContainEqual({ type: 'FetchThreads', ref: REF });
    expect(run(model({ jobId: 'j1' }), { type: 'StopClicked' })[1]).toContainEqual({ type: 'AbortTour', jobId: 'j1' });
    expect(run(model(), { type: 'StopClicked' })[1]).toEqual([]);
  });
});

describe('viewed', () => {
  test('v marks the current file viewed and moves to the next; again unmarks and stays', () => {
    const start = model({ position: { g: 'a' }, activeFileId: 'f1', expanded: { f1: true } });
    const [marked, cmds] = run(start, { type: 'ActiveFileViewed' });
    expect(marked.viewed.has('f1')).toBe(true);
    expect(marked.expanded.f1).toBeUndefined();
    expect(marked.activeFileId).toBe('f2');
    expect(cmds).toContainEqual({ type: 'SaveViewed', diffId: 'd1', fileIds: ['f1'] });
    const [unmarked] = run({ ...marked, activeFileId: 'f1' }, { type: 'ActiveFileViewed' });
    expect(unmarked.viewed.has('f1')).toBe(false);
    expect(unmarked.activeFileId).toBe('f1');
  });

  test("opening a file's folded hunks keeps them open, for that file only", () => {
    const [opened] = run(model(), { type: 'HunksUnfolded', fileId: 'f1' }, { type: 'HunksUnfolded', fileId: 'f1' });
    expect([...opened.unfolded]).toEqual(['f1']);
  });

  test('x flips a file away from its default', () => {
    const [collapsed] = run(model({ position: { g: 'a' } }), { type: 'ExpandedToggled', fileId: 'f1' });
    expect(collapsed.expanded.f1).toBe(false);
    const [viewed] = run(model({ position: { g: 'a' }, viewed: new Set(['f1']) }), {
      type: 'ExpandedToggled',
      fileId: 'f1',
    });
    expect(viewed.expanded.f1).toBe(true);
  });
});

describe('notes', () => {
  // Group `a` decides twice in f2 (lines 30 and 10) and once about the group; f1 and f3 have no notes.
  const noted = (overrides: Partial<Model> = {}) =>
    model({
      position: { g: 'a' },
      tour: tour({
        notes: {
          a: {
            decisions: [
              { text: 'late', priority: 'low', fileId: 'f2', side: 'additions', line: 30 },
              { text: 'early', priority: 'high', fileId: 'f2', side: 'additions', line: 10 },
              { text: 'whole', priority: 'medium' },
            ],
          },
        },
      } as never),
      ...overrides,
    });
  const next = { type: 'StopStepped', by: 1 } as const;
  const back = { type: 'StopStepped', by: -1 } as const;
  const at = (model: Model) => model.activeNote ?? model.activeFileId;

  test('n walks a group as its notes, then the files that have none', () => {
    const seen: (string | undefined)[] = [];
    let current = noted();
    for (let step = 0; step < 6; step++) {
      [current] = run(current, next);
      seen.push(at(current));
    }
    expect(seen).toEqual(['a/d2', 'f1', 'a/d1', 'a/d0', 'f3', 'f3']);
    expect(current.position.g).toBe('b');
  });

  test('p walks them back', () => {
    const [onLate, selected] = run(noted(), { type: 'NoteSelected', id: 'a/d0' });
    const [onEarly, cmds] = run(onLate, back);
    // A step lets go of a clicked note's focus; the click itself keeps it.
    expect(selected).not.toContainEqual({ type: 'ReleaseNoteFocus' });
    expect(cmds).toContainEqual({ type: 'ReleaseNoteFocus' });
    expect(onEarly.activeNote).toBe('a/d1');
    expect(onEarly.activeFileId).toBe('f2');
    expect(cmds).toContainEqual({ type: 'ScrollToNote', id: 'a/d1', fileId: 'f2', line: 10, deleted: false });
    expect(at(run(onEarly, back)[0])).toBe('f1');
  });

  test('a note opens its file, and a note about the group scrolls to its card', () => {
    const [onLate] = run(noted({ expanded: { f2: false } }), { type: 'NoteSelected', id: 'a/d0' });
    expect(onLate.expanded.f2).toBe(true);
    const [, cmds] = run(noted(), { type: 'NoteSelected', id: 'a/d2' });
    expect(cmds).toContainEqual({
      type: 'ScrollToNote',
      id: 'a/d2',
      fileId: undefined,
      line: undefined,
      deleted: false,
    });
  });

  test('with no note current, n and p start from the note the reader scrolled past', () => {
    const scrolledTo = (passed: string | undefined) =>
      run(noted({ activeFileId: 'f2' }), {
        type: 'Scrolled',
        spied: { groupKey: 'a', fileId: 'f2', notes: { shown: [], passed } },
      })[0];
    expect(run(scrolledTo('a/d1'), next)[0].activeNote).toBe('a/d0');
    expect(run(scrolledTo('a/d1'), back)[0].activeNote).toBe('a/d1');
    // At the group's head, its note about the group comes before its first file.
    expect(run(noted({ activeFileId: 'f1' }), next)[0].activeNote).toBe('a/d2');
    expect(at(run(noted({ activeFileId: 'f1', passedNote: 'a/d2' }), next)[0])).toBe('a/d1');
    // None of the file's notes passed yet: its first one is still ahead.
    expect(run(scrolledTo('a/d2'), next)[0].activeNote).toBe('a/d1');
    expect(at(run(scrolledTo('a/d2'), back)[0])).toBe('f1');
  });

  test('a note stays current only while its lines are on screen', () => {
    const [on] = run(noted(), { type: 'NoteSelected', id: 'a/d1' });
    const spied = (shown: string[]): Spied => ({ groupKey: 'a', fileId: 'f2', notes: { shown, passed: 'a/d1' } });
    expect(run(on, { type: 'Scrolled', spied: spied(['a/d1']) })[0].activeNote).toBe('a/d1');
    expect(run(on, { type: 'Scrolled', spied: spied(['a/d0']) })[0].activeNote).toBeUndefined();
  });

  test('a jump to a group or a file, and Escape, leave no note current', () => {
    const [on] = run(noted(), { type: 'NoteSelected', id: 'a/d1' });
    expect(run(on, { type: 'GroupSelected', key: 'b' })[0].activeNote).toBeUndefined();
    expect(run(on, { type: 'FileJumped', fileId: 'f1' })[0].activeNote).toBeUndefined();
    expect(keyToMsg(on, 'Escape')).toEqual({ type: 'NoteCleared' });
    expect(run(on, { type: 'KeyPressed', key: 'Escape' })[0].activeNote).toBeUndefined();
  });
});

describe('keyToMsg', () => {
  const base = model({ position: { g: 'a' } });
  test.each([
    ['j', base, { type: 'GroupStepped', by: 1 }],
    ['k', base, { type: 'GroupStepped', by: -1 }],
    ['o', base, { type: 'GroupSelected', key: OVERVIEW }],
    ['n', base, { type: 'StopStepped', by: 1 }],
    ['p', base, { type: 'StopStepped', by: -1 }],
    [']', base, undefined],
    ['x', base, undefined],
    ['x', { ...base, activeFileId: 'f1' }, { type: 'ExpandedToggled', fileId: 'f1' }],
    ['v', base, undefined],
    ['Escape', base, undefined],
    ['Escape', { ...base, navOpen: true }, { type: 'NavClosed' }],
    ['j', { ...base, helpOpen: true }, undefined],
    ['?', { ...base, helpOpen: true }, { type: 'HelpToggled' }],
    ['K', base, { type: 'StackStepped', by: 1 }],
    ['J', base, { type: 'StackStepped', by: -1 }],
    ['q', base, undefined],
    ['d', base, { type: 'PipelineOpened' }],
  ] as const)('%s', (key, state, expected) => {
    expect(keyToMsg(state, key)).toEqual(expected);
  });

  test('d opens the pipeline view for the tour', () => {
    // The tour's own job, so a failed or stopped run shows its trace instead of starting another.
    const running = { ...base, jobId: 'j1' };
    expect(update(running, { type: 'PipelineOpened' })[1]).toEqual([
      { type: 'OpenPipeline', ref: base.ref, jobId: 'j1' },
    ]);
  });
});

describe('stack', () => {
  const stack = {
    owner: 'o',
    repo: 'r',
    base: 'main',
    members: [0, 1, 2].map((number) => ({ number, title: `PR ${number}`, state: 'open', baseRef: 'x', headRef: 'y' })),
  } as Stack;
  const pr = (number: number) => ({ kind: 'github-pr', owner: 'o', repo: 'r', number }) as const;

  test.each([
    [1, 'K opens the PR above', { by: 1 }, [{ type: 'OpenRef', ref: pr(2) }]],
    [1, 'J opens the PR below', { by: -1 }, [{ type: 'OpenRef', ref: pr(0) }]],
    [2, 'K at the top does nothing', { by: 1 }, []],
    [0, 'J at the bottom does nothing', { by: -1 }, []],
  ] as const)('from #%i, %s', (number, _, { by }, expected) => {
    const [, cmds] = run({ ...model(), ref: pr(number), stack }, { type: 'StackStepped', by });
    expect(cmds).toEqual(expected);
  });

  test('is running from the job starting until its first event, so loading rows do not blink', () => {
    const started = run(initialModel(REF, {}), { type: 'TourStarted', jobId: 'j' })[0];
    expect(isRunning(started)).toBe(true);
    expect(isRunning(run(started, { type: 'StreamClosed' })[0])).toBe(false);
  });

  test('opens with a stack an earlier page loaded, and still fetches it', () => {
    const [start, cmds] = init(pr(1), {}, stack);
    expect(start.stack).toBe(stack);
    expect(cmds).toContainEqual({ type: 'FetchStack', ref: pr(1) });
  });

  test('a loaded stack keeps the toured PR in view in the rail', () => {
    const [next, cmds] = run(model(), { type: 'StackLoaded', stack });
    expect(next.stack).toBe(stack);
    expect(cmds).toEqual([{ type: 'RevealRailRow' }]);
  });

  test('an export stays on its PR: no stepping, no opening another from the rail', () => {
    const exported = { ...model(), ref: pr(1), stack, exported: true };
    expect(run(exported, { type: 'StackStepped', by: 1 })[1]).toEqual([]);
    expect(run(exported, { type: 'RailOpened', ref: pr(2), offset: 0 })[1]).toEqual([]);
  });

  test('does nothing before the stack loads', () => {
    expect(run(model(), { type: 'StackStepped', by: 1 })[1]).toEqual([]);
  });

  test("the PR's state is its own stack member's", () => {
    const merged = { ...stack, members: stack.members.map((m) => (m.number === 1 ? { ...m, state: 'merged' } : m)) };
    expect(currentPull(model({ ref: pr(1) }))).toBeUndefined();
    expect(currentPull({ ...model(), ref: pr(1), stack: merged as Stack })?.state).toBe('merged');
    expect(currentPull({ ...model(), ref: { kind: 'local', repo: '/r', target: 'HEAD' }, stack })).toBeUndefined();
  });
});

describe('sidebar', () => {
  test('clicking a group row jumps to it, even when it is the current one', () => {
    const [start] = run(model(), { type: 'GroupSelected', key: 'a' });
    expect(isNodeOpen(start.sidebar, groupNode('a'))).toBe(true);
    const [again, cmds] = run(start, { type: 'SidebarActivated', node: groupNode('a'), key: 'a' });
    expect(isNodeOpen(again.sidebar, groupNode('a'))).toBe(true);
    expect(cmds).toContainEqual({ type: 'ScrollToGroup', key: 'a' });
  });

  test('a filter opens every node', () => {
    const [next] = run(model(), { type: 'QueryChanged', query: 'beta' });
    expect(isNodeOpen(next.sidebar, groupNode('b'))).toBe(true);
  });
});

function aborted() {
  return { seq: 9, jobId: 'j1', at: '', type: 'job.aborted', reason: 'client' } as never;
}

function diffReady(diffId: string) {
  return { seq: 2, jobId: 'j1', at: '', type: 'diff.ready', diffId, meta: undefined, files: tour().files } as never;
}

describe('review', () => {
  const META = { title: 't', baseRef: 'main', headRef: 'f', headSha: 'head1', commits: [] };
  const reviewable = () => model({ tour: tour({ meta: META } as Partial<TourState>) });
  /** Presses keys as the keyboard subscription sends them. */
  const press = (start: Model, ...keys: string[]) =>
    run(start, ...keys.map((key): Msg => ({ type: 'KeyPressed', key })));
  const submitted = (cmds: readonly Cmd[]) => cmds.flatMap((cmd) => (cmd.type === 'SubmitReview' ? [cmd.request] : []));

  test('r opens the review on Approve and waits for the next key', () => {
    const [next, cmds] = press(reviewable(), 'r');
    expect(next.review).toMatchObject({ open: true, verdict: 'APPROVE' });
    expect(next.chord).toBe('r');
    expect(cmds).toEqual([]);
  });

  test.each([
    ['a', 'APPROVE'],
    ['n', 'REQUEST_CHANGES'],
    ['c', 'COMMENT'],
  ])('r %s opens the review on that verdict', (key, verdict) => {
    const [next] = press(reviewable(), 'r', key);
    expect(next.review).toMatchObject({ open: true, verdict });
    expect(next.chord).toBeUndefined();
  });

  test('r y approves at once, with the pending comments, at the head the diff was read at', () => {
    const [drafted] = run(
      reviewable(),
      { type: 'CommentStarted', anchor: { fileId: 'f2', side: 'additions', line: 4, startLine: 2 } },
      { type: 'CommentBodyChanged', body: 'why?' },
      { type: 'CommentSaved' },
    );
    const [sending, cmds] = press(drafted, 'r', 'y');
    expect(sending.review.sending).toBeDefined();
    expect(submitted(cmds)).toEqual([
      {
        owner: 'o',
        repo: 'r',
        number: 1,
        verdict: 'APPROVE',
        body: '',
        comments: [{ path: 'src/f2.ts', side: 'additions', line: 4, startLine: 2, body: 'why?' }],
        commitId: 'head1',
      },
    ]);
    // A second r y while the first is in flight sends nothing.
    expect(submitted(press(sending, 'r', 'y')[1])).toEqual([]);

    const [sent, saved] = run(sending, { type: 'ReviewSent', diffId: 'd1', verdict: 'APPROVE', url: 'u' });
    expect(sent.review).toMatchObject({ comments: [], body: '', sending: undefined, sent: { verdict: 'APPROVE' } });
    expect(saved).toContainEqual({ type: 'SaveReview', diffId: 'd1', saved: { body: '', comments: [] } });
  });

  test.each(['j', 'z'])('%s after r drops the chord and leaves the review open on Approve', (key) => {
    const [next, cmds] = press(reviewable(), 'r', key);
    expect(next.chord).toBeUndefined();
    expect(next.review).toMatchObject({ open: true, verdict: 'APPROVE' });
    expect(next.position.g).toBeUndefined();
    expect(cmds).toEqual([]);
    expect(press(next, 'n')[0].review.verdict).toBe('APPROVE');
  });

  test('Escape after r closes the review', () => {
    const [next] = press(reviewable(), 'r', 'Escape');
    expect(next.chord).toBeUndefined();
    expect(next.review.open).toBe(false);
  });

  test('a local diff, or a PR before its diff arrives, cannot be reviewed', () => {
    expect(keyToMsg(model(), 'r')).toBeUndefined();
    const local = { ...reviewable(), ref: { kind: 'local', repo: '/r', target: '' } as const };
    expect(keyToMsg(local, 'r')).toBeUndefined();
    expect(run(local, { type: 'ReviewOpened' })[0].review.open).toBe(false);
  });

  test('an answer for a review sent on an earlier diff is ignored', () => {
    const [sending] = run(
      reviewable(),
      { type: 'ReviewBodyChanged', body: 'old' },
      { type: 'ReviewSubmitted', verdict: 'APPROVE' },
      {
        type: 'EventReceived',
        event: { type: 'diff.ready', seq: 9, at: '', diffId: 'd2', meta: META, files: [] } as never,
      },
      { type: 'ReviewBodyChanged', body: 'new' },
      { type: 'ReviewSubmitted', verdict: 'APPROVE' },
    );
    const [after] = run(sending, { type: 'ReviewSent', diffId: 'd1', verdict: 'APPROVE', url: 'u' });
    expect(after.review).toMatchObject({ body: 'new', sent: undefined });
    expect(after.review.sending).toBeDefined();
  });

  test('words written while a review is on its way stay in the draft', () => {
    const [sending] = run(
      reviewable(),
      { type: 'ReviewBodyChanged', body: 'lgtm' },
      { type: 'ReviewSubmitted', verdict: 'APPROVE' },
    );
    const [after] = run(
      sending,
      { type: 'CommentStarted', anchor: { fileId: 'f1', side: 'additions', line: 2 } },
      { type: 'CommentBodyChanged', body: 'later' },
      { type: 'CommentSaved' },
      { type: 'ReviewSent', diffId: 'd1', verdict: 'APPROVE', url: 'u' },
    );
    expect(after.review.body).toBe('');
    expect(after.review.comments.map((comment) => comment.body)).toEqual(['later']);
  });

  test('a comment written in the walkthrough is written there, and saves as a plain line comment', () => {
    const [writing] = run(reviewable(), {
      type: 'CommentStarted',
      anchor: { fileId: 'f1', side: 'additions', line: 2 },
      place: 'walk:0:0',
    });
    expect(writing.review.composing?.place).toBe('walk:0:0');
    const [saved] = run(writing, { type: 'CommentBodyChanged', body: 'why?' }, { type: 'CommentSaved' });
    const draft = saved.review.comments[0]!;
    expect(draft).toMatchObject({ fileId: 'f1', side: 'additions', line: 2, body: 'why?' });
    expect(draft).not.toHaveProperty('place');
    // Edited from its group, it opens there.
    const [editing] = run(saved, { type: 'CommentEdited', id: draft.id });
    expect(editing.review.composing).toMatchObject({ editing: draft.id, place: undefined });
  });

  test('a comment from a note opens with the note quoted, unless the quote is unchecked', () => {
    const start = {
      type: 'CommentStarted',
      anchor: { fileId: 'f1', side: 'additions', line: 2 },
      quote: '> **Retries twice**',
    } as const;
    const [quoted] = run(
      reviewable(),
      start,
      { type: 'CommentBodyChanged', body: 'why twice?' },
      { type: 'CommentSaved' },
    );
    expect(quoted.review.comments[0]!.body).toBe('> **Retries twice**\n\nwhy twice?');
    expect(quoted.review.comments[0]).not.toHaveProperty('quote');
    const [plain] = run(
      reviewable(),
      start,
      { type: 'CommentQuoteToggled' },
      { type: 'CommentBodyChanged', body: 'why twice?' },
      { type: 'CommentSaved' },
    );
    expect(plain.review.comments[0]!.body).toBe('why twice?');
    // A gutter comment has no note to quote.
    const [gutter] = run(
      reviewable(),
      { type: 'CommentStarted', anchor: start.anchor },
      { type: 'CommentQuoteToggled' },
    );
    expect(gutter.review.composing).not.toHaveProperty('quoting');
  });

  test('request changes without a word opens the dialog with the reason instead of sending', () => {
    const [next, cmds] = run(
      reviewable(),
      { type: 'ReviewVerdictChanged', verdict: 'REQUEST_CHANGES' },
      {
        type: 'ReviewSubmitted',
      },
    );
    expect(submitted(cmds)).toEqual([]);
    expect(next.review.open).toBe(true);
    expect(next.review.problem).toBeDefined();
  });

  test('starting another review drops the last confirmation', () => {
    const [sent] = run(
      reviewable(),
      { type: 'ReviewSubmitted', verdict: 'APPROVE' },
      { type: 'ReviewSent', diffId: 'd1', verdict: 'APPROVE', url: 'u' },
    );
    expect(sent.review.sent).toBeDefined();
    expect(run(sent, { type: 'ReviewOpened', verdict: 'REQUEST_CHANGES' })[0].review.sent).toBeUndefined();
  });

  test('shortcuts stay off while the review panel is open', () => {
    const [open] = run(reviewable(), { type: 'ReviewOpened' });
    expect(keyToMsg(open, 'j')).toBeUndefined();
  });

  test('a failed send keeps the words and reopens the dialog with GitHub’s reason', () => {
    const [failed] = run(
      reviewable(),
      { type: 'ReviewBodyChanged', body: 'lgtm' },
      { type: 'ReviewSubmitted', verdict: 'APPROVE' },
      { type: 'ReviewFailed', diffId: 'd1', error: 'Can not approve your own pull request' },
    );
    expect(failed.review).toMatchObject({
      open: true,
      sending: undefined,
      body: 'lgtm',
      error: 'Can not approve your own pull request',
    });
  });

  test('editing a comment replaces it; an empty comment is not kept', () => {
    const [one] = run(
      reviewable(),
      { type: 'CommentStarted', anchor: { fileId: 'f1', side: 'deletions', line: 7 } },
      { type: 'CommentSaved' },
      { type: 'CommentBodyChanged', body: 'first' },
      { type: 'CommentSaved' },
    );
    expect(one.review.comments.map((comment) => comment.body)).toEqual(['first']);
    const id = one.review.comments[0]!.id;
    const [edited] = run(
      one,
      { type: 'CommentEdited', id },
      { type: 'CommentBodyChanged', body: 'second' },
      { type: 'CommentSaved' },
    );
    expect(edited.review.comments).toMatchObject([{ id, body: 'second', side: 'deletions', line: 7 }]);
    expect(run(edited, { type: 'CommentRemoved', id })[0].review.comments).toEqual([]);
  });

  test('a re-run on a new diff sets the old draft aside instead of sending it against new lines', () => {
    const [drafted] = run(
      reviewable(),
      { type: 'ReviewBodyChanged', body: 'old' },
      { type: 'CommentStarted', anchor: { fileId: 'f1', side: 'additions', line: 3 } },
      { type: 'CommentBodyChanged', body: 'x' },
      { type: 'CommentSaved' },
    );
    const [rerun, cmds] = run(drafted, {
      type: 'EventReceived',
      event: { type: 'diff.ready', seq: 9, at: '', diffId: 'd2', meta: META, files: [] } as never,
    });
    expect(rerun.tour.diffId).toBe('d2');
    expect(rerun.review).toMatchObject({ body: '', comments: [] });
    expect(cmds).toContainEqual({ type: 'LoadReview', diffId: 'd2' });
    expect(types(cmds)).not.toContain('SaveReview');
  });

  test('a new diff loads its saved review; a stale load is ignored', () => {
    const saved = { body: 'draft', comments: [] };
    expect(run(reviewable(), { type: 'ReviewLoaded', diffId: 'd1', saved })[0].review.body).toBe('draft');
    expect(run(reviewable(), { type: 'ReviewLoaded', diffId: 'old', saved })[0].review.body).toBe('');
  });
});

describe('comment threads', () => {
  const thread = {
    id: 't1',
    path: 'src/f1.ts',
    side: 'additions' as const,
    line: 1,
    resolved: false,
    outdated: false,
    comments: [{ id: 'c', author: 'a', body: 'b', createdAt: '2026-11-10T00:00:00Z', url: 'u' }],
  };

  test('a PR fetches its threads when the page opens; a local diff does not', () => {
    expect(init(REF, {})[1]).toContainEqual({ type: 'FetchThreads', ref: REF });
    const local = { kind: 'local', repo: '/r', target: 'HEAD' } as const;
    expect(init(local, {})[1].some((cmd) => cmd.type === 'FetchThreads')).toBe(false);
  });

  test('c opens Comments once there are threads, and Comments and Ask take turns at the right edge', () => {
    expect(keyToMsg(model(), 'c')).toBeUndefined();
    const [loaded] = run(model(), { type: 'ThreadsLoaded', threads: [thread] });
    expect(keyToMsg(loaded, 'c')).toEqual({ type: 'CommentsToggled' });
    const [asking] = run(loaded, { type: 'CommentsToggled' }, { type: 'AskToggled' });
    expect([asking.ask.open, asking.threads.open]).toEqual([true, false]);
    const [back] = run(asking, { type: 'CommentsToggled' });
    expect([back.ask.open, back.threads.open]).toEqual([false, true]);
    expect(keyToMsg(back, 'Escape')).toEqual({ type: 'CommentsClosed' });
    const anchor = { fileId: 'f1', side: 'additions' as const, line: 1 };
    const composing = { ...back, review: { ...back.review, composing: { ...anchor, body: '' } } };
    const [fromLine] = run(composing, { type: 'CommentAsked' });
    expect([fromLine.ask.open, fromLine.threads.open]).toEqual([true, false]);
  });

  test('a sent review fetches the threads again, its comments among them', () => {
    const sending = model({
      review: { ...model().review, sending: { body: '', ids: [], verdict: 'COMMENT' } },
    } as Partial<Model>);
    const [, cmds] = run(sending, { type: 'ReviewSent', diffId: 'd1', verdict: 'COMMENT', url: 'u' });
    expect(cmds).toContainEqual({ type: 'FetchThreads', ref: REF });
  });

  test('a sent review fetches the PR again, so the reviewer face shows the new verdict', () => {
    const sending = model({
      review: { ...model().review, sending: { body: '', ids: [], verdict: 'APPROVE' } },
    } as Partial<Model>);
    const [, cmds] = run(sending, { type: 'ReviewSent', diffId: 'd1', verdict: 'APPROVE', url: 'u' });
    expect(cmds).toContainEqual({ type: 'FetchStack', ref: REF });
  });
});

describe('live PR changes', () => {
  const parts = (cmds: readonly Cmd[]) => cmds.flatMap((cmd) => (cmd.type === 'RefreshPull' ? [cmd.part] : [])).sort();

  test.each([
    ['the first live', { type: 'pull.live', resumed: false }, []],
    ['a live after a gap', { type: 'pull.live', resumed: true }, ['stack', 'threads']],
    [
      'a push (threads wait for the re-run, which reads the new diff)',
      { type: 'pull.changed', change: 'head' },
      ['stack'],
    ],
    ['a review', { type: 'pull.changed', change: 'review' }, ['stack', 'threads']],
    ['finished checks', { type: 'pull.changed', change: 'checks' }, ['stack']],
    ['a state change', { type: 'pull.changed', change: 'state' }, ['stack']],
    ['a merge conflict', { type: 'pull.changed', change: 'conflict' }, ['stack']],
    [
      'other activity the poll found (a reply, a review request)',
      { type: 'pull.changed', change: 'activity' },
      ['stack', 'threads'],
    ],
    ['no feed', { type: 'pull.unsupported', reason: 'not enabled' }, []],
  ] as const)('%s reads again: %j', (_, event, expected) => {
    expect(parts(run(model(), { type: 'PullEventReceived', event, at: 0 })[1])).toEqual(expected);
  });

  test('a push marks the tour as behind until it is re-run', () => {
    const [pushed] = run(model(), {
      type: 'PullEventReceived',
      event: { type: 'pull.changed', change: 'head' },
      at: 1000,
    });
    expect(pushed.pushed).toBe(1000);
    const [rerun, cmds] = run(pushed, { type: 'RerunClicked' });
    expect(rerun.pushed).toBeUndefined();
    // The new head may already be toured (Watch PRs): join a job from after the push rather than skip the cache.
    expect(cmds).toContainEqual({ type: 'StartTour', ref: REF, force: false, pushedAt: 1000 });
    expect(run(model(), { type: 'RerunClicked' })[1]).toContainEqual({ type: 'StartTour', ref: REF, force: true });
  });

  test('an exported page reads nothing again', () => {
    const [, cmds] = run(model({ exported: true }), {
      type: 'PullEventReceived',
      event: { type: 'pull.changed', change: 'review' },
      at: 0,
    });
    expect(cmds).toEqual([]);
  });
});
