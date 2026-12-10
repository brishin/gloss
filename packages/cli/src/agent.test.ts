import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { agentSkill, claudeSkillsDir, installAgentSkills, uninstallAgentSkills } from './agent.ts';

describe('agent skill', () => {
  test('names this checkout, quoting a path the shell would split', () => {
    expect(agentSkill('/src/gloss/packages/cli/src/bin.ts')).toContain(
      '`node /src/gloss/packages/cli/src/bin.ts tour <target>`',
    );
    expect(agentSkill("/My Code/it's/bin.ts")).toContain(`node '/My Code/it'\\''s/bin.ts' tour`);
    expect(agentSkill()).not.toContain('{{gloss}}');
  });

  test('installs both skills under the Claude config dir and uninstalls cleanly', () => {
    const dir = claudeSkillsDir({ CLAUDE_CONFIG_DIR: mkdtempSync(join(tmpdir(), 'gloss-claude-')) });
    expect(installAgentSkills(dir)).toEqual([join(dir, 'gloss'), join(dir, 'review-notes')]);
    expect(readFileSync(join(dir, 'gloss', 'SKILL.md'), 'utf8')).toMatch(/^---\nname: gloss\n/);
    expect(readFileSync(join(dir, 'review-notes', 'SKILL.md'), 'utf8')).toMatch(/^---\nname: review-notes\n/);
    uninstallAgentSkills(dir);
    expect(existsSync(join(dir, 'gloss'))).toBe(false);
    expect(existsSync(join(dir, 'review-notes'))).toBe(false);
  });
});
