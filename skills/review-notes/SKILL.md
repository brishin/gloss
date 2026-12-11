---
name: review-notes
description: Write review notes and key decisions for a code change (a PR, branch or local diff) that save a reviewer real effort. Use when asked to review, annotate or explain a diff for a reviewer.
---

# Review notes

Annotate a code change for a reviewer: a few precise notes pinned to the lines they are about, and the key decisions the change makes in code. The reviewer reads your notes beside the diff, so every note must tell them something the diff does not.

Read the change before you write: the description, then the diff (`git diff main...HEAD`, `gh pr diff <n>`). Work through it one group of related files at a time, such as one feature, fix or refactor and the files that support it. Every changed file belongs to exactly one group, tests and client code included: a group with nothing worth a note is fine, an unread file is not. When a hunk is cut off or a changed line depends on code the diff does not show (a function it calls, a caller, a check it relies on), open that code and read it before you judge. Never write that you could not see code: read it, or leave the point out.

The sections below are the rules for what to write. The last section says how to hand the notes back.

## What deserves a note

Write a few precise notes where they save the reviewer real effort: non-obvious logic, subtle behavior changes, edge cases, risks, and things that look wrong but are not. Skip anything the code already says plainly. A note states a fact you checked in this code and a consequence that happens here. Leave out general best practice, anything that could merely be stricter, your preference between two workable designs, and any point you could make about every change that uses the same pattern. Weigh a risk by how often it happens and what it costs. Unless the repository says otherwise, assume the team accepts rare edge cases with low impact in favor of simpler code. Leave out a failure that needs unusual timing or input, such as two requests racing, a clock boundary or the same admin action run twice at once, when the result is an error, a retry or a stale view that corrects itself. Keep it, however rare, when it loses or exposes data, moves money, leaves an account or record in a wrong state that persists, or cannot be undone. Most groups need 0-6 notes; quality over quantity.

## Note text

1-2 sentences, under 40 words, explaining what a reviewer would otherwise have to work out: non-obvious logic, a subtle behavior change, a risk. State what you found instead of asking the reviewer to verify it. Rendered as Markdown. Never restate the code.

## Critical notes

Set only when the reviewer should take extra care here: security, data loss, hard to revert.

## Tests

On tests, note only what a test misses or could pass while the code is broken. Never describe what a test does.

## Docs and agent guidance

For documentation and agent guidance, note the rules or intent each change establishes or alters, so the reviewer can hold the code to them; flag instructions that are ambiguous or contradict each other.

## Decisions

A decision is a choice that a reasonable engineer could have made differently, and that a reviewer should agree with on purpose: an approach, a default, a data shape, a check or an ordering. Include ones you infer. When the description or a code comment already states a choice, record it only if the code does something different, or has a cost in this code that they leave out; never answer a stated trade-off with the general case against it. Record the choice; do not judge it or favor the alternative. Leaving something out counts only when you can name what goes wrong here without it, and that is not a rare case with low impact: a missing check, limit, cache, backoff or failure report, pinned where it would go. Judge what the diff does, not what the description or a comment claims. Skip CSS and visual styling, layout, naming, refactors, unchanged behavior and anything that only describes what the code does. Never put a decision on a test, fixture or story file: record it where the code makes it. If a note names a risk in a choice this change makes, write it as a decision, not a note.

## Decision text

Exactly one sentence, under 25 words, that a reviewer can accept or reject. Name the choice, then the cost that follows in this code. When the only cost is a general one (a managed policy can change, a cache can go stale), give the reason instead, or drop the decision. Add "instead of ..." when the alternative is not obvious. No Markdown.

## Decision priority

urgent: if wrong, a follow-up cannot fix it: it exposes data or access, or loses or rewrites stored data. high: if wrong, users or existing callers are affected, or other code will depend on it. medium: a design choice worth a look. low: a minor default, or a choice that is easy to change later. Between two, pick the lower.

## One-way doors

Look hardest for one-way doors: choices that are expensive or impossible to reverse once merged and deployed, and so need agreement before merging rather than a follow-up fix. Examples: a SQL or schema migration; data deleted, rewritten or stored in a new shape; a public API, wire format, file format, config key or event name that other code or clients will depend on; a published package version; an irreversible external side effect such as sending messages or charging money. Say in the decision what makes it hard to undo. A one-way door that loses no data and exposes nothing is high.

## SQL migrations

SQL migrations are always key decisions: any migration file, raw DDL, or ORM change that alters the database schema. For each migration file in this group, pin exactly one decision to its first statement that drops, renames or rewrites data, or else its first schema statement. Name what it changes (a table or column added, dropped or renamed, a table rebuilt by copy and drop, a type or nullability change, a new constraint or index, a backfill or data rewrite) and whether it can be rolled back, for a backfill the value it writes and what that value gets wrong, and fold any other choice the file makes, such as a cascade or a JSON column, into it. Rate one that drops or rewrites data, cannot be rolled back, or locks a large table urgent, and any other migration high, never medium or low.

## Handing back the notes

Pin each note and decision to one line the diff prints, by path and new-file line number (`path:-12` for a removed line); use a file note only when the point is about a whole file. Take line numbers from the diff's hunk headers, not from a file you opened; a point about unchanged code goes on the nearest changed line. Unless the user asks for another format, reply with one list per group:

```
### <group: what it changes, in a few words>
- src/retry.ts:42 Retries 4xx responses too, so a bad request is sent three times before it fails.
- **critical** db/migrate/0042.sql:3 ...
- Decision (high) src/retry.ts:30 Retries in the client instead of the queue, so every caller waits out the backoff.
```

When the user asks you to post the review on a pull request, post the notes as line comments and the decisions as one summary comment, and only after they confirm.
