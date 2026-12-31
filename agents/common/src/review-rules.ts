import { posix } from 'node:path';
import { run } from './workspace.js';

/**
 * Review rules the reviewed repository keeps for this bot, in
 * `.github/review-rules/*.md`. Each file may start with YAML front matter
 * whose `applyTo` holds globs, as a list or as one comma-separated
 * string. A file is used when a glob matches a changed file, or when it
 * has no `applyTo`.
 *
 * The files are read at the PR's base commit, never its head, so a PR
 * cannot change the rules its own review applies. A PR into a release
 * branch reads that branch's rules.
 *
 * Any failure returns an empty list: the review goes ahead without them.
 */

export const REVIEW_RULES_DIR = '.github/review-rules';
/** Combined body budget for the rules a review loads into its system prompt. */
export const REVIEW_RULES_MAX_CHARS = 20_000;
const GIT_READ_TIMEOUT_MS = 30_000;

export interface ReviewRule {
  /** Path in the repository, e.g. `.github/review-rules/tests.md`. */
  readonly path: string;
  readonly body: string;
}

export interface LoadReviewRulesOpts {
  /** The repository checkout; the base commit must be fetched there. */
  readonly cwd: string;
  readonly baseSha: string;
  /** The PR's changed files. */
  readonly fileList: readonly string[];
  readonly maxChars?: number;
}

function unquote(s: string): string {
  const t = s.trim();
  return t.length >= 2 && (t[0] === '"' || t[0] === "'") && t.at(-1) === t[0] ? t.slice(1, -1) : t;
}

/** Split on commas outside braces, so `src/*.{c,h}` stays one glob. */
function splitGlobs(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '{') depth++;
    else if (s[i] === '}') depth = Math.max(0, depth - 1);
    else if (s[i] === ',' && depth === 0) {
      out.push(s.slice(start, i));
      start = i + 1;
    }
  }
  out.push(s.slice(start));
  return out;
}

const APPLY_TO_RE = /^applyTo\s*:(.*)$/;
const LIST_ITEM_RE = /^\s*-\s*(.*)$/;

/** The `applyTo` globs in the front matter lines, or null when there are none. */
function applyToOf(front: readonly string[]): string[] | null {
  const i = front.findIndex((l) => APPLY_TO_RE.test(l));
  if (i < 0) return null;
  const inline = APPLY_TO_RE.exec(front[i])![1].trim();
  let globs: string[];
  if (inline) {
    globs = splitGlobs(unquote(inline));
  } else {
    globs = [];
    for (const line of front.slice(i + 1)) {
      const item = LIST_ITEM_RE.exec(line);
      if (item) globs.push(item[1]);
      else if (line.trim() !== '') break;
    }
  }
  const clean = globs.map(unquote).filter((g) => g !== '');
  return clean.length > 0 ? clean : null;
}

/** A rules file's `applyTo` globs (null when it names none) and its body without the front matter. */
export function parseReviewRule(text: string): { readonly applyTo: readonly string[] | null; readonly body: string } {
  const lines = text.split('\n').map((l) => l.replace(/\r$/, ''));
  const close = lines[0]?.trim() === '---' ? lines.findIndex((l, i) => i > 0 && l.trim() === '---') : -1;
  if (close < 0) return { applyTo: null, body: text.trim() };
  return { applyTo: applyToOf(lines.slice(1, close)), body: lines.slice(close + 1).join('\n').trim() };
}

export async function loadReviewRules(opts: LoadReviewRulesOpts): Promise<readonly ReviewRule[]> {
  const git = (args: string[]) => run('git', args, { cwd: opts.cwd, timeoutMs: GIT_READ_TIMEOUT_MS });
  try {
    // A missing directory lists nothing.
    const listing = await git(['ls-tree', '-z', '--full-tree', opts.baseSha, '--', `${REVIEW_RULES_DIR}/`]);
    const files = listing.split('\0').filter(Boolean).flatMap((entry) => {
      const tab = entry.indexOf('\t');
      const [mode, type, oid] = entry.slice(0, tab).split(' ');
      const path = entry.slice(tab + 1);
      return type === 'blob' && mode !== '120000' && path.endsWith('.md') ? [{ path, oid }] : [];
    });
    const maxChars = opts.maxChars ?? REVIEW_RULES_MAX_CHARS;
    const rules: ReviewRule[] = [];
    let chars = 0;
    let skipped = 0;
    for (const f of files) {
      const { applyTo, body } = parseReviewRule(await git(['cat-file', 'blob', f.oid]));
      if (body === '') continue;
      if (applyTo && !opts.fileList.some((file) => applyTo.some((glob) => posix.matchesGlob(file, glob)))) continue;
      if (chars + body.length > maxChars) {
        skipped++;
        continue;
      }
      rules.push({ path: f.path, body });
      chars += body.length;
    }
    if (skipped > 0) console.warn(`[review-rules] loaded ${rules.length}; ${skipped} file(s) left out by the ${maxChars} character limit`);
    return rules;
  } catch (err) {
    console.warn(`[review-rules] load failed: ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
}

const INTRO = `The reviewed repository keeps these rules in \`${REVIEW_RULES_DIR}/\`, read at the PR's base commit. `
  + 'Each applies to this PR: it names a changed file or names no files. '
  + 'Apply them with the same evidence bar as the rest of this prompt.';

/** `systemPrompt` with the rules appended, each under its source path. Unchanged when there are none. */
export function withReviewRules(systemPrompt: string, rules: readonly ReviewRule[]): string {
  if (rules.length === 0) return systemPrompt;
  const lines = [systemPrompt, '', '---', '', '# Review rules from the reviewed repository', '', INTRO, ''];
  for (const r of rules) lines.push(`Source: \`${r.path}\``, '', r.body, '');
  return lines.join('\n');
}
