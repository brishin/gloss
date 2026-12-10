import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const TEMPLATE = fileURLToPath(new URL('./agent-skill.md', import.meta.url));
const BIN = fileURLToPath(new URL('./bin.ts', import.meta.url));
/** How to write review notes: the same guide the notes prompt reads, as a standalone skill. */
const REVIEW_NOTES = fileURLToPath(new URL('../../../skills/review-notes/SKILL.md', import.meta.url));

/** Where Claude Code looks for this user's skills. */
export function claudeSkillsDir(env = process.env, home = homedir()): string {
  return join(env.CLAUDE_CONFIG_DIR ?? join(home, '.claude'), 'skills');
}

/** The skill with this checkout's command in it, since `gloss` may not be on the agent's PATH. */
export function agentSkill(bin = BIN): string {
  const command = `node ${/^[\w./-]+$/.test(bin) ? bin : `'${bin.replaceAll("'", "'\\''")}'`}`;
  return readFileSync(TEMPLATE, 'utf8').replaceAll('{{gloss}}', command);
}

/** The skills `gloss agent install` writes, by directory name. */
function skills(): Record<string, string> {
  return { gloss: agentSkill(), 'review-notes': readFileSync(REVIEW_NOTES, 'utf8') };
}

/** Writes the skills; run it again after moving or updating the checkout. */
export function installAgentSkills(dir = claudeSkillsDir()): string[] {
  return Object.entries(skills()).map(([name, text]) => {
    mkdirSync(join(dir, name), { recursive: true });
    writeFileSync(join(dir, name, 'SKILL.md'), text);
    return join(dir, name);
  });
}

export function uninstallAgentSkills(dir = claudeSkillsDir()): void {
  for (const name of Object.keys(skills())) {
    rmSync(join(dir, name), { recursive: true, force: true });
  }
}
