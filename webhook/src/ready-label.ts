import { STATE_MARKER, headsJson } from '../../agents/common/src/review-heads.js';
import { isAppLogin, type GitHubUser } from './config.js';
import { fetchRepoInstallation, type GitHubApi } from './github.js';

/**
 * Projects this App's review readiness onto one PR label. Callers send
 * only `{ installation_id, repo, pr_number }`. The label name comes from
 * the environment, never from the event. The token minted here is
 * `pull_requests: write` and `metadata: read`. That adds or removes a
 * label that already exists on the pull request. It cannot create one:
 * GitHub answers 403, which is logged as `missing-label`.
 *
 * The runtime records the verdict and the head and base of the last full
 * review in its state comment. A ready verdict for the current revision
 * puts the label on an open, non-draft PR.
 *
 * Re-read the PR before a mutation and check the verdict again afterwards
 * to catch a concurrent push, retarget or state rewrite.
 * If attempts run out after an add, or a later read throws, the label
 * is removed before the invocation ends. A new attempt does not start
 * when the Lambda has under ten seconds left.
 */

export const LABEL_PERMISSIONS = { pull_requests: 'write', metadata: 'read' } as const;

/** Stop before a new attempt when the Lambda has less than this left. */
export const MIN_REMAINING_MS = 10_000;

/** Restarts when the head or the predicate moves under a reconcile. */
export const MAX_RECONCILE_ATTEMPTS = 4;

export interface LabelTokenRequest {
  readonly installationId: number;
  readonly repositoryNames: string[];
  readonly permissions: typeof LABEL_PERMISSIONS;
}

export interface ReadyLabelEvent {
  readonly installation_id?: unknown;
  readonly repo?: unknown;
  readonly pr_number?: unknown;
}

export type ReadyLabelResult = { ok: true; decision: string } | { error: string };

export interface ReconcileDeps {
  readonly api: GitHubApi;
  readonly repo: string;
  readonly prNumber: number;
  readonly appId: number;
  readonly botLogin: string;
  readonly label: string;
  /** Milliseconds until the Lambda invocation is frozen. Absent in tests. */
  readonly remainingMs?: () => number;
  readonly log?: (line: string) => void;
  readonly warn?: (line: string) => void;
}

export interface ReadyLabelDeps {
  readonly allowedRepos: readonly string[];
  readonly labelsByRepo: Readonly<Record<string, string>>;
  readonly appId: number;
  readonly botLogin: string;
  readonly remainingMs?: () => number;
  readonly appApi: () => Promise<GitHubApi>;
  readonly issueToken: (request: LabelTokenRequest) => Promise<{ token: string; expiresAt: string }>;
  readonly githubApi: (token: string) => GitHubApi;
  readonly log?: (line: string) => void;
  readonly warn?: (line: string) => void;
}

interface IssueComment {
  readonly body?: string | null;
  readonly user?: GitHubUser;
  readonly performed_via_github_app?: { readonly id?: unknown } | null;
}

interface PullSnapshot {
  readonly state: string;
  readonly draft: boolean;
  readonly headSha: string;
  readonly base: string;
  readonly labels: readonly string[];
}

function sameHead(a: PullSnapshot, b: PullSnapshot): boolean {
  return a.headSha === b.headSha && a.base === b.base && a.state === b.state && a.draft === b.draft;
}

function hasLabel(pull: PullSnapshot, label: string): boolean {
  return pull.labels.some((name) => name.toLowerCase() === label.toLowerCase());
}

async function readWant(
  deps: ReconcileDeps,
  pull: PullSnapshot,
): Promise<boolean> {
  if (pull.state !== 'open' || pull.draft) return false;
  const comments = await listComments(deps.api, `repos/${deps.repo}/issues/${deps.prNumber}/comments`);
  const state = findAppStateComment(comments, deps.botLogin, deps.appId);
  const record = state?.body ? headsJson(state.body) : null;
  return record?.status === 'ready_for_human_review'
    && /^[0-9a-f]{40}$/.test(pull.headSha)
    && record.head === pull.headSha && record.full_review === pull.headSha
    && record.base === pull.base && record.full_review_base === pull.base;
}

