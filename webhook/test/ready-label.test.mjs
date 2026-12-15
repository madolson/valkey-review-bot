import assert from 'node:assert/strict';
import test from 'node:test';
import './support/ts-resolve.mjs';
import { fakeGitHub } from './support/fakes.mjs';

const {
  LABEL_PERMISSIONS, MAX_RECONCILE_ATTEMPTS, createReadyLabelApplier, reconcileReadyLabel, runReadyLabelHandler,
} = await import('../src/ready-label.ts');
const { renderReviewState, stripHeadsLine } = await import('../../agents/common/src/review-state.ts');

const REPO = 'example-org/valkey';
const BOT = 'example-reviewer[bot]';
const LABEL = 'ready-for-human-review';
const INSTALLATION = 42;
const APP_ID = 123456;
const HEAD = 'abcdef0123456789deadbeefcafebabe01234567';
const BASE = 'unstable';
const blocking = { location: 'src/server.c:10', summary: 'Incorrect result.', blocking: true, resolved: false };

function stateBody({ ready = true, sha = HEAD, base = BASE, full = sha, fullBase = base } = {}) {
  return renderReviewState({
    status: ready ? 'ready_for_human_review' : 'needs_work',
    summary: 'Review complete.', findings: ready ? [] : [blocking], direction: '',
    risk: 'low', risk_reason: 'Small change.', backport: { verdict: 'not_needed', reason: 'New feature.', branches: [] },
  }, { head: sha, base, fullReview: full, fullReviewBase: fullBase });
}

function appComment({ ready = true, sha = HEAD, login = BOT, appId = APP_ID, body = stateBody({ ready, sha }) } = {}) {
  return { body, user: { login }, performed_via_github_app: { id: appId } };
}

function pullJson({ state = 'open', draft = false, sha = HEAD, base = BASE, labels = [] } = {}) {
  return { status: 200, json: { state, draft, head: { sha }, base: { ref: base }, labels: labels.map((name) => ({ name })) } };
}

const installed = (id = INSTALLATION, login = 'example-org') => ({ status: 200, json: { id, account: { login } } });

function githubRoutes({
  pull = pullJson(),
  comments = [appComment()],
  addStatus = 200,
  addJson = {},
  deleteStatus = 200,
  installation = installed(),
} = {}) {
  return {
    [`GET repos/${REPO}/installation`]: installation,
    [`GET repos/${REPO}/pulls/7`]: pull,
    [`GET repos/${REPO}/issues/7/comments?per_page=100&page=1`]: { status: 200, json: comments },
    [`POST repos/${REPO}/issues/7/labels`]: { status: addStatus, json: addJson },
    [`DELETE repos/${REPO}/issues/7/labels/${encodeURIComponent(LABEL)}`]: { status: deleteStatus, json: {} },
  };
}

function setupApplier({
  github = githubRoutes(),
  labelsByRepo = { [REPO]: LABEL },
  allowedRepos = [REPO],
} = {}) {
  const issued = [];
  const logs = [];
  const api = fakeGitHub(github);
  const apply = createReadyLabelApplier({
    allowedRepos,
    labelsByRepo,
    appId: APP_ID,
    botLogin: BOT,
    appApi: async () => api,
    issueToken: async (request) => {
      issued.push(request);
      return { token: 'ghs_label', expiresAt: '2026-10-13T13:00:00Z' };
    },
    githubApi: (token) => {
      assert.equal(token, 'ghs_label');
      return api;
    },
    log: (line) => logs.push(line),
    warn: (line) => logs.push(line),
  });
  return { apply, issued, logs, api };
}

async function reconcile(opts) {
  const github = githubRoutes(opts);
  const api = fakeGitHub(github);
  const logs = [];
  const decision = await reconcileReadyLabel({
    api,
    repo: REPO,
    prNumber: 7,
    appId: APP_ID,
    botLogin: BOT,
    label: LABEL,
    log: (line) => logs.push(line),
    warn: (line) => logs.push(line),
  });
  return { decision, api, logs };
}

