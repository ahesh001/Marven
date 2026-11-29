const { createHash } = require('node:crypto');
const projects = {
  'ahesh001/labor': { name: 'LaborTracker', liveReleaseIds: [454820358] },
  'ahesh001/marven': { name: 'Marven AI', liveReleaseIds: [] },
};
const marker = '<!-- heshware-live -->';
function plainText(value) {
  return String(value || '').replaceAll(marker, '').replace(/```[\s\S]*?```/g, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]*>/g, '').replace(/^[\s#>*+-]+/gm, '').replace(/[`*_]/g, '').replace(/\s+/g, ' ').trim();
}
function isLiveRelease(release, confirmed = []) {
  return release?.draft === false && release.prerelease === false && Number.isSafeInteger(release.id) && release.id > 0
    && typeof release.tag_name === 'string' && !!release.tag_name.trim()
    && typeof release.published_at === 'string' && Number.isFinite(Date.parse(release.published_at))
    && (String(release.body || '').includes(marker) || confirmed.includes(release.id));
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
  const branch = 'codex/blog-updates';
  const path = '.heshware/blog/release-feed.json';
  let previous = null;
  try {
    const { data } = await github.rest.repos.getContent({ ...context.repo, path, ref: branch });
    if (data.encoding !== 'base64' || data.size > 900000) throw new Error('Invalid previous release feed');
    previous = JSON.parse(Buffer.from(data.content, 'base64').toString('utf8'));
  } catch (error) { if (error.status !== 404) throw error; }
  const confirmed = [...(previous?.confirmedLiveReleaseIds || [])];
  const tag = String(process.env.LIVE_RELEASE_TAG || '').trim();
  if (tag) {
    const { data: release } = await github.rest.repos.getReleaseByTag({ ...context.repo, tag });
    if (!isLiveRelease(release, [release.id])) throw new Error('Confirm only an existing published stable release');
    confirmed.push(release.id);
  }
  const releases = await github.paginate(github.rest.repos.listReleases, { ...context.repo, per_page: 100 });
  const feed = buildFeed(repo.full_name, releases, confirmed);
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
Object.assign(module.exports, { buildFeed, isLiveRelease, makePost, plainText });