export async function reconcileReadyLabel(deps: ReconcileDeps): Promise<string> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const warn = deps.warn ?? ((line: string) => console.warn(line));
  const { repo, prNumber, label } = deps;
  const remainingMs = deps.remainingMs ?? (() => Number.POSITIVE_INFINITY);
  let leftoverAdd = false;

  try {
    for (let attempt = 1; attempt <= MAX_RECONCILE_ATTEMPTS; attempt++) {
      if (remainingMs() < MIN_REMAINING_MS) {
        log(`[ready-label] repo=${repo} pr=${prNumber} stopping with ${remainingMs()}ms left`);
        break;
      }
      const pull = await fetchPull(deps.api, repo, prNumber);
      const want = await readWant(deps, pull);

      const latest = await fetchPull(deps.api, repo, prNumber);
      if (!sameHead(pull, latest)) {
        log(`[ready-label] repo=${repo} pr=${prNumber} stale-head attempt=${attempt}`);
        continue;
      }

      const has = hasLabel(latest, label);
      let decision: string;
      let mutated = false;
      if (want && has) {
        decision = 'already-on';
      } else if (want && !has) {
        decision = await addLabel(deps.api, repo, prNumber, label);
        mutated = decision === 'added' || decision === 'missing-label';
        leftoverAdd = decision === 'added';
      } else if (!want && has) {
        await removeLabel(deps.api, repo, prNumber, label);
        leftoverAdd = false;
        decision = 'removed';
        mutated = true;
      } else {
        decision = 'already-off';
      }

      if (mutated) {
        const after = await fetchPull(deps.api, repo, prNumber);
        if (!sameHead(pull, after) || await readWant(deps, after) !== want) {
          log(`[ready-label] repo=${repo} pr=${prNumber} stale after ${decision} attempt=${attempt}`);
          continue;
        }
      }

      if (decision === 'missing-label') {
        warn(`[ready-label] repo=${repo} pr=${prNumber} missing-label=${JSON.stringify(label)}`);
      } else {
        log(`[ready-label] repo=${repo} pr=${prNumber} want=${want} decision=${decision}`);
      }
      return decision;
    }
  } catch (err) {
    if (leftoverAdd) {
      try {
        await removeLabel(deps.api, repo, prNumber, label);
      } catch (undo) {
        warn(`[ready-label] repo=${repo} pr=${prNumber} undo failed: ${undo instanceof Error ? undo.message : String(undo)}`);
      }
    }
    throw err;
  }

  if (leftoverAdd) await removeLabel(deps.api, repo, prNumber, label);
  warn(`[ready-label] repo=${repo} pr=${prNumber} stale-head after ${MAX_RECONCILE_ATTEMPTS} attempts`);
  return 'stale-head';
}

/**
 * Logs an operational failure and rethrows so an async Lambda invoke
 * retries it. Validation refusals (`{ error }`) resolve as success and
 * must not be thrown.
 */
export async function runReadyLabelHandler(
  apply: (event: ReadyLabelEvent) => Promise<ReadyLabelResult>,
  event: ReadyLabelEvent,
): Promise<ReadyLabelResult> {
  try {
    return await apply(event);
  } catch (err) {
    console.error('[ready-label] failed', err);
    throw err;
  }
}

export function createReadyLabelApplier(deps: ReadyLabelDeps): (event: ReadyLabelEvent) => Promise<ReadyLabelResult> {
  const allowed: ReadonlySet<string> = new Set(deps.allowedRepos.map((r) => r.toLowerCase()));
  const log = deps.log ?? console.log;
  const warn = deps.warn ?? console.warn;

  return async (event) => {
    const installationId = Number(event.installation_id);
    const repo = typeof event.repo === 'string' ? event.repo : '';
    const prNumber = Number(event.pr_number);
    const [owner, name, extra] = repo.split('/');
    if (!Number.isSafeInteger(installationId) || installationId <= 0) return { error: 'invalid installation_id' };
    if (!owner || !name || extra !== undefined) return { error: 'repo must be "owner/name"' };
    if (!Number.isSafeInteger(prNumber) || prNumber <= 0) return { error: 'invalid pr_number' };
    if (!allowed.has(repo.toLowerCase())) {
      warn(`[ready-label] refused repo=${repo}`);
      return { error: `repo ${repo} is not a routed repository` };
    }
    const label = labelForRepo(deps.labelsByRepo, repo);
    if (!label) {
      warn(`[ready-label] refused repo=${repo}: no label configured`);
      return { error: `repo ${repo} is not configured for a ready label` };
    }

    const installation = await fetchRepoInstallation(await deps.appApi(), repo);
    if (!installation) {
      warn(`[ready-label] refused repo=${repo}: the App is not installed there`);
      return { error: `the App is not installed on ${repo}` };
    }
    if (installation.id !== installationId || installation.account.toLowerCase() !== owner.toLowerCase()) {
      warn(`[ready-label] refused repo=${repo} installation=${installationId}: the App's installation is ${installation.id} on ${installation.account}`);
      return { error: `installation ${installationId} is not the App's installation on ${repo}` };
    }

    const { token } = await deps.issueToken({
      installationId,
      repositoryNames: [name],
      permissions: LABEL_PERMISSIONS,
    });
    const decision = await reconcileReadyLabel({
      api: deps.githubApi(token),
      repo,
      prNumber,
      appId: deps.appId,
      botLogin: deps.botLogin,
      label,
      remainingMs: deps.remainingMs,
      log,
      warn,
    });
    return { ok: true, decision };
  };
}