test('only a full review of the current head and base with valid label fields counts', async () => {
  const ready = stateBody();
  const oldHeads = { head: HEAD, base: BASE, full_review: HEAD, full_review_base: BASE, open_locations: [] };
  const legacy = stripHeadsLine(ready);
  const samePrefix = HEAD.slice(0, 10) + '0'.repeat(30);
  for (const body of [
    legacy, legacy + '\n<!-- valkey-reviewer:heads {} -->', ready + '\ntrailing text',
    legacy + '\n<!-- valkey-reviewer:heads ' + JSON.stringify(oldHeads) + ' -->',
    stateBody({ sha: samePrefix }), stateBody({ full: samePrefix }), stateBody({ full: null, fullBase: null }),
    stateBody({ full: HEAD.slice(0, 10), fullBase: null }), stateBody({ fullBase: 'other' }), stateBody({ base: 'other' }),
    ready.replace('"ready_for_human_review"', '"unknown"'), legacy + '\n<!-- valkey-reviewer:heads { -->',
  ]) {
    assert.equal((await reconcile({ pull: pullJson({ labels: [LABEL] }), comments: [appComment({ body })] })).decision, 'removed');
  }
});

test("the bot's ready verdict labels the open PR without reading review threads", async () => {
  const { apply, issued, api } = setupApplier();
  assert.deepEqual(await apply({ installation_id: INSTALLATION, repo: REPO, pr_number: 7, label: 'ignored' }), {
    ok: true, decision: 'added',
  });
  assert.deepEqual(issued, [{
    installationId: INSTALLATION,
    repositoryNames: ['valkey'],
    permissions: LABEL_PERMISSIONS,
  }]);
  assert.equal('contents' in LABEL_PERMISSIONS, false);
  assert.equal('issues' in LABEL_PERMISSIONS, false);
  assert.equal(LABEL_PERMISSIONS.pull_requests, 'write');
  const post = api.calls.find((c) => c.method === 'POST');
  assert.deepEqual(post.body, { labels: [LABEL] });
});

test('discussion cannot override the verdict on the current revision', async () => {
  for (const body of ['I disagree with the finding.', 'Thanks, I will fix this tomorrow.', 'Fixed and resolved.']) {
    const reply = { user: { login: 'maintainer' }, body };
    const needsWork = [appComment({ ready: false }), reply];
    assert.equal((await reconcile({ comments: needsWork })).decision, 'already-off');
    assert.equal((await reconcile({ pull: pullJson({ labels: [LABEL] }), comments: needsWork })).decision, 'removed');
    assert.equal((await reconcile({ comments: [appComment(), reply] })).decision, 'added');
  }
});

test('a ready comment for another head is not this head', async () => {
  const other = 'a'.repeat(40);
  const { decision } = await reconcile({
    pull: pullJson({ labels: [LABEL] }),
    comments: [appComment({ sha: other })],
  });
  assert.equal(decision, 'removed');
});

test('a forged comment that copies the marker without our bot login is ignored', async () => {
  const { decision, api } = await reconcile({
    comments: [appComment({ login: 'attacker' })],
  });
  assert.equal(decision, 'already-off');
  assert.ok(!api.calls.some((c) => c.method === 'POST'));
});

test('draft and closed pull requests drop the label', async () => {
  for (const pull of [pullJson({ draft: true, labels: [LABEL] }), pullJson({ state: 'closed', labels: [LABEL] })]) {
    const { decision } = await reconcile({ pull, comments: [appComment()] });
    assert.equal(decision, 'removed');
  }
});

test('deleting the state comment or replacing it with a different App removes the label', async () => {
  for (const comments of [[], [appComment({ appId: APP_ID + 1 })]]) {
    assert.equal((await reconcile({ pull: pullJson({ labels: [LABEL] }), comments })).decision, 'removed');
  }
});

test('a missing repository label is logged and not created', async () => {
  const { decision, logs, api } = await reconcile({ addStatus: 404, comments: [appComment()] });
  assert.equal(decision, 'missing-label');
  assert.match(logs.join('\n'), /missing-label/);
  assert.equal(api.calls.filter((c) => c.method === 'POST').length, 1);
  assert.ok(!api.calls.some((c) => c.method === 'DELETE'));
});

test('the caller cannot supply the label name', async () => {
  const { apply, api } = setupApplier();
  await apply({ installation_id: INSTALLATION, repo: REPO, pr_number: 7, label: 'pwned' });
  const post = api.calls.find((c) => c.method === 'POST');
  assert.deepEqual(post.body, { labels: [LABEL] });
  assert.equal(JSON.stringify(post.body).includes('pwned'), false);
});

test('the result never includes a token', async () => {
  const { apply } = setupApplier();
  const result = await apply({ installation_id: INSTALLATION, repo: REPO, pr_number: 7 });
  assert.equal('token' in result, false);
  assert.equal(JSON.stringify(result).includes('ghs_label'), false);
});

