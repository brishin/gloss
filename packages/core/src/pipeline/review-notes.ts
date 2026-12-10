import { readFileSync } from 'node:fs';

/**
 * The general guide to review notes: what deserves a note, its shape and tone, which choices
 * are decisions and how urgent they are. It lives in one markdown file that also ships as an
 * agent skill (`skills/review-notes/SKILL.md`, installed by `gloss agent install`), so any coding
 * agent writes notes by the same rules as a tour. The prompts read its sections by heading;
 * the ids, budgets, tools and schema that only the pipeline has stay in `prompts.ts`.
 *
 * Its text is part of the prompts: editing a section changes `PROMPTS_VERSION` through the
 * system prompts, but a section used as a schema description needs a `SCHEMA_VERSION` bump.
 */
export const REVIEW_NOTES_SKILL = new URL('../../../../skills/review-notes/SKILL.md', import.meta.url);

/** The body of each `## ` section, trimmed, by heading. */
export function guideSections(markdown: string): ReadonlyMap<string, string> {
  const sections = new Map<string, string>();
  for (const part of markdown.split(/^## /m).slice(1)) {
    const newline = part.indexOf('\n');
    sections.set(part.slice(0, newline).trim(), part.slice(newline + 1).trim());
  }
  return sections;
}

const sections = guideSections(readFileSync(REVIEW_NOTES_SKILL, 'utf8'));

/** One section of the guide; a missing heading fails at startup rather than sending an empty prompt. */
export function reviewNotes(heading: string): string {
  const text = sections.get(heading);
  if (!text) {
    throw new Error(`skills/review-notes/SKILL.md has no "## ${heading}" section`);
  }
  return text;
}
