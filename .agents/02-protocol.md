# Protocol

`packages/protocol` is the whole contract between frontend and backend.

- `POST /api/tours {ref, force?}` → `202 {jobId, state, lastSeq}`. A running job for the
  same `serializeRef(ref)` is reused (two tabs, or the CLI pre-starting a tour before
  the page loads). `force` replaces it and skips cache reads.
- `GET /api/tours/:id/events` → SSE (`id: seq`, `event: type`, `data: envelope`) or
  NDJSON with `Accept: application/x-ndjson`. Resumes after `Last-Event-ID` or
  `?after=`. Replays the log, then streams live, `: ping` every 15 s, closes after a
  terminal event (`tour.complete`, fatal `job.error`, `job.aborted`).
- `POST /api/tours/:id/abort`, `GET /api/diffs/:diffId` (hunk bodies, kept out of the
  event log), `GET /api/health`, `GET /api/recent`.
- `GET /api/tours/:id/trace` → `Trace` (`trace.ts`): the job's pipeline steps for the
  debug view. Each step names its `inputs` (the DAG's edges), its prompt with `sections`
  saying which input step each part came from, and its raw output. Kept out of the event
  log because prompts are large; the web app fetches it again as events settle.
- `GET /api/stack?owner&repo&number` → `Stack` (walked fresh each time). `POST /api/stack/name`
  with a `Stack` of two or more PRs → `{name}`: the side rail's name for it, from the `small`
  tier (Haiku by default) reading titles, head branches and description blurbs, never diffs. Cached
  under the exact prompt, which leaves out states and authors, so a merge keeps the name.
- `GET /api/threads?owner&repo&number` → `ReviewThread[]` (`review.ts`): the PR's line comment
  threads on GitHub, never cached (one GraphQL query, `github-threads.ts`). An outdated thread has no
  `line`, only the `quote` it was left on. `POST /api/threads/reply` and `/api/threads/resolve` act as
  the `gh` login, JSON from the app only, like `POST /api/reviews`. The tour page shows a thread under
  its line when the diff shows that line, else at the top of its file, and lists them all in the
  Comments panel (`c`).
- `GET /api/pulls/events?owner&repo&number` → SSE of `PullEvent` (`pull-events.ts`): what moves on a
  PR open in the app, from two sources in one shape (`PullEvents` in the server). GitHub Event
  Streams (public preview, per-account access) sends `pull.live` once listening (`resumed` after a
  gap: events are not replayed) and `pull.changed` with `head`, `state`, `review`, `checks` or
  `conflict`, or `pull.unsupported` when the account has no access (403, remembered for an hour)
  or the PR is out of reach. The Watch PRs inbox poll (every 5 min, while it is on) is compared read
  to read (`pullSnapshot`/`pullChanges` in core: head oid, state, verdicts + decision, checks,
  mergeable, `updatedAt`) into the same changes, plus `activity` for what no live event reports
  (review requests, open threads, or only `updatedAt`: a conversation comment, a thread reply), and `state` when a PR leaves every list. The
  feed stays open after `pull.unsupported` and carries the poll's changes; while the live feed runs,
  a page takes only `activity` from the poll (all of it again from a dropped connection until the stream is back). `PullEvents.changes` gives every change to Watch PRs,
  which tours a live push at once. One GitHub subscription per PR however many tabs show it (an
  `RcMap`), deleted 30 s after the last tab leaves; `watchPull` (core) reconnects, and subscribes
  again after the 24 h expiry. The tour page reads the stack (and, for a review or activity, the
  threads; after a push they wait for the re-run, so their lines match the diff shown) again 750 ms after a change; a Re-run after a push joins a job started since the push or the cache (`POST /api/tours` `maxJobAgeMs`, an age so clocks need not agree).
  An older backend's 404 leaves the page with its load-time reads.

Events (`events.ts`), in the order a fresh tour emits them: `job.started`,
`stage.status`, `diff.ready`, `groups.provisional`, then `group.defined` (one per
group) + `tour.summary` + `groups.defined`, with `file.judged` (one or two per file)
interleaved, then `placement` (per file), `groups.resolved`, `group.notes` (per
group, then once more with the group's walk), `tour.complete`. A cache hit is `job.started` then `tour.complete`.

The client parses every event with valibot. It retries only network errors and 5xx,
because a malformed event is a protocol bug and should fail loudly.

Decisions are choices a reviewer should agree with on purpose, each one sentence with a
Linear-style priority. Change-wide ones ride on `tour.summary` (and `Tour.decisions`);
ones in code ride on `group.notes` as `notes.decisions`, with `fileId` and, when the line
is visible, `hunkId`/`side`/`line`.

A group's walk rides on `group.notes` as `notes.section`, in a second event for the group once
it is written: `intro?`, `points` (each `decision`, `step`, or `wide` for the walkthrough entry
of decision number `wide`, read in this group), `rest?`, `path?` (the code path is read here), and
what a reviewer can skip: `skim` file ids, `skimHunks`, and `hunkFlags` (a note on a hunk nothing
else points at). The second event can hold fewer `lineNotes` than the first: a note one of the
group's own stops repeats is dropped. A group that only supports the change (tests, docs, config) has no walk and no section.
The web app shows the walkthrough's decisions and code path inside the groups whose sections took
them (`walkHomes`, `pathHome`), and a walkthrough stop only for what no walk took.

The tour's visual rides on `tour.summary` (and `Tour.visual`): at most one picture of the
main decision, as data the client draws. `before-after` is two small Mermaid diagrams
(the old flow next to the new; never rows of text, which only restate the summary), `timeline`
is lanes of spans on a shared 0-100 axis with optional markers and an outcome per lane,
`mermaid` is a flowchart or state diagram rendered with beautiful-mermaid, and `svg` is a
model-drawn picture that passed the backend's allowlist sanitizer, shown only as an
`<img>`. Never model-written HTML. With Jev, `tour.summary` is sent twice: first without the
visual, then with Jev's pick (or none); the reducer keeps the later one.
`tour.walkthrough` (and `Tour.walkthrough`) follows when code in the diff shows any change-wide decision,
or an important call path: `decisions` has one entry per such decision (`decision` indexes `Tour.decisions`) with `title`, `why`, `instead?`, `check?`,
1-3 `snippets` (a hunk slice `{fileId, hunkId, from, to}` on new-side lines plus `focus`, `caption`, `note?`),
an optional `tree` of rows (`call`, a `CallFrame`, or `concept`, a label; `snippet` hangs one under the row),
`refs` and `links` (to other decision indexes). `frames` (a call tree of `CallFrame`s) and 2-5 `steps`
(`title`, `text`, `frames` indexes, `excerpts`) walk the paths the decisions do not; each part may be empty, and
tours from before a part read it as empty. The web app shows it as a read-only section between the
overview and the groups, and the overview's decision rows it covers link there.

**Ask** (`ask.ts`): `POST /api/ask` takes `{ tour, question, context?, history, model? }` and answers as
SSE `AskEvent`s (`ask.delta`, `ask.tool`, then `ask.done { model, refs }` or `ask.failed`);
`reduceAskEvent` is the only interpretation. The backend keeps no thread: the client sends the
finished tour and the answered turns, and the backend reads the diff from its cache by
`tour.diffId`. `model` is one of `Health.ask.models` (the panel's model picker); any other, or none,
gets `Health.ask.default`. Closing the request stops the model. Answers cite lines as `[label](fileId:line)`
(`fileId:-line` for removed lines); `refs` lists only the citations `citedRefs` found in the diff,
and the web app links only those. Threads are saved per diff in the browser (`gloss.ask.<diffId>`).

**Snapshot** (`snapshot.ts`): `gloss export` reads a finished tour through any `GlossClient`
(`captureTourSnapshot`): the job's event log, its diffs, whole files up to a size cap, the
trace, the stack and PR body attachments as `data:` URLs. `createSnapshotGlossClient` serves it
back read-only, so the page replays the log through `reduceTourEvent` as it does live. The CLI
embeds it, gzipped, in one HTML file with the web app's export build (`vite.export.config.ts`:
one minified module; shiki grammars and themes, the two highlighter wasm modules and elkjs
load from jsDelivr at their installed versions, which artifact hosts allow for scripts). The tour model's `exported` flag hides
what needs a backend (Re-run, Ask, Review, stack stepping).

**Agent text** (`tour-text.ts`): `renderTourMarkdown(tour, { detail, files? })` is the finished tour as compact
markdown for agents: decisions, affected surfaces, groups and files, notes and walks, citing code as
`path:line` (new side; `path:-line` removed) and leaving out what only the page uses (judgments,
placements, visuals, ids, the PR body). `brief` keeps decisions, groups, files and risks; `files` (the
diff's hunks) prints each snippet's lines. `gloss tour` prints it, through the running server when there
is one. `GET /api/tour.md?target=<PR>&detail=brief|full&wait=<s>&code=1` starts or joins the job and
answers 200 markdown, or 202 with `tourProgress` and `Retry-After`. `gloss agent install` writes a Claude
Code skill (`packages/cli/src/agent-skill.md`) that tells agents how to use it, and the `review-notes`
skill (`skills/review-notes/SKILL.md`, see the pipeline notes).

Change rules: adding an optional field is compatible. A new event type fails
validation in older clients, so prefer an optional field on an existing event. Bump
`PIPELINE_VERSION` when the same inputs can produce different output.