test('refuses an installation that is not the App installation on the repository', async () => {
  const { apply, issued } = setupApplier();
  assert.deepEqual(await apply({ installation_id: 99, repo: REPO, pr_number: 7 }), {
    error: `installation 99 is not the App's installation on ${REPO}`,
  });
  assert.deepEqual(issued, []);
});

test('refuses repositories outside the routed set without calling GitHub', async () => {
  const { apply, api, issued } = setupApplier();
  assert.deepEqual(await apply({ installation_id: INSTALLATION, repo: 'example-org/other', pr_number: 7 }), {
    error: 'repo example-org/other is not a routed repository',
  });
  assert.deepEqual(api.calls, []);
  assert.deepEqual(issued, []);
});

test('refuses a malformed request without calling GitHub', async () => {
  const { apply, api } = setupApplier();
  assert.deepEqual(await apply({ installation_id: INSTALLATION, repo: REPO }), { error: 'invalid pr_number' });
  assert.deepEqual(await apply({ repo: REPO, pr_number: 7 }), { error: 'invalid installation_id' });
  assert.deepEqual(await apply({ installation_id: INSTALLATION, repo: 'valkey', pr_number: 7 }), { error: 'repo must be "owner/name"' });
  assert.deepEqual(api.calls, []);
});

test('a push while the old verdict is being read prevents an add', async () => {
  let sha = HEAD;
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const api = fakeGitHub({
    [`GET repos/${REPO}/pulls/7`]: () => pullJson({ sha }),
    [`GET repos/${REPO}/issues/7/comments?per_page=100&page=1`]: async () => {
      started.resolve();
      await resume.promise;
      return { status: 200, json: [appComment()] };
    },
  });
  const run = reconcileReadyLabel({ api, repo: REPO, prNumber: 7, appId: APP_ID, botLogin: BOT, label: LABEL });
  await started.promise;
  sha = 'b'.repeat(40);
  resume.resolve();
  assert.equal(await run, 'already-off');
  assert.ok(api.calls.every((call) => call.method === 'GET'));
});

test('an add on a head that then moves is undone on the next attempt', async () => {
  const headB = 'b'.repeat(40);
  const labels = [];
  const shas = [HEAD, HEAD, headB, headB, headB];
  const api = fakeGitHub({
    [`GET repos/${REPO}/pulls/7`]: () => pullJson({ sha: shas.shift() ?? headB, labels: [...labels] }),
    [`GET repos/${REPO}/issues/7/comments?per_page=100&page=1`]: { status: 200, json: [appComment()] },
    [`POST repos/${REPO}/issues/7/labels`]: () => {
      labels.push(LABEL);
      return { status: 200, json: {} };
    },
    [`DELETE repos/${REPO}/issues/7/labels/${encodeURIComponent(LABEL)}`]: () => {
      labels.splice(0);
      return { status: 200, json: {} };
    },
  });
  const decision = await reconcileReadyLabel({
    api,
    repo: REPO, prNumber: 7, appId: APP_ID, botLogin: BOT, label: LABEL,
    log() {}, warn() {},
  });
  assert.equal(decision, 'removed');
  assert.ok(api.calls.some((c) => c.method === 'POST'));
  assert.ok(api.calls.some((c) => c.method === 'DELETE'));
  assert.deepEqual(labels, []);
});

test('a same-head verdict rewrite during a label write is reconciled in either direction', async () => {
  for (const initiallyReady of [true, false]) {
    let ready = initiallyReady;
    let labeled = !ready;
    const api = fakeGitHub({
      [`GET repos/${REPO}/pulls/7`]: () => pullJson({ labels: labeled ? [LABEL] : [] }),
      [`GET repos/${REPO}/issues/7/comments?per_page=100&page=1`]: () => ({ status: 200, json: [appComment({ ready })] }),
      [`POST repos/${REPO}/issues/7/labels`]: () => {
        labeled = true;
        ready = !initiallyReady;
        return { status: 200, json: {} };
      },
      [`DELETE repos/${REPO}/issues/7/labels/${encodeURIComponent(LABEL)}`]: () => {
        labeled = false;
        ready = !initiallyReady;
        return { status: 200, json: {} };
      },
    });
    const decision = await reconcileReadyLabel({ api, repo: REPO, prNumber: 7, appId: APP_ID, botLogin: BOT, label: LABEL });
    assert.equal(decision, initiallyReady ? 'removed' : 'added');
    assert.equal(labeled, ready);
  }
});