function labelForRepo(labelsByRepo: Readonly<Record<string, string>>, repo: string): string | undefined {
  const want = repo.toLowerCase();
  for (const [key, value] of Object.entries(labelsByRepo)) {
    if (key.toLowerCase() === want && value) return value;
  }
  return undefined;
}

function findAppStateComment(comments: readonly IssueComment[], botLogin: string, appId: number): IssueComment | undefined {
  let found: IssueComment | undefined;
  for (const comment of comments) {
    if (!isAppLogin(comment.user?.login, botLogin)) continue;
    if (typeof comment.body !== 'string' || !comment.body.startsWith(STATE_MARKER)) continue;
    const via = comment.performed_via_github_app;
    if (via && typeof via.id === 'number' && via.id !== appId) continue;
    found = comment;
  }
  return found;
}

async function fetchPull(api: GitHubApi, repo: string, prNumber: number): Promise<PullSnapshot> {
  const { status, json } = await api('GET', `repos/${repo}/pulls/${prNumber}`);
  if (status !== 200) throw new Error(`GET repos/${repo}/pulls/${prNumber} returned ${status}`);
  const pr = json as {
    state?: unknown;
    draft?: unknown;
    head?: { sha?: unknown };
    base?: { ref?: unknown };
    labels?: unknown;
  };
  if (typeof pr.state !== 'string' || typeof pr.head?.sha !== 'string' || typeof pr.base?.ref !== 'string' || !pr.base.ref) {
    throw new Error(`GET repos/${repo}/pulls/${prNumber} returned no state, head or base`);
  }
  const labels = Array.isArray(pr.labels)
    ? pr.labels.flatMap((item) => (typeof item === 'object' && item !== null && typeof (item as { name?: unknown }).name === 'string'
      ? [(item as { name: string }).name]
      : []))
    : [];
  return {
    state: pr.state,
    draft: pr.draft === true,
    headSha: pr.head.sha,
    base: pr.base.ref,
    labels,
  };
}

async function listComments(api: GitHubApi, path: string): Promise<IssueComment[]> {
  const out: IssueComment[] = [];
  for (let page = 1; page <= 30; page++) {
    const { status, json } = await api('GET', `${path}?per_page=100&page=${page}`);
    if (status !== 200) throw new Error(`GET ${path} returned ${status}`);
    if (!Array.isArray(json)) throw new Error(`GET ${path} returned no list`);
    out.push(...(json as IssueComment[]));
    if (json.length < 100) return out;
  }
  throw new Error(`GET ${path} exceeded the pagination limit`);
}

async function addLabel(api: GitHubApi, repo: string, prNumber: number, label: string): Promise<string> {
  const { status, json } = await api('POST', `repos/${repo}/issues/${prNumber}/labels`, { labels: [label] });
  if (status === 404 || status === 422 || refusesToCreateLabel(status, json)) return 'missing-label';
  if (status !== 200) throw new Error(`POST repos/${repo}/issues/${prNumber}/labels returned ${status}`);
  return 'added';
}

function refusesToCreateLabel(status: number, json: unknown): boolean {
  if (status !== 403) return false;
  const message = typeof json === 'object' && json !== null && typeof (json as { message?: unknown }).message === 'string'
    ? (json as { message: string }).message
    : '';
  return /create labels/i.test(message);
}

async function removeLabel(api: GitHubApi, repo: string, prNumber: number, label: string): Promise<void> {
  const path = `repos/${repo}/issues/${prNumber}/labels/${encodeURIComponent(label)}`;
  const { status } = await api('DELETE', path);
  // 404: the label is already off the issue.
  if (status !== 200 && status !== 204 && status !== 404) {
    throw new Error(`DELETE ${path} returned ${status}`);
  }
}
