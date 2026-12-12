import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { searchCatalog, trendingCatalog } from '../src/catalog.js';
import { assignCategories, installReviewed, prepareInstall } from '../src/discovery.js';
import { view } from '../src/actions.js';
import { vault } from '../src/core.js';
import { Store } from '../src/storage.js';
import { executeAgentTool } from '../src/tools.js';

test('catalog falls back after a source failure and deduplicates registry packages against npm', async t => {
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.includes('skills.sh')) return new Response('unavailable', { status: 503 });
    if (url.includes('api.github.com')) return Response.json({ items: [{ full_name: 'example/react-skills', stargazers_count: 12 }] });
    if (url.includes('modelcontextprotocol.io')) return Response.json({ servers: [{ server: {
      name: 'com.example/react-mcp', version: '1.2.3', packages: [{ registryType: 'npm', identifier: 'react-mcp', version: '1.2.3', transport: { type: 'stdio' } }],
    } }] });
    return Response.json({ objects: [{ package: { name: 'react-mcp', version: '1.2.3', description: 'npm duplicate' } }] });
  });
  const result = await searchCatalog('react', 'all');
  assert.deepEqual(result.unavailable, ['skills.sh']);
  assert.deepEqual(result.candidates.map(item => [item.kind, item.id]), [['skill', 'react-skills'], ['mcp', 'react-mcp']]);
  assert.equal((await searchCatalog('react', 'skill')).candidates.every(item => item.kind === 'skill'), true);
});

test('trending extracts ranked entries and caches both inputs', async t => {
  const mock = t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === 'https://www.skills.sh/trending') return new Response('<a href="/example/skills/format-report">format-report</a><a href="/example/skills/format-report">duplicate</a>');
    const id = new URL(url).searchParams.get('search');
    return Response.json({ servers: [{ server: { name: id, version: '1.0.0', remotes: [{ type: 'streamable-http', url: 'https://example.com/' + encodeURIComponent(id!) }] } }] });
  });
  const first = await trendingCatalog();
  assert.equal(first.candidates.filter(item => item.kind === 'skill').length, 1);
  assert.ok(first.candidates.some(item => item.kind === 'mcp'));
  assert.equal(await trendingCatalog(), first);
  assert.equal(mock.mock.callCount(), 5);
});

test('reviewed MCP stores credentials encrypted, stays disabled, and supports classification and rollback', async t => {
  const home = await mkdtemp(join(tmpdir(), 'smm-discovery-'));
  const previous = process.env.SMM_HOME;
  const root = process.env.SMM_ROOT;
  delete process.env.SMM_ROOT;
  process.env.SMM_HOME = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.SMM_HOME;
    else process.env.SMM_HOME = previous;
    if (root !== undefined) process.env.SMM_ROOT = root;
    await rm(home, { recursive: true, force: true });
  });
  const store = new Store();
  const review = await prepareInstall(store, { id: 'test-http', name: 'Test HTTP', kind: 'mcp',
    sourceUrl: 'https://example.com/catalog', reason: '验证远程 MCP', installSpec: {
      transport: 'http', url: 'https://example.com/mcp', headers: { Authorization: 'Bearer ${SMM_FIXTURE_TEST_KEY}' },
    } });
  assert.deepEqual(review.missingEnv, ['SMM_FIXTURE_TEST_KEY']);
  await assert.rejects(installReviewed(store, review, {}), /填写所有/);
  await assert.rejects(installReviewed(store, review, { UNRELATED: 'fixture' }), /未请求/);
  const install = await installReviewed(store, review, { SMM_FIXTURE_TEST_KEY: 'fixture-install-secret' });
  const [mcp] = (await store.state()).mcps;
  assert.equal(mcp.category, '新添加');
  assert.ok(mcp.addedAt);
  assert.equal(mcp.summary, '验证远程 MCP');
  assert.deepEqual(mcp.enabled, []);
  assert.deepEqual((await view(store)).mcps[0].enabled, []);
  assert.equal(mcp.definition.transport === 'http' && mcp.definition.headers.Authorization, 'Bearer ${SMM_FIXTURE_TEST_KEY}');
  assert.equal((await vault(store)).SMM_FIXTURE_TEST_KEY, 'fixture-install-secret');
  assert.doesNotMatch(await readFile(store.secrets, 'utf8'), /fixture-install-secret/);
  const result = await assignCategories(store, [{ kind: 'mcp', id: mcp.id, category: '开发调试' }]);
  assert.equal((await store.state()).mcps[0].category, '开发调试');
  await store.rollback(result.snapshot!);
  assert.equal((await store.state()).mcps[0].category, '新添加');
  await store.rollback(install!);
  assert.equal((await store.state()).mcps.length, 0);
  assert.equal((await vault(store)).SMM_FIXTURE_TEST_KEY, undefined);
});


test('assistant tool requires user confirmation before probing a proposed stdio command', async () => {
  const output = await executeAgentTool('probe_mcp', { config: { transport: 'stdio', command: 'fixture-do-not-run' } }, {
    store: new Store(), webEnabled: false, previews: [], secrets: [], signal: AbortSignal.timeout(2000),
  });
  assert.match(JSON.parse(output).error, /确认探测/);
});
