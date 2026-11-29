import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { _electron as electron } from 'playwright';

// This installs a real per-user NSIS application and writes its uninstall registration on a disposable hosted runner.
assert.equal(process.platform, 'win32');
assert.equal(process.env.TILIAN_UPGRADE_RUNNER, 'github-hosted');
const exec = promisify(execFile);
const root = resolve(import.meta.dirname, '..');
const version = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).version;
const release = join(root, 'release');
const name = 'AlgoPractice-' + version + '-win-x64.exe';
const candidate = join(release, name);
const work = await mkdtemp(join(process.env.RUNNER_TEMP, 'tilian-upgrade-'));
const installed = join(work, 'installed'), profile = join(work, 'data'), cache = join(work, 'cache');
const env = { ...process.env, LOCALAPPDATA: cache, ALGOPRACTICE_DATA_DIR: profile, ALGOPRACTICE_DISABLE_AUTO_UPDATE: '1' };
delete env.ELECTRON_RUN_AS_NODE;
const base = 'https://github.com/xhuandy666/AlgoPractice/releases';
const oldUrl = base + '/download/v0.98.0/AlgoPractice-0.98.0-win-x64.exe';
const fixtureDraft = 'class Solution:\n    def arrayTotal(self, nums):\n        return sum(nums)  # Windows upgrade\n';
const checks = [];
const seen = new Set();
let app, page, server, passed = false;
function mark(message) { checks.push(message); console.log('PASS', message); }
async function digest(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}
async function install(path) {
  await exec(path, ['/S', '/currentuser', '/D=' + installed], { timeout: 180000, windowsHide: true });
}
async function launch(expected) {
  app = await electron.launch({ executablePath: join(installed, '题炼.exe'), env, cwd: work, timeout: 60000 });
  page = await app.firstWindow();
  await page.getByRole('navigation', { name: '主导航' }).waitFor();
  const actual = await app.evaluate(({ app }) => ({ version: app.getVersion(), profile: app.getPath('userData'), packaged: app.isPackaged }));
  assert.deepEqual(actual, { version: expected, profile, packaged: true });
}
const api = (name, ...args) => page.evaluate(([name, args]) => window.algo[name](...args), [name, args]);
function database() {
  const db = new DatabaseSync(join(profile, 'practice.sqlite'), { readOnly: true });
  try {
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    return { version: db.prepare('PRAGMA user_version').get().user_version,
      draft: db.prepare("SELECT code, revision FROM drafts WHERE problem_id='array-total' AND language='python' AND scope_id='practice'").get() };
  } finally { db.close(); }
}
try {
  await mkdir(cache);
  const baseline = join(work, 'baseline.exe');
  await exec('curl.exe', ['--fail', '--location', '--retry', '3', '--silent', '--show-error', '--output', baseline, oldUrl], { timeout: 180000 });
  assert.equal(await digest(baseline), '4d46a38bb4711b8b22ca789f031981d2da99b9417267c65bbcf0289e4121c109');
  await install(baseline);
  await launch('0.98.0');
  assert.equal((await api('updateState')).mode, 'native');
  await api('setAutomaticUpdates', false);
  await api('startPractice', 'array-total', 'python');
  await api('saveDraft', 'array-total', 'python', fixtureDraft);
  const before = database();
  assert.equal(before.version, 11); assert.equal(before.draft.code, fixtureDraft);
  mark('Published v0.98.0 NSIS installs and its schema 11 database records a draft');

  const tag = 'v' + version, pageUrl = base + '/tag/' + tag;
  const sha256 = await digest(candidate), size = (await stat(candidate)).size;
  const metadata = { tag_name: tag, html_url: pageUrl, draft: false, prerelease: false,
    assets: [{ name, size, digest: 'sha256:' + sha256, browser_download_url: base + '/download/' + tag + '/' + name }] };
  const prefix = '/xhuandy666/AlgoPractice/releases';
  const assetPath = prefix + '/download/' + tag + '/';
  const yaml = await readFile(join(release, 'latest.yml'));
  server = createServer((req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname;
    seen.add(path);
    if (path === prefix + '/latest' || path === '/repos' + prefix + '/latest') res.end(JSON.stringify(metadata));
    else if (path === prefix + '.atom') res.end('<feed><entry><title>题炼</title><link href="' + pageUrl + '"/><content>Upgrade smoke</content></entry></feed>');
    else if (path === assetPath + 'latest.yml') res.end(yaml);
    else if (path === assetPath + name) { res.setHeader('content-length', size); createReadStream(candidate).pipe(res); }
    else res.writeHead(404).end();
  });
  await new Promise((ok, fail) => server.listen(0, '127.0.0.1', ok).once('error', fail));
  // The candidate is not yet published. Redirect only release requests from the two real updater transports.
  await app.evaluate(({ net }, port) => {
    const request = net.request.bind(net);
    net.request = options => {
      const url = new URL(typeof options === 'string' ? options : options.url || (options.protocol + '//' + (options.hostname || options.host) + options.path));
      if (!['github.com', 'api.github.com'].includes(url.hostname)) throw new Error('Unexpected update URL');
      const { headers, method, session, redirect } = typeof options === 'object' ? options : {};
      return request({ url: 'http://127.0.0.1:' + port + url.pathname + url.search, headers, method, session, redirect });
    };
  }, server.address().port);
  const discovery = await api('checkForAppUpdate');
  assert.equal(discovery.phase, 'available', JSON.stringify({ discovery, paths: [...seen] }));
  assert.equal(discovery.latestVersion, version);
  const download = await api('downloadAppUpdate');
  assert.equal(download.phase, 'downloaded', JSON.stringify({ download, paths: [...seen] }));
  assert.ok(seen.has(assetPath + name) && seen.has(assetPath + 'latest.yml'));
  const pending = join(cache, 'algopractice-updater', 'pending');
  const executables = (await readdir(pending)).filter(file => file.endsWith('.exe'));
  assert.equal(executables.length, 1);
  const verified = join(pending, executables[0]);
  assert.equal(await digest(verified), sha256);
  mark('The installed v0.98.0 updater discovers the candidate and downloads its verified, full-size NSIS installer');
  // Run the exact downloaded installer without --force-run so the test controls the first boot and its profile.
  await app.close(); app = null;
  await install(verified);
  await launch(version);
  const after = database();
  assert.ok(after.version >= 14); assert.deepEqual(after.draft, before.draft);
  assert.equal((await api('loadDraft', 'array-total', 'python')).code, fixtureDraft);
  assert.equal(await page.evaluate(() => typeof window.algo.prepareAuthoringAi), 'function');
  assert.equal((await api('updateState')).mode, 'native');
  mark('First installed launch migrates schema 11, preserves the draft and revision, and loads the new workbench');
  passed = true;
} finally {
  if (app) await app.close();
  if (server) { server.closeAllConnections(); await new Promise(ok => server.close(ok)); }
  const evidence = join(root, 'evidence');
  await mkdir(evidence, { recursive: true });
  await writeFile(join(evidence, 'windows-upgrade.json'), JSON.stringify({ passed, version, baseline: '0.98.0', checks, served: [...seen] }, null, 2));
}
