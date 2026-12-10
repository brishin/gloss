import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { NOTES_SYSTEM } from './prompts.ts';
import { guideSections, REVIEW_NOTES_SKILL, reviewNotes } from './review-notes.ts';

describe('review notes guide', () => {
  it('splits sections by heading, without the intro', () => {
    const sections = guideSections('---\nname: x\n---\n\nIntro.\n\n## One\n\nFirst.\n\n## Two\n\nSecond\nline.\n');
    expect([...sections]).toEqual([
      ['One', 'First.'],
      ['Two', 'Second\nline.'],
    ]);
  });

  it('is a skill agents can load, and the notes prompt carries its rules', () => {
    expect(readFileSync(REVIEW_NOTES_SKILL, 'utf8')).toMatch(/^---\nname: review-notes\ndescription: .+\n---\n/);
    expect(NOTES_SYSTEM).toContain(reviewNotes('What deserves a note'));
    expect(() => reviewNotes('Nope')).toThrow(/no "## Nope" section/);
  });
});