test('an add on the last attempt is removed before returning stale-head', async () => {
  const headB = 'b'.repeat(40);
  const labels = [];
  const shas = [];
  for (let i = 0; i < MAX_RECONCILE_ATTEMPTS - 1; i++) shas.push(HEAD, headB);
  shas.push(HEAD, HEAD, headB);
  const api = fakeGitHub({
    [`GET repos/${REPO}/pulls/7`]: () => pullJson({ sha: shas.shift() ?? headB, labels: [...labels] }),
    [`GET repos/${REPO}/issues/7/comments?per_page=100&page=1`]: { status: 200, json: [appComment()] },
    [`POST repos/${REPO}/issues/7/labels`]: () => {
      labels.push(LABEL);
      return { status: 200, json: {} };
    },
    [`DELETE repos/${REPO}/issues/7/labels/${encodeURIComponent(LABEL)}`]: () => {
      labels.splice(0);
      return { status: 200, json: {} };
    },
  });
  const decision = await reconcileReadyLabel({
    api,
    repo: REPO, prNumber: 7, appId: APP_ID, botLogin: BOT, label: LABEL,
    log() {}, warn() {},
  });
  assert.equal(decision, 'stale-head');
  assert.equal(api.calls.filter((c) => c.method === 'POST').length, 1);
  assert.ok(api.calls.some((c) => c.method === 'DELETE'));
  assert.deepEqual(labels, []);
  assert.equal(shas.length, 0);
});

test('a 403 that refuses to create the label is missing-label; another 403 rejects', async () => {
  const missing = await reconcile({
    addStatus: 403,
    addJson: { message: 'You do not have permission to create labels on this repository' },
  });
  assert.equal(missing.decision, 'missing-label');
  await assert.rejects(() => reconcile({
    addStatus: 403,
    addJson: { message: 'You have exceeded a secondary rate limit.' },
  }), /returned 403/);
});

test('a read that throws after an add removes the label and rejects', async () => {
  const labels = [];
  let pulls = 0;
  const api = fakeGitHub({
    [`GET repos/${REPO}/pulls/7`]: () => {
      pulls += 1;
      if (pulls >= 3) throw new Error('HTTP 502');
      return pullJson({ labels: [...labels] });
    },
    [`GET repos/${REPO}/issues/7/comments?per_page=100&page=1`]: { status: 200, json: [appComment()] },
    [`POST repos/${REPO}/issues/7/labels`]: () => {
      labels.push(LABEL);
      return { status: 200, json: {} };
    },
    [`DELETE repos/${REPO}/issues/7/labels/${encodeURIComponent(LABEL)}`]: () => {
      labels.splice(0);
      return { status: 200, json: {} };
    },
  });
  await assert.rejects(() => reconcileReadyLabel({
    api,
    repo: REPO, prNumber: 7, appId: APP_ID, botLogin: BOT, label: LABEL,
    log() {}, warn() {},
  }), /HTTP 502/);
  assert.ok(api.calls.some((c) => c.method === 'DELETE'));
  assert.deepEqual(labels, []);
});

test('an add is removed when the Lambda is about to time out', async () => {
  const headB = 'b'.repeat(40);
  const labels = [];
  let posted = false;
  const shas = [HEAD, HEAD, headB];
  const api = fakeGitHub({
    [`GET repos/${REPO}/pulls/7`]: () => pullJson({ sha: shas.shift() ?? headB, labels: [...labels] }),
    [`GET repos/${REPO}/issues/7/comments?per_page=100&page=1`]: { status: 200, json: [appComment()] },
    [`POST repos/${REPO}/issues/7/labels`]: () => {
      posted = true;
      labels.push(LABEL);
      return { status: 200, json: {} };
    },
    [`DELETE repos/${REPO}/issues/7/labels/${encodeURIComponent(LABEL)}`]: () => {
      labels.splice(0);
      return { status: 200, json: {} };
    },
  });
  const decision = await reconcileReadyLabel({
    api,
    repo: REPO, prNumber: 7, appId: APP_ID, botLogin: BOT, label: LABEL,
    remainingMs: () => (posted ? 1_000 : 30_000),
    log() {}, warn() {},
  });
  assert.equal(decision, 'stale-head');
  assert.ok(api.calls.some((c) => c.method === 'DELETE'));
  assert.deepEqual(labels, []);
});

test('operational failures reject so Lambda retries; validation errors resolve', async () => {
  const handler = (event) => runReadyLabelHandler(async (e) => {
    if (e.pr_number === 'boom') throw new Error('ServiceUnavailableException');
    return { error: 'invalid pr_number' };
  }, event);
  await assert.rejects(() => handler({ pr_number: 'boom' }), /ServiceUnavailableException/);
  assert.deepEqual(await handler({}), { error: 'invalid pr_number' });
});
