const { createHash } = require('node:crypto');
const projects = {
  'ahesh001/labor': { name: 'LaborTracker', liveReleaseIds: [454820358], productionWorkflows: ['.github/workflows/firebase-hosting-merge.yml'] },
  'ahesh001/marven': { name: 'Marven AI', liveReleaseIds: [], productionWorkflows: [] },
};
const marker = '<!-- heshware-live -->';
function plainText(value) {
  return String(value || '').replaceAll(marker, '').replace(/```[\s\S]*?```/g, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[<>]/g, '').replace(/^[\s#>*+-]+/gm, '').replace(/[`*_]/g, '').replace(/\s+/g, ' ').trim();
}
function stableRelease(release) {
  return release?.draft === false && release.prerelease === false && Number.isSafeInteger(release.id) && release.id > 0
    && typeof release.tag_name === 'string' && !!release.tag_name.trim()
    && typeof release.published_at === 'string' && Number.isFinite(Date.parse(release.published_at));
}
function isLiveRelease(release, confirmed = []) {
  return stableRelease(release) && confirmed.includes(release.id);
}
function trustedProductionRun(run, repo) {
  const allowed = projects[repo.full_name.toLowerCase()]?.productionWorkflows || [];
  return run?.status === 'completed' && run.conclusion === 'success'
    && ['push', 'workflow_dispatch'].includes(run.event) && run.head_branch === repo.default_branch
    && run.head_repository?.full_name?.toLowerCase() === repo.full_name.toLowerCase()
    && allowed.includes(run.path?.split('@')[0]) && /^[a-f0-9]{40}$/.test(run.head_sha || '');
}
function trustedProductionDeployment(deployment, status) {
  return deployment?.environment?.toLowerCase() === 'production'
    && deployment.task === 'deploy'
    && deployment.production_environment === true && deployment.transient_environment === false
    && status?.state === 'success' && /^[a-f0-9]{40}$/.test(deployment.sha || '');
}
async function deploymentProofs(github, repo) {
  const scope = { owner: repo.owner.login, repo: repo.name };
  const proofs = [];
  const config = projects[repo.full_name.toLowerCase()];
  for (const path of config.productionWorkflows) {
    const { data } = await github.rest.actions.listWorkflowRuns({ ...scope, workflow_id: path.split('/').pop(), branch: repo.default_branch, status: 'success', per_page: 10 });
    for (const run of data.workflow_runs.filter(run => trustedProductionRun(run, repo))) {
      proofs.push({ kind: 'workflow_run', sha: run.head_sha, id: run.id, url: `https://github.com/${repo.full_name}/actions/runs/${run.id}` });
    }
  }
  const { data: deployments } = await github.rest.repos.listDeployments({ ...scope, environment: 'production', per_page: 20 });
  for (const deployment of deployments) {
    if (deployment.environment?.toLowerCase() !== 'production' || !deployment.production_environment || deployment.transient_environment) continue;
    const { data: statuses } = await github.rest.repos.listDeploymentStatuses({ ...scope, deployment_id: deployment.id, per_page: 1 });
    if (trustedProductionDeployment(deployment, statuses[0])) proofs.push({ kind: 'deployment_status', sha: deployment.sha, id: deployment.id, url: `https://api.github.com/repos/${repo.full_name}/deployments/${deployment.id}` });
  }
  return proofs;
}
async function confirmDeployedReleases(github, repo, releases, previous = {}) {
  const evidence = [...(previous.deploymentEvidence || [])];
  const confirmed = [...(previous.confirmedLiveReleaseIds || [])];
  const candidates = releases.filter(release => stableRelease(release) && !evidence.some(item => item.releaseId === release.id));
  if (!candidates.length) return { confirmed, evidence };
  const scope = { owner: repo.owner.login, repo: repo.name };
  const proofs = await deploymentProofs(github, repo);
  if (!proofs.length) return { confirmed, evidence };
  for (const release of candidates) {
    let commit;
    try { ({ data: commit } = await github.rest.repos.getCommit({ ...scope, ref: `refs/tags/${release.tag_name}` })); }
    catch (error) { if (error.status === 404) continue; throw error; }
    if (!/^[a-f0-9]{40}$/.test(commit.sha || '')) throw new Error('Release tag did not resolve to a commit');
    for (const proof of proofs) {
      let included = commit.sha === proof.sha;
      if (!included) {
        try {
          const { data: comparison } = await github.rest.repos.compareCommitsWithBasehead({ ...scope, basehead: `${commit.sha}...${proof.sha}` });
          included = ['ahead', 'identical'].includes(comparison.status);
        } catch (error) { if (error.status !== 404) throw error; }
      }
      if (included) {
        confirmed.push(release.id); evidence.push({ releaseId: release.id, releaseCommit: commit.sha, ...proof }); break;
      }
    }
  }
  return { confirmed, evidence };
}
function makePost(project, release) {
  const title = plainText(release.name || release.tag_name).slice(0, 160);
  const notes = plainText(release.body);
  const excerpt = notes.length > 320 ? `${notes.slice(0, 317).trimEnd()}…` : notes;
  const slug = `release-${project.repo.replace('/', '-').toLowerCase()}-${createHash('sha256').update(String(release.id)).digest('hex').slice(0, 12)}`;
  return {
    slug, title: `${project.name} — ${title}`, date: release.published_at.slice(0, 10),
    summary: `${project.name}: ${excerpt || `Stable release ${title} is live.`}`,
    category: 'Project release', project: project.name,
    source: `https://github.com/${project.repo}/releases/tag/${encodeURIComponent(release.tag_name)}`,
    body: `## Live release\n\n${project.name} ${release.tag_name} is a published stable release marked live for Heshware announcements.\n\n## Release notes\n\n${notes.slice(0, 10000) || 'See the linked GitHub release for details.'}`,
    releaseId: release.id, live: true, publishedAt: release.published_at,
  };
}
function buildFeed(repo, releases, confirmed = []) {
  const config = projects[repo.toLowerCase()];
  if (!config) throw new Error('Repository is not allowed');
  const liveIds = [...new Set([...config.liveReleaseIds, ...confirmed])].filter(Number.isSafeInteger).sort((a,b) => a-b);
  const seen = new Set();
  const posts = releases.filter(release => isLiveRelease(release, liveIds)).filter(release => {
    if (seen.has(release.id)) return false;
    seen.add(release.id); return true;
  }).sort((a,b) => b.published_at.localeCompare(a.published_at)).slice(0, 50).map(release => makePost({ repo, name: config.name }, release));
  return { schemaVersion: 1, repo, confirmedLiveReleaseIds: liveIds, posts };
}
async function publish({ github, context, core }) {
  const { data: repo } = await github.rest.repos.get(context.repo);
  if (repo.private || repo.visibility !== 'public' || !projects[repo.full_name.toLowerCase()]) throw new Error('Allowlisted public projects only');
  if (context.eventName === 'workflow_run') {
    const { data: run } = await github.rest.actions.getWorkflowRun({ ...context.repo, run_id: context.payload.workflow_run.id });
    if (!trustedProductionRun(run, repo)) { core.info('Ignoring non-production or unsuccessful workflow'); return; }
  }
  if (context.eventName === 'deployment_status') {
    const { data: deployment } = await github.rest.repos.getDeployment({ ...context.repo, deployment_id: context.payload.deployment.id });
    const { data: statuses } = await github.rest.repos.listDeploymentStatuses({ ...context.repo, deployment_id: deployment.id, per_page: 1 });
    if (!trustedProductionDeployment(deployment, statuses[0])) { core.info('Ignoring non-production or unsuccessful deployment'); return; }
  }
  const branch = 'codex/blog-updates';
  const path = '.heshware/blog/release-feed.json';
  let previous = null;
  try {
    const { data } = await github.rest.repos.getContent({ ...context.repo, path, ref: branch });
    if (data.encoding !== 'base64' || data.size > 900000) throw new Error('Invalid previous release feed');
    previous = JSON.parse(Buffer.from(data.content, 'base64').toString('utf8'));
  } catch (error) { if (error.status !== 404) throw error; }
  const releases = await github.paginate(github.rest.repos.listReleases, { ...context.repo, per_page: 100 });
  const { confirmed, evidence } = await confirmDeployedReleases(github, repo, releases, previous || {});
  const feed = buildFeed(repo.full_name, releases, confirmed);
  feed.deploymentEvidence = evidence;
  await publishRealtimeFeed({ feed, core });
  if (JSON.stringify(previous) === JSON.stringify(feed)) { core.info('No live release changes'); return; }
  const { execFileSync } = require('node:child_process');
  const fs = require('node:fs');
  const git = args => execFileSync('git', args, { encoding: 'utf8' });
  if (git(['ls-remote', '--heads', 'origin', branch]).trim()) {
    git(['fetch', 'origin', `refs/heads/${branch}`]); git(['checkout', '-B', branch, 'FETCH_HEAD']);
  } else git(['checkout', '-b', branch]);
  fs.mkdirSync('.heshware/blog', { recursive: true });
  fs.writeFileSync(path, JSON.stringify(feed, null, 2) + '\n');
  git(['config', 'user.name', 'github-actions[bot]']);
  git(['config', 'user.email', '41898282+github-actions[bot]@users.noreply.github.com']);
  git(['add', '-f', path]); git(['commit', '-m', 'docs: publish verified live release feed']);
  git(['push', 'origin', `HEAD:refs/heads/${branch}`]);
  core.info(`Published ${feed.posts.length} live releases`);
}
module.exports = publish;
Object.assign(module.exports, { buildFeed, isLiveRelease, stableRelease, makePost, plainText, trustedProductionRun, trustedProductionDeployment, confirmDeployedReleases, publishRealtimeFeed });

async function publishRealtimeFeed({ feed, core, request = fetch }) {
  if (!projects[feed.repo?.toLowerCase()]) throw new Error('Repository is not allowed');
  const provider = 'projects/952640877648/locations/global/workloadIdentityPools/heshware-blog/providers/github';
  const audience = `//iam.googleapis.com/${provider}`;
  // Tokens stay in memory; no service account keys or cross-repository secrets.
  const oidc = await core.getIDToken(audience);
  const tokenResponse = await request('https://sts.googleapis.com/v1/token', {
    method: 'POST', signal: AbortSignal.timeout(30000),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      audience, grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
      requested_token_type: 'urn:ietf:params:oauth:token-type:access_token',
      subject_token_type: 'urn:ietf:params:oauth:token-type:jwt', subject_token: oidc,
      scope: 'https://www.googleapis.com/auth/datastore',
    }),
  });
  if (!tokenResponse.ok) throw new Error(`Release publisher identity exchange failed (${tokenResponse.status})`);
  const { access_token: token } = await tokenResponse.json();
  if (!token) throw new Error('Missing release publisher identity');
  core.setSecret(token);
  const url = `https://firestore.googleapis.com/v1/projects/heshware-4ae22/databases/(default)/documents/publicProjectReleaseFeeds/${feed.repo.split('/')[1].toLowerCase()}`;
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const text = JSON.stringify(feed);
  if (Buffer.byteLength(text) > 900000) throw new Error('Release feed too large');
  const previous = await request(url, { headers, signal: AbortSignal.timeout(30000) });
  if (previous.ok && (await previous.json()).fields?.feedJson?.stringValue === text) {
    core.info('Real-time release feed already current'); return;
  }
  if (!previous.ok && previous.status !== 404) throw new Error(`Reading real-time feed failed (${previous.status})`);
  const response = await request(url, {
    method: 'PATCH', headers, signal: AbortSignal.timeout(30000),
    body: JSON.stringify({ fields: { feedJson: { stringValue: text }, publishedAt: { timestampValue: new Date().toISOString() } } }),
  });
  if (!response.ok) throw new Error(`Publishing real-time feed failed (${response.status})`);
  core.info(`Published real-time release feed: ${feed.posts.length} verified releases`);
}
