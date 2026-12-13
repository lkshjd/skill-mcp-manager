import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile, lstat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { importMcp, checkMcp, view } from '../src/actions.js';
import { adoptClient, gatewayMode, profile, removeAsset, scan, skillContent, sync, toggle, updateSecret, vault } from '../src/core.js';
import { executeAgentTool } from '../src/tools.js';
import { assistantOutputSchema, decide, prepareAssistant, prepareRepairs, proposals, runAssistant } from '../src/assistant.js';
import {
  clearAiKey,
  fetchProviderModels,
  publicAiView,
  resolveAnthropicEndpoints,
  resolveAzureEndpoints,
  resolveGeminiEndpoints,
  resolveModelProfile,
  resolveOpenAiEndpoints,
  resolveOpenAiResponsesEndpoints,
  saveAiConfig,
  testAiConnection,
} from '../src/ai.js';
import { parseConfig, patchConfig } from '../src/adapters.js';
import { Store } from '../src/storage.js';
import { repairMessage, requestError } from '../web/api.js';

async function put(path: string, contents: string) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, contents);
}

async function createProbe(home: string) {
  const example = join(home, 'probe.mjs');
  const sdk = new URL('../node_modules/@modelcontextprotocol/sdk/dist/esm/', import.meta.url);
  await put(example, [
    'import { McpServer } from ' + JSON.stringify(new URL('server/mcp.js', sdk).href),
    'import { StdioServerTransport } from ' + JSON.stringify(new URL('server/stdio.js', sdk).href),
    'const server = new McpServer({name:"fixture", version:"1"});',
    'server.registerTool("ping", {description:"ping"}, async () => ({content:[{type:"text",text:"pong"}]}));',
    'await server.connect(new StdioServerTransport());',
  ].join('\n'));
  return example;
}

test('JSONC and TOML patches preserve comments and unrelated config', () => {
  const json = '// leading\n{\n  // preserve setting\n  "option": true,\n}\n';
  const merged = patchConfig('jsonc', json, [{ path: ['mcpServers', 'example'], value: { command: 'node' } }]);
  assert.match(merged, /\/\/ leading[\s\S]*\/\/ preserve setting/);
  const toml = '# heading\nmodel = "model" # inline\n\n[unrelated]\nvalue = 123 # preserve\n';
  const withMcp = patchConfig('toml', toml, [{ path: ['mcp_servers', 'example'], value: { command: 'node', args: ['server.js'] } }]);
  assert.match(withMcp, /# heading[\s\S]*# inline[\s\S]*# preserve/);
  assert.doesNotMatch(patchConfig('toml', withMcp, [{ path: ['mcp_servers', 'example'], value: undefined }]), /server\.js/);
  const arrays = '[[skills.config]] # first header\r\npath = "a" # first path\r\nenabled = false\r\n[[skills.config]] # second header\r\npath = "b" # second path\r\nenabled = false\r\n';
  const kept = patchConfig('toml', arrays, [{ path: ['skills', 'config'], value: [{ path: 'b', enabled: false }] }]);
  assert.match(kept, /# first header\r\n # first path/);
  assert.match(kept, /\[\[skills\.config\]\] # second header\r\npath = "b" # second path/);
  assert.match(patchConfig('jsonc', '// only comment', [{ path: ['opt'], value: true }]), /\/\/ only comment/);
});

test('isolated Windows-compatible sync, rollback, conflicts, vault, profiles and real stdio MCP', async t => {
  const home = await mkdtemp(join(tmpdir(), 'smm-test-'));
  t.after(async () => { await rm(home, { recursive: true, force: true }); });
  process.env.SMM_HOME = home;
  delete process.env.SMM_ROOT;
  t.after(() => { delete process.env.SMM_HOME; });
  const store = new Store();
  const skill = join(home, '.claude', 'skills', 'demo', 'SKILL.md');
  const cursor = join(home, '.cursor', 'mcp.json');
  const codex = join(home, '.codex', 'config.toml');
  await put(skill, '---\nname: demo\ndescription: fixture\n---\n# Demo\n');
  await put(cursor, '{\n  // preserve\n  "mcpServers": { "fixture": { "command": "node", "env": {"TOKEN":"fixture-only-secret"} } },\n}');
  await put(codex, '# keep this\nmodel = "demo"\n');
  const initial = await scan(store);
  assert.deepEqual(initial.warnings, []);
  assert.equal(initial.skills, 1);
  assert.equal(initial.mcps, 1);
  assert.doesNotMatch(await readFile(store.register('mcps'), 'utf8'), /fixture-only-secret/);
  assert.doesNotMatch(await readFile(store.secrets, 'utf8'), /fixture-only-secret/);
  assert.ok(Object.values(await vault(store)).includes('fixture-only-secret'));

  const directory = join(home, '.cursor', 'skills', 'demo');
  const addition = await toggle(store, 'skill', 'demo', 'cursor', true);
  assert.equal((await lstat(directory)).isSymbolicLink(), true);
  assert.match(await readFile(join(directory, 'SKILL.md'), 'utf8'), /# Demo/);
  assert.ok(addition.snapshot);
  await store.rollback(addition.snapshot!);
  await assert.rejects(lstat(directory), { code: 'ENOENT' });

  const agDir = join(home, '.gemini', 'config', 'skills', 'demo');
  await toggle(store, 'skill', 'demo', 'antigravity', true);
  assert.equal((await lstat(agDir)).isSymbolicLink(), true);
  await toggle(store, 'skill', 'demo', 'antigravity', false);
  await assert.rejects(lstat(agDir), { code: 'ENOENT' });
  assert.match(await readFile(join(store.skills, 'demo', 'SKILL.md'), 'utf8'), /# Demo/);

  const codexDir = join(home, '.codex', 'skills', 'demo');
  await toggle(store, 'skill', 'demo', 'codex', true);
  assert.equal((await lstat(codexDir)).isSymbolicLink(), true);
  await toggle(store, 'skill', 'demo', 'codex', false);
  await assert.rejects(lstat(codexDir), { code: 'ENOENT' });

  await toggle(store, 'mcp', 'fixture', 'codex', true);
  assert.match(await readFile(codex, 'utf8'), /# keep this/);
  assert.match(await readFile(codex, 'utf8'), /fixture-only-secret/);
  await profile(store, 'work', true);
  await toggle(store, 'mcp', 'fixture', 'codex', false);
  assert.doesNotMatch(await readFile(codex, 'utf8'), /fixture-only-secret/);
  await profile(store, 'work');
  assert.match(await readFile(codex, 'utf8'), /fixture-only-secret/);
  assert.equal((await lstat(dirname(skill))).isSymbolicLink(), true);
  assert.equal((await sync(store, true)).changes.length, 0);
  const before = await readFile(cursor, 'utf8');
  await put(cursor, before.replace('"node"', '"other-command"'));
  await assert.rejects(toggle(store, 'mcp', 'fixture', 'cursor', false), /冲突/);
  assert.match(await readFile(cursor, 'utf8'), /other-command/);
  await put(cursor, before);

  const example = await createProbe(home);
  await importMcp(store, 'handshake', { transport: 'stdio', command: process.execPath, args: [example] });
  const probed = await checkMcp(store, 'handshake');
  assert.equal(probed.status, 'healthy', probed.message);
  assert.deepEqual(probed.tools, ['ping']);

  await gatewayMode(store, 3050);
  assert.match(await readFile(cursor, 'utf8'), /127\.0\.0\.1:3050\/mcp\?tags=smm-cursor/);
  assert.match(await readFile(codex, 'utf8'), /tags=smm-codex/);
  assert.doesNotMatch(await readFile(codex, 'utf8'), /fixture-only-secret/);
  assert.equal((await scan(store)).mcps, 2);
  const withGateway = await readFile(cursor, 'utf8');
  await put(cursor, patchConfig('jsonc', withGateway, [{ path: ['mcpServers', 'manual'], value: { command: 'manual-command' } }]));
  const gatewayConfig = async () => JSON.parse(await readFile(store.gatewayConfig, 'utf8')).mcpServers;
  assert.deepEqual((await gatewayConfig()).fixture.tags, ['smm-codex', 'smm-cursor']);
  await toggle(store, 'mcp', 'fixture', 'cursor', false);
  assert.doesNotMatch(await readFile(cursor, 'utf8'), /smm-gateway/);
  assert.deepEqual((await gatewayConfig()).fixture.tags, ['smm-codex']);
  await profile(store, 'work');
  assert.deepEqual((await gatewayConfig()).fixture.tags, ['smm-codex', 'smm-cursor']);
  await gatewayMode(store);
  assert.match(await readFile(cursor, 'utf8'), /fixture-only-secret/);
  assert.match(await readFile(cursor, 'utf8'), /manual-command/);
  assert.match(await readFile(cursor, 'utf8'), /\/\/ preserve/);
  assert.doesNotMatch(await readFile(codex, 'utf8'), /smm-gateway/);
  assert.deepEqual(await gatewayConfig(), {});
});

async function isolated(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), 'smm-v02-'));
  const previous = process.env.SMM_HOME;
  const root = process.env.SMM_ROOT;
  process.env.SMM_HOME = home;
  delete process.env.SMM_ROOT;
  t.after(async () => {
    if (previous === undefined) delete process.env.SMM_HOME; else process.env.SMM_HOME = previous;
    if (root !== undefined) process.env.SMM_ROOT = root;
    await rm(home, { recursive: true, force: true });
  });
  return new Store();
}

test('approved deduplication disables Skill and MCP, preserves the canonical Skill, and rolls back', async t => {
  const store = await isolated(t);
  const localSkill = join(store.home, '.claude', 'skills', 'duplicate', 'SKILL.md');
  const canonical = join(store.skills, 'duplicate', 'SKILL.md');
  const cursor = join(store.home, '.cursor', 'mcp.json');
  const codex = join(store.home, '.codex', 'config.toml');
  const antigravity = join(store.home, '.gemini', 'config', 'mcp_config.json');
  await put(localSkill, '---\nname: duplicate\n---\n# Skill\n');
  await put(cursor, '{"mcpServers":{"duplicate":{"command":"node"}}}');
  await put(antigravity, '{"mcpServers":{"remote":{"serverUrl":"https://example.test/mcp"}}}');
  await scan(store);
  await sync(store);
  assert.equal((await store.state()).mcps.find(item => item.id === 'remote')?.definition.transport, 'http');
  await put(join(store.workspace, 'proposals.jsonl'), JSON.stringify({
    id: 'duplicate-proposal', action: 'deduplicate_merge', riskLevel: 'high', headline: '关闭重复项',
    recommendedAction: '关闭', targets: ['skill:duplicate', 'mcp:duplicate'],
    patch: { disable: ['skill:duplicate', 'mcp:duplicate'] },
  }) + '\n');
  const result = await decide(store, ['duplicate-proposal'], 'apply');
  assert.equal(result.applied, 1);
  assert.match(await readFile(canonical, 'utf8'), /# Skill/);
  await assert.rejects(lstat(localSkill), { code: 'ENOENT' });
  await assert.rejects(lstat(join(store.home, '.gemini', 'config', 'skills', 'duplicate')), { code: 'ENOENT' });
  await assert.rejects(lstat(join(store.home, '.codex', 'skills', 'duplicate')), { code: 'ENOENT' });
  assert.doesNotMatch(await readFile(cursor, 'utf8'), /duplicate/);
  await store.rollback(result.snapshot!);
  assert.match(await readFile(localSkill, 'utf8'), /# Skill/);
  assert.match(await readFile(cursor, 'utf8'), /duplicate/);
});

test('diagnostics and Markdown mirrors retain evidence and redact credentials', async t => {
  const store = await isolated(t);
  const secret = 'test-secret-abcdef';
  const server = createServer((_request, response) => {
    response.writeHead(401, { 'Content-Type': 'text/plain' });
    response.end('fixture error token=' + secret + ' and route /upstream');
  }).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}/mcp`;
  await updateSecret(store, 'FIXTURE_AUTH', secret);
  await updateSecret(store, 'PLAIN_FLAG', 'local');
  await importMcp(store, 'broken', { transport: 'http', url, headers: { Authorization: 'Bearer ${FIXTURE_AUTH}' } });
  await importMcp(store, 'local', { transport: 'stdio', command: process.execPath, args: ['fixture.js', '--token', secret], cwd: store.home });
  await put(join(store.skills, 'evidence', 'SKILL.md'), '---\nname: evidence\n---\n' + '开'.repeat(500) + '\n深入证据 ' + secret);
  await scan(store);
  const probe = await checkMcp(store, 'broken');
  assert.equal(probe.status, 'failed');
  assert.match(probe.error ?? '', /fixture error.*route \/upstream/);
  assert.doesNotMatch(probe.error ?? '', new RegExp(secret));
  assert.equal((await store.state()).mcps.find(item => item.id === 'broken')?.health?.error, probe.error);
  await put(join(store.workspace, 'skills', 'stale.md'), 'stale');
  const prepared = await prepareAssistant(store, '深入比较 evidence ' + secret);
  assert.match(prepared.skillFallback[0].markdown, /深入证据/);
  assert.doesNotMatch(prepared.skillFallback[0].markdown, new RegExp(secret));
  const raw = await readFile(join(store.workspace, 'inventory.json'), 'utf8');
  const index = JSON.parse(raw);
  assert.doesNotMatch(raw, new RegExp(secret));
  assert.equal(index.mcps.find((item: { id: string }) => item.id === 'broken').url, url);
  assert.deepEqual(index.mcps.find((item: { id: string }) => item.id === 'broken').headers, ['Authorization']);
  assert.match(index.mcps.find((item: { id: string }) => item.id === 'broken').health.error, /401/);
  const local = index.mcps.find((item: { id: string }) => item.id === 'local');
  assert.equal(local.command, process.execPath);
  assert.equal(local.args[0], 'fixture.js');
  assert.match(local.args[2], /^\$\{SMM_/);
  assert.equal(local.cwd, store.home);
  const mirror = await readFile(join(store.workspace, index.skills[0].markdownPath), 'utf8');
  assert.match(mirror, /深入证据/);
  assert.doesNotMatch(mirror, new RegExp(secret));
  await assert.rejects(lstat(join(store.workspace, 'skills', 'stale.md')), { code: 'ENOENT' });
});

test('GitHub request previews are restricted, capped and refreshed; SDK output objects are strict', async t => {
  const store = await isolated(t);
  const calls: string[] = [];
  const preview = async (url: string) => {
    calls.push(url);
    if (url.endsWith('/second')) throw Error('fixture failure');
    return { url, commit: 'a'.repeat(40), skills: [{ directory: 'examples/skill', name: 'fixture', description: 'fixture' }] };
  };
  const text = '粘贴 (https://github.com/example/first/) https://github.com/example/first, ' +
    'https://github.com.evil.test/x/y https://github.com/test/private?token=skip ' +
    'https://github.com/test/project/issues/123 https://github.com/test/%ZZ ' +
    'https://github.com/example/second https://github.com/example/third/tree/main/examples https://github.com/example/fourth';
  const prepared = await prepareAssistant(store, text, preview);
  assert.deepEqual(calls, ['https://github.com/example/first', 'https://github.com/example/second', 'https://github.com/example/third/tree/main/examples']);
  const path = join(store.workspace, 'previews.json');
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), prepared.previews);
  assert.ok(prepared.previews.some(item => 'error' in item && item.error === 'fixture failure'));
  await prepareAssistant(store, '分类', preview);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), []);
  for (const shape of [assistantOutputSchema, assistantOutputSchema.properties.proposals.items]) {
    assert.equal(shape.additionalProperties, false);
    assert.deepEqual(new Set(shape.required), new Set(Object.keys(shape.properties)));
  }
});

test('AI settings store keys in vault and run OpenAI and Claude protocol assistants with read_skill tool', async t => {
  const store = await isolated(t);
  await put(join(store.skills, 'alpha', 'SKILL.md'), '---\nname: alpha\ndescription: alpha desc\n---\n详细内容：用于前端组件测试\n');
  await scan(store);

  assert.equal(resolveOpenAiEndpoints('https://api.deepseek.com').chat, 'https://api.deepseek.com/v1/chat/completions');
  assert.equal(resolveOpenAiEndpoints('https://openrouter.ai/api/v1/').models, 'https://openrouter.ai/api/v1/models');
  assert.equal(resolveOpenAiResponsesEndpoints('https://api.openai.com').responses, 'https://api.openai.com/v1/responses');
  assert.equal(resolveAnthropicEndpoints('https://api.anthropic.com').messages, 'https://api.anthropic.com/v1/messages');
  assert.equal(resolveGeminiEndpoints('https://generativelanguage.googleapis.com', 'models/gemini-2.5-pro').generate, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent');
  assert.equal(resolveAzureEndpoints('https://demo.openai.azure.com', 'gpt-41-dep').chat, 'https://demo.openai.azure.com/openai/deployments/gpt-41-dep/chat/completions?api-version=2024-10-21');
  assert.equal(resolveModelProfile('gpt-5.5', 'openai-responses').contextWindow, 1_050_000);
  assert.equal(resolveModelProfile('gpt-5.3-codex', 'codex').contextWindow, 400_000);
  assert.equal(resolveModelProfile('deepseek-ai/DeepSeek-R1', 'openai').contextWindow, 128_000);
  assert.equal(resolveModelProfile('deepseek-v4', 'openai').contextWindow, 1_000_000);
  assert.equal(resolveModelProfile('models/gemini-2.5-flash', 'gemini').contextWindow, 1_048_576);
  assert.equal(resolveModelProfile('anthropic/claude-opus-4-5', 'anthropic').contextWindow, 200_000);
  assert.equal(resolveModelProfile('anthropic/claude-opus-4-5', 'anthropic').maxOutputTokens, 64_000);
  assert.equal(resolveModelProfile('claude-3-5-sonnet', 'anthropic').maxOutputTokens, 8_192);
  assert.equal(resolveModelProfile('local-custom-7b', 'openai').contextWindow, 128_000);

  let openAiStep = 0;
  let responsesStep = 0;
  const mockServer = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};

    if (req.url === '/v1/models' || req.url === '/v1beta/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'gpt-4.1-mini' }, { id: 'deepseek-chat' }] }));
      return;
    }
    if (req.url === '/v1/responses') {
      assert.equal(req.headers.authorization, 'Bearer sk-responses-secret');
      responsesStep++;
      if (responsesStep === 1) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          output: [{ type: 'function_call', call_id: 'fc_1', name: 'read_skill', arguments: '{"id":"alpha"}' }],
        }));
      } else {
        const fnOut = body.input.find((i: { type?: string }) => i.type === 'function_call_output');
        assert.match(fnOut.output, /前端组件测试/);
        // Test SSE stream response compatibility too!
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const payload = JSON.stringify({
          proposals: [{
            action: 'classify_tag',
            headline: 'Responses 归类 alpha',
            recommendedAction: '应用标签',
            targets: ['skill:alpha'],
            patchJson: JSON.stringify({ items: [{ target: 'skill:alpha', category: 'Responses 分类' }] }),
            evidence: 'Responses SSE',
          }],
        });
        res.end(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: payload })}\n\ndata: [DONE]\n\n`);
      }
      return;
    }
    if (req.url?.startsWith('/v1beta/models/gemini-2.5-pro:generateContent')) {
      assert.equal(req.headers['x-goog-api-key'], 'AIza-gemini-secret');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        candidates: [{
          content: {
            parts: [{
              text: JSON.stringify({
                proposals: [{
                  action: 'classify_tag',
                  headline: 'Gemini 归类 alpha',
                  recommendedAction: '应用 Gemini 分类',
                  targets: ['skill:alpha'],
                  patchJson: JSON.stringify({ items: [{ target: 'skill:alpha', category: 'Gemini 分类' }] }),
                  evidence: 'Gemini Native',
                }],
              }),
            }],
          },
        }],
      }));
      return;
    }
    if (req.url === '/v1/chat/completions') {
      assert.equal(req.headers.authorization, 'Bearer sk-openai-test-secret');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (body.max_tokens === 16) {
        res.end(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }));
        return;
      }
      openAiStep++;
      if (openAiStep === 1) {
        res.end(JSON.stringify({
          choices: [{
            message: {
              content: null,
              tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read_skill', arguments: '{"id":"alpha"}' } }],
            },
          }],
        }));
      } else {
        const toolMsg = body.messages.find((m: { role: string }) => m.role === 'tool');
        assert.match(toolMsg.content, /前端组件测试/);
        res.end(JSON.stringify({
          choices: [{
            message: {
              content: JSON.stringify({
                proposals: [{
                  action: 'classify_tag',
                  headline: '归类 alpha',
                  recommendedAction: '标记为前端测试',
                  targets: ['skill:alpha'],
                  patchJson: JSON.stringify({ items: [{ target: 'skill:alpha', category: '前端开发', tags: ['test'], summary: '前端组件测试工具' }] }),
                  evidence: '读取了 skills/alpha.md',
                }],
              }),
            },
          }],
        }));
      }
      return;
    }
    if (req.url === '/v1/messages') {
      assert.equal(req.headers['x-api-key'], 'sk-ant-test-secret');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (body.max_tokens === 16) {
        res.end(JSON.stringify({ content: [{ type: 'text', text: 'OK' }] }));
        return;
      }
      res.end(JSON.stringify({
        content: [{
          type: 'text',
          text: '```json\n' + JSON.stringify({
            proposals: [{
              action: 'classify_tag',
              headline: 'Claude 归类 alpha',
              recommendedAction: '更新摘要',
              targets: ['skill:alpha'],
              patchJson: JSON.stringify({ items: [{ target: 'skill:alpha', category: '测试工程', summary: 'Claude 生成摘要' }] }),
              evidence: '索引摘要',
            }],
          }) + '\n```',
        }],
      }));
      return;
    }
    res.writeHead(404).end();
  }).listen(0, '127.0.0.1');
  t.after(() => mockServer.close());
  await once(mockServer, 'listening');
  const addr = mockServer.address();
  assert.ok(addr && typeof addr !== 'string');
  const baseUrl = `http://127.0.0.1:${addr.port}/v1`;

  const savedOpenAi = await saveAiConfig(store, {
    active: 'openai',
    providers: {
      codex: { baseUrl: '', model: '' },
      openai: { baseUrl, model: 'gpt-4.1-mini' },
      'openai-responses': { baseUrl, model: 'gpt-5.4' },
      anthropic: { baseUrl, model: 'claude-sonnet-4-5' },
      gemini: { baseUrl: `http://127.0.0.1:${addr.port}`, model: 'gemini-2.5-pro' },
      'azure-openai': { baseUrl: '', model: 'gpt-4.1' },
    },
    apiKey: 'sk-openai-test-secret',
  });
  assert.equal(savedOpenAi.hasKey.openai, true);
  assert.doesNotMatch(await readFile(store.aiSettings, 'utf8'), /sk-openai-test-secret/);
  assert.doesNotMatch(JSON.stringify(await publicAiView(store)), /sk-openai-test-secret/);

  const models = await fetchProviderModels(store, { protocol: 'openai', baseUrl, model: '' });
  assert.deepEqual(models.models, ['gpt-4.1-mini', 'deepseek-chat']);
  assert.equal((await testAiConnection(store, { protocol: 'openai', baseUrl, model: 'gpt-4.1-mini' })).ok, true);

  const firstRun = await runAssistant(store, '帮我分类');
  assert.equal(firstRun.proposals.length, 1);
  assert.equal(firstRun.proposals[0].headline, '归类 alpha');

  await saveAiConfig(store, {
    active: 'openai-responses',
    providers: savedOpenAi.providers,
    apiKey: 'sk-responses-secret',
  });
  const responsesRun = await runAssistant(store, '用 Responses 分类');
  assert.equal(responsesRun.proposals[0].headline, 'Responses 归类 alpha');

  await saveAiConfig(store, {
    active: 'gemini',
    providers: savedOpenAi.providers,
    apiKey: 'AIza-gemini-secret',
  });
  const geminiRun = await runAssistant(store, '用 Gemini 分类');
  assert.equal(geminiRun.proposals[0].headline, 'Gemini 归类 alpha');

  await saveAiConfig(store, {
    active: 'anthropic',
    providers: savedOpenAi.providers,
    apiKey: 'sk-ant-test-secret',
  });
  assert.equal((await testAiConnection(store, { protocol: 'anthropic', baseUrl, model: 'claude-sonnet-4-5' })).ok, true);
  const secondRun = await runAssistant(store, '用 Claude 分类');
  assert.equal(secondRun.proposals[0].headline, 'Claude 归类 alpha');
  assert.equal((await proposals(store)).length, 4);
});

test('removeAsset uninstalls Skill and MCP across clients and supports full rollback', async t => {
  const store = await isolated(t);
  const claudeSkill = join(store.home, '.claude', 'skills', 'removable', 'SKILL.md');
  const cursorSkill = join(store.home, '.cursor', 'skills', 'removable');
  const canonicalSkill = join(store.skills, 'removable', 'SKILL.md');
  const cursorMcp = join(store.home, '.cursor', 'mcp.json');
  const codexToml = join(store.home, '.codex', 'config.toml');
  await put(claudeSkill, '---\nname: removable\n---\n# Removable\n');
  await put(cursorMcp, '{"mcpServers":{"temp-mcp":{"command":"node"}}}');
  await put(codexToml, 'model = "gpt-5"\n');
  await scan(store);
  await toggle(store, 'skill', 'removable', 'cursor', true);
  await toggle(store, 'skill', 'removable', 'codex', false);
  await toggle(store, 'mcp', 'temp-mcp', 'codex', true);
  await profile(store, 'snap', true);

  const removedSkill = await removeAsset(store, 'skill', 'removable');
  assert.ok(removedSkill.snapshot);
  assert.equal((await store.state()).skills.length, 0);
  await assert.rejects(lstat(canonicalSkill), { code: 'ENOENT' });
  await assert.rejects(lstat(cursorSkill), { code: 'ENOENT' });
  await assert.rejects(lstat(join(store.home, '.codex', 'skills', 'removable')), { code: 'ENOENT' });
  assert.equal((await store.state()).profiles[0].matrix['skill:removable'], undefined);

  await store.rollback(removedSkill.snapshot!);
  assert.equal((await store.state()).skills.length, 1);
  assert.match(await readFile(canonicalSkill, 'utf8'), /# Removable/);
  assert.equal((await lstat(cursorSkill)).isSymbolicLink(), true);

  const removedMcp = await removeAsset(store, 'mcp', 'temp-mcp');
  assert.ok(removedMcp.snapshot);
  assert.equal((await store.state()).mcps.length, 0);
  assert.doesNotMatch(await readFile(cursorMcp, 'utf8'), /temp-mcp/);
  assert.doesNotMatch(await readFile(codexToml, 'utf8'), /temp-mcp/);

  await store.rollback(removedMcp.snapshot!);
  assert.equal((await store.state()).mcps.length, 1);
  assert.match(await readFile(codexToml, 'utf8'), /temp-mcp/);
});

test('agent tools check_path and executable proposals (batch fix_config + remove_asset) work with rollback', async t => {
  const store = await isolated(t);
  const cursorMcp = join(store.home, '.cursor', 'mcp.json');
  await put(cursorMcp, '{"mcpServers":{"m1":{"command":"node","args":["--parent-pid","999"]},"m2":{"command":"node","args":["old.js"]}}}');
  await put(join(store.home, 'v2.js'), '// new');
  await scan(store);

  const checkRes = JSON.parse(await executeAgentTool('check_path', { target: join(store.home, 'missing.js') }, {
    store, webEnabled: false, secrets: [], previews: [], signal: AbortSignal.timeout(5000),
  }));
  assert.equal(checkRes.exists, false);
  assert.ok(checkRes.parentEntries.includes('v2.js'));

  await put(join(store.workspace, 'proposals.jsonl'), [
    JSON.stringify({
      id: 'batch-fix', action: 'fix_config', riskLevel: 'high', headline: '批量修复 m1 和 m2',
      recommendedAction: '去掉 --parent-pid 并更新脚本路径', targets: ['mcp:m1', 'mcp:m2'],
      patch: { items: [
        { name: 'm1', config: { transport: 'stdio', command: 'node', args: ['v2.js'], env: {} } },
        { name: 'm2', config: { transport: 'stdio', command: 'node', args: ['v2.js'], env: {} } },
      ] },
    }),
    JSON.stringify({
      id: 'remove-m2', action: 'remove_asset', riskLevel: 'high', headline: '卸载无用的 m2',
      recommendedAction: '移除 m2', targets: ['mcp:m2'],
      patch: { targets: ['mcp:m2'] },
    }),
  ].join('\n') + '\n');

  const fixed = await decide(store, ['batch-fix'], 'apply');
  assert.equal(fixed.applied, 1);
  assert.match(await readFile(cursorMcp, 'utf8'), /v2\.js/);
  assert.doesNotMatch(await readFile(cursorMcp, 'utf8'), /--parent-pid/);

  const removed = await decide(store, ['remove-m2'], 'apply');
  assert.equal(removed.applied, 1);
  assert.equal((await store.state()).mcps.length, 1);
  assert.doesNotMatch(await readFile(cursorMcp, 'utf8'), /"m2"/);

  await store.rollback(removed.snapshot!);
  assert.equal((await store.state()).mcps.length, 2);
});

async function writeServers(store: Store, servers: Record<string, unknown>) {
  await put(join(store.home, '.cursor', 'mcp.json'), JSON.stringify({ mcpServers: servers }));
}

test('scan reconciles external enablement, single-owner edits and deletions without deleting the library', async t => {
  const store = await isolated(t);
  const dir = join(store.home, '.cursor', 'skills', 'demo');
  await put(join(dir, 'SKILL.md'), '# original');
  await writeServers(store, { demo: { command: 'old' } });
  await scan(store);
  await writeServers(store, { demo: { command: 'new', enabled: false, custom: 123 } });
  await put(join(dir, 'SKILL.md'), '# different');
  const result = await scan(store);
  assert.match(result.warnings.join(' '), /Skill.*冲突/);
  const server = (await store.state()).mcps[0];
  assert.deepEqual(server.enabled, []);
  assert.equal(server.definition.transport === 'stdio' && server.definition.command, 'new');
  await assert.rejects(toggle(store, 'skill', 'demo', 'cursor', false), /冲突/);
  await rm(dir, { recursive: true });
  await scan(store);
  assert.deepEqual((await store.state()).skills[0].enabled, []);
  assert.equal(await readFile(join(store.skills, 'demo', 'SKILL.md'), 'utf8'), '# original');
  await sync(store);
  const cursor = join(store.home, '.cursor', 'mcp.json');
  assert.equal(JSON.parse(await readFile(cursor, 'utf8')).mcpServers.demo.custom, 123);
  await toggle(store, 'mcp', 'demo', 'cursor', true);
  const enabled = JSON.parse(await readFile(cursor, 'utf8')).mcpServers.demo;
  assert.notEqual(enabled.enabled, false);
  assert.equal(enabled.custom, 123);
  await writeServers(store, {});
  await scan(store);
  assert.deepEqual((await store.state()).mcps[0].enabled, []);
  assert.deepEqual((await sync(store, true)).changes, []);
});

test('scan never acknowledges divergent client definitions or imports their credentials', async t => {
  const store = await isolated(t);
  await writeServers(store, { shared: { command: 'old' } });
  await scan(store);
  await toggle(store, 'mcp', 'shared', 'codex', true);
  await writeServers(store, { shared: { command: 'new', env: { TOKEN: 'external' } } });
  assert.match((await scan(store)).warnings.join(' '), /冲突/);
  assert.deepEqual(Object.keys(await vault(store)), []);
  await assert.rejects(sync(store), /冲突/);
  await writeServers(store, { shared: { command: 'old', enabled: false } });
  await scan(store);
  assert.deepEqual((await store.state()).mcps[0].enabled, ['codex']);
});

test('list and check are read only; migration does not opt in clients or overwrite a different Skill', async t => {
  const store = await isolated(t);
  const legacy = join(store.sharedSkills, 'demo', 'SKILL.md');
  const ag = join(store.home, '.gemini', 'config', 'skills', 'demo', 'SKILL.md');
  await put(legacy, '# old');
  await put(store.register('skills'), JSON.stringify([{ id: 'demo', name: 'demo', enabled: [] }]));
  await view(store);
  const preview = await sync(store, true);
  assert.equal((await store.history()).length, 0);
  assert.equal(await readFile(legacy, 'utf8'), '# old');
  assert.ok(preview.changes.some(change => change.path === join(store.skills, 'demo')));
  const migrated = await sync(store);
  assert.deepEqual((await store.state()).skills[0].enabled, []);
  await assert.rejects(lstat(ag), { code: 'ENOENT' });
  await store.rollback(migrated.snapshot!);
  await put(ag, '# unrelated');
  await scan(store);
  assert.equal(await readFile(ag, 'utf8'), '# unrelated');
  assert.deepEqual((await store.state()).skills[0].enabled, []);
});

test('a single AI removal proposal removes multiple servers in one transaction and can be undone', async t => {
  const store = await isolated(t);
  await writeServers(store, { one: { command: 'first' }, two: { command: 'second' }, keep: { command: 'third' } });
  await scan(store);
  await profile(store, 'work', true);
  const targets = ['mcp:one', 'mcp:two'];
  await put(join(store.workspace, 'proposals.jsonl'), JSON.stringify({ id: 'remove', action: 'remove_asset', riskLevel: 'high',
    headline: 'remove', recommendedAction: 'remove', targets, patch: { targets } }) + '\n');
  const result = await decide(store, ['remove'], 'apply');
  const servers = async () => Object.keys(JSON.parse(await readFile(join(store.home, '.cursor', 'mcp.json'), 'utf8')).mcpServers);
  assert.deepEqual(await servers(), ['keep']);
  assert.deepEqual(Object.keys((await store.state()).profiles[0].matrix), ['mcp:keep']);
  await store.rollback(result.snapshot!);
  assert.deepEqual(await servers(), ['one', 'two', 'keep']);
  assert.equal((await proposals(store)).length, 1);
});

test('gateway conflicts stop MCP writes but do not block unrelated Skill operations', async t => {
  const store = await isolated(t);
  await put(join(store.skills, 'demo', 'SKILL.md'), '# Demo');
  await writeServers(store, { demo: { command: 'node' } });
  await scan(store);
  await gatewayMode(store, 3050);
  const manual = '{"mcpServers":{"manual":{"command":"example"}}}';
  await put(store.gatewayConfig, manual);
  await assert.rejects(toggle(store, 'mcp', 'demo', 'cursor', false), /网关后端配置冲突/);
  await toggle(store, 'skill', 'demo', 'cursor', true);
  assert.equal(await readFile(store.gatewayConfig, 'utf8'), manual);
  assert.deepEqual((await store.state()).mcps[0].enabled, ['cursor']);
});

test('scan failures do not clear ownership and Git worktrees cannot be silently replaced', async t => {
  const store = await isolated(t);
  const dir = join(store.home, '.cursor', 'skills', 'demo');
  await put(join(dir, 'SKILL.md'), '# Demo');
  await writeServers(store, { demo: { command: 'node' } });
  await scan(store);
  const state = await store.state();
  await put(join(dir, '.git', 'HEAD'), 'ref: refs/heads/work');
  await put(join(store.home, '.cursor', 'mcp.json'), '{bad');
  const result = await scan(store);
  assert.match(result.warnings.join(' '), /\.git/);
  assert.match(result.warnings.join(' '), /JSONC/);
  assert.deepEqual(await store.state(), state);
  await assert.rejects(toggle(store, 'skill', 'demo', 'cursor', false), /\.git/);
  assert.equal(await readFile(join(dir, '.git', 'HEAD'), 'utf8'), 'ref: refs/heads/work');
});

test('credential updates invalidate stale health, preserve client options and roll back together', async t => {
  const store = await isolated(t);
  await writeServers(store, { demo: { command: 'node', env: { KEY: '${SMM_TEST_CREDENTIAL}' }, timeout: 200 } });
  await scan(store);
  const failed = await checkMcp(store, 'demo');
  assert.equal(failed.status, 'failed');
  const saved = await updateSecret(store, 'SMM_TEST_CREDENTIAL', 'new-test-value');
  assert.equal((await store.state()).mcps[0].health, undefined);
  await writeServers(store, { demo: { command: 'node', env: { KEY: 'new-test-value' }, timeout: 200 } });
  await scan(store);
  const definition = (await store.state()).mcps[0].definition;
  assert.equal(definition.transport === 'stdio' && definition.env.KEY, '${SMM_TEST_CREDENTIAL}');
  await updateSecret(store, 'SMM_TEST_CREDENTIAL', 'rotated-test-value');
  await sync(store);
  const config = JSON.parse(await readFile(join(store.home, '.cursor', 'mcp.json'), 'utf8'));
  assert.equal(config.mcpServers.demo.timeout, 200);
  assert.equal(config.mcpServers.demo.env.KEY, 'rotated-test-value');
  await store.rollback(saved!);
  assert.equal((await store.state()).mcps[0].health?.status, 'failed');
  assert.equal((await vault(store)).SMM_TEST_CREDENTIAL, undefined);
});

test('AI respects offline preview and explicit approval boundaries; clearing a key does not switch providers', async t => {
  const store = await isolated(t);
  const settings = await publicAiView(store);
  assert.equal((await testAiConnection(store, { protocol: 'codex', baseUrl: '', model: '' })).configOnly, true);
  await saveAiConfig(store, { ...settings, active: 'openai', webEnabled: false, apiKey: 'fixture-key' });
  const offline = await prepareAssistant(store, 'https://github.com/example/test', async () => { throw Error('unexpected preview'); });
  assert.deepEqual(offline.previews, []);
  const url = 'https://other.invalid/v1';
  await assert.rejects(fetchProviderModels(store, { protocol: 'openai', baseUrl: url, model: '' }), /重新输入/);
  await assert.rejects(saveAiConfig(store, { ...settings, providers: { ...settings.providers, openai: { baseUrl: url, model: 'demo' } } }), /重新输入/);
  const output = await executeAgentTool('probe_mcp', { config: { transport: 'http', url, headers: { Authorization: '${SMM_AI_KEY_OPENAI}' } } }, {
    store, webEnabled: true, previews: [], secrets: [], signal: AbortSignal.timeout(2000),
  });
  assert.match(JSON.parse(output).error, /手动探测/);
  await saveAiConfig(store, { ...settings, active: 'anthropic', webEnabled: false, apiKey: 'other-key' });
  const cleared = await clearAiKey(store, 'openai');
  assert.equal(cleared.hasKey.openai, false);
  assert.equal(cleared.hasKey.anthropic, true);
  assert.equal(cleared.active, 'anthropic');
  assert.equal(cleared.webEnabled, false);
});

test('repair scopes the model to selected warnings, verifies before writing and only closes the repaired issue', async t => {
  const store = await isolated(t);
  const cursor = join(store.home, '.cursor', 'mcp.json');
  await put(cursor, '{"mcpServers":{"one":{"command":"old"},"two":{"command":"old"},"unselected":{"command":"untouched"}}}');
  await scan(store);
  const example = await createProbe(store.home);
  const warning = (id: string, name: string) => ({ id, headline: '修复 ' + name, action: 'risk_warning', riskLevel: 'high',
    targets: ['mcp:' + name], recommendedAction: '检查配置', patch: {} });
  const issues = [warning('a', 'one'), warning('b', 'two'), warning('c', 'one'), warning('d', 'unselected')];
  const path = join(store.workspace, 'proposals.jsonl');
  const contents = issues.map(item => JSON.stringify(item)).join('\n') + '\n';
  await put(path, contents);
  const patch = (name: string) => ({ name, config: { transport: 'stdio', command: process.execPath, args: [example] } });
  const answer = (index: number, name: string) => ({ ...issues[index], issueId: issues[index].id, action: 'fix_config', patchJson: patch(name) });
  let replies = [answer(0, 'one'), answer(1, 'unselected'), answer(3, 'unselected'),
    { ...answer(2, 'one'), action: 'risk_warning', recommendedAction: '需要人工核对' }];
  const requests: string[] = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk.toString();
    requests.push(body);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ proposals: replies }) } }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); });
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const settings = await publicAiView(store);
  await saveAiConfig(store, { ...settings, active: 'openai', webEnabled: false, providers: { ...settings.providers,
    openai: { baseUrl: `http://127.0.0.1:${addr.port}/v1`, model: 'test' } } });
  const [good, wrongTarget, unsolved] = await prepareRepairs(store, ['a', 'b', 'c']);
  assert.equal(requests.length, 1);
  assert.doesNotMatch(requests[0], /unselected|同类内部排查/);
  assert.match(requests[0], /只修复指定问题/);
  assert.equal(await readFile(path, 'utf8'), contents);
  assert.doesNotMatch(await readFile(cursor, 'utf8'), /probe.mjs/);
  assert.ok('reason' in wrongTarget && wrongTarget.reason.includes('未选中'));
  assert.ok('reason' in unsolved && unsolved.reason === '需要人工核对');
  assert.ok('review' in good, JSON.stringify(good));
  const result = await decide(store, ['a'], 'apply', good.review);
  assert.equal(result.applied, 1);
  assert.deepEqual((await proposals(store)).map(item => item.id), ['b', 'c', 'd']);
  assert.match(await readFile(cursor, 'utf8'), /probe.mjs/);
  assert.deepEqual((await store.state()).mcps.find(item => item.id === 'one')?.health?.tools, ['ping']);
  await assert.rejects(decide(store, ['a'], 'apply', good.review), /关闭/);
  await store.rollback(result.snapshot!);
  assert.equal((await proposals(store)).length, 4);
  assert.doesNotMatch(await readFile(cursor, 'utf8'), /probe.mjs/);
  replies = [];
  const [empty] = await prepareRepairs(store, ['a']);
  assert.ok('reason' in empty && empty.reason.includes('没有可执行'));
  assert.equal((await proposals(store)).length, 4);
});

test('ready repairs bypass AI, retain stale, no-op and failed configurations, and allow verified disable', async t => {
  const store = await isolated(t);
  const cursor = join(store.home, '.cursor', 'mcp.json');
  await put(cursor, '{"mcpServers":{"one":{"command":"old"}}}');
  await scan(store);
  const fix = (id: string, command: string, args: string[] = []) => ({ id, action: 'fix_config', headline: '配置',
    recommendedAction: '更新', riskLevel: 'high', targets: ['mcp:one'], patch: { name: 'one', config: { transport: 'stdio', command, args } } });
  const rows = [fix('noop', 'old'), fix('bad', process.execPath, ['-e', 'process.exit(1)']),
    { ...fix('dup', 'old'), action: 'deduplicate_merge', patch: { disable: ['mcp:one'] } }];
  await put(join(store.workspace, 'proposals.jsonl'), rows.map(row => JSON.stringify(row)).join('\n'));
  const [noop, bad, dup] = await prepareRepairs(store, ['noop', 'bad', 'dup']);
  assert.ok('reason' in noop && noop.reason.includes('没有变化'));
  assert.ok('review' in bad && 'review' in dup);
  await assert.rejects(decide(store, ['bad'], 'apply', bad.review), /握手失败/);
  assert.equal((await proposals(store)).length, 3);
  assert.match(await readFile(cursor, 'utf8'), /old/);
  await decide(store, ['dup'], 'apply', dup.review);
  assert.doesNotMatch(await readFile(cursor, 'utf8'), /old/);
  await assert.rejects(decide(store, ['bad'], 'apply', bad.review), /资产已变更/);
  assert.deepEqual((await proposals(store)).map(item => item.id), ['noop', 'bad']);
});

test('confirmed disable of an inactive MCP only closes the selected proposal and is reversible', async t => {
  const store = await isolated(t);
  await importMcp(store, 'shrimp', { transport: 'stdio', command: 'never-run' });
  const before = await store.state();
  const issue = { action: 'deduplicate_merge', headline: '停用 shrimp', recommendedAction: '关闭',
    targets: ['mcp:shrimp'], riskLevel: 'high', patch: { disable: ['mcp:shrimp'] } };
  await put(join(store.workspace, 'proposals.jsonl'), ['first', 'second'].map(id => JSON.stringify({ ...issue, id })).join('\n'));
  const [item] = await prepareRepairs(store, ['first']);
  assert.ok('review' in item);
  const result = await decide(store, ['first'], 'apply', item.review);
  assert.equal(result.applied, 0);
  assert.deepEqual(result.alreadyDisabled, ['mcp:shrimp']);
  assert.deepEqual(await store.state(), before);
  assert.deepEqual((await proposals(store)).map(p => p.id), ['second']);
  await store.rollback(result.snapshot!);
  assert.equal((await proposals(store)).length, 2);
});

test('missing repair endpoints explain how to recover without masking API errors', async () => {
  for (const name of ['repair', 'repair/apply']) {
    const missing = await requestError(name, new Response('404 Not Found', { status: 404 }));
    assert.match(missing.message, /404.*重启.*刷新/);
  }
  const conflict = await requestError('repair', Response.json({ error: '正在处理另一个请求' }, { status: 409 }));
  assert.equal(conflict.message, '正在处理另一个请求');
});

test('repair completion feedback distinguishes full, partial and no success', () => {
  assert.match(repairMessage(1, 1), /修复完成/);
  assert.match(repairMessage(1, 3), /已修复 1 条.*2 条未修复/);
  assert.match(repairMessage(0, 1, [], 'mcp:demo：握手失败'), /未修复.*保留.*mcp:demo：握手失败/);
  assert.match(repairMessage(0, 1, ['mcp:shrimp']), /shrimp 已停用.*关闭/);
  assert.match(repairMessage(1, 3, ['mcp:shrimp'], '冲突'), /已修复 1 条.*1 条已停用.*1 条未修复.*冲突/);
});

test('project adapters keep independent switches, ownership and profile targets across roots', async t => {
  const base = await isolated(t);
  const a = new Store(join(base.home, 'project-a'));
  const b = new Store(join(base.home, 'project-b'));
  const client = (store: Store) => join(store.project!, '.cursor', 'mcp.json');
  await put(client(a), '{"mcpServers":{"demo":{"command":"node"}}}');
  await put(join(a.project!, '.claude', 'skills', 'local', 'SKILL.md'), '# Local');
  await scan(a);
  await profile(a, 'only-a', true);
  assert.deepEqual((await sync(b, true)).changes, []);
  await scan(b);
  await toggle(b, 'mcp', 'demo', 'cursor-project', true);
  await toggle(b, 'skill', 'local', 'claude-project', true);
  assert.match(await readFile(client(b), 'utf8'), /demo/);
  await profile(b, 'only-a');
  assert.doesNotMatch(await readFile(client(b), 'utf8'), /demo/);
  assert.match(await readFile(client(a), 'utf8'), /demo/);
  assert.match(await readFile(join(a.project!, '.claude', 'skills', 'local', 'SKILL.md'), 'utf8'), /Local/);
  await assert.rejects(removeAsset(b, 'mcp', 'demo'), /原项目/);
  assert.deepEqual((await sync(a, true)).changes.filter(change => change.path === client(a)), []);
});

test('sync refuses changes not present at preview time', async t => {
  const store = await isolated(t);
  await put(join(store.home, '.claude', 'skills', 'demo', 'SKILL.md'), '# demo');
  await scan(store);
  const check = await sync(store, true);
  assert.ok(check.changes.length);
  await toggle(store, 'skill', 'demo', 'claude', false);
  const history = await store.history();
  await assert.rejects(sync(store, false, check.planId), /重新预览/);
  assert.equal((await store.history()).length, history.length);
});


test('scan can recover missing canonical Skill from an unchanged copy without discarding the last copy', async t => {
  const store = await isolated(t);
  const local = join(store.home, '.cursor', 'skills', 'recover', 'SKILL.md');
  const canonical = join(store.skills, 'recover');
  await put(local, '# important');
  await scan(store);
  await rm(canonical, { recursive: true });
  await assert.rejects(toggle(store, 'skill', 'recover', 'cursor', false), /扫描恢复/);
  assert.equal(await readFile(local, 'utf8'), '# important');
  assert.match((await scan(store)).warnings.join(' '), /恢复 Skill/);
  assert.equal(await readFile(join(canonical, 'SKILL.md'), 'utf8'), '# important');
});

test('Skill reader returns current, untruncated local source only for registered skills', async t => {
  const store = await isolated(t);
  const path = join(store.skills, 'manual', 'SKILL.md');
  const markdown = '\uFEFF---\r\nname: Another name\r\n---\r\n# 使用说明\r\n' + 'abc'.repeat(15000) + '\n<example>';
  await put(path, markdown);
  await assert.rejects(skillContent(store, 'manual'), /未找到/);
  await scan(store);
  const state = await store.state();
  assert.equal(await skillContent(store, 'manual'), markdown);
  assert.deepEqual(await store.state(), state);
  assert.equal(await readFile(path, 'utf8'), markdown);
  await assert.rejects(skillContent(store, '../manual'));
  await put(path, '---\ninvalid: [\n---\n更新后的正文');
  assert.match(await skillContent(store, 'manual'), /更新后的正文/);
  await put(path, 'a'.repeat(2 * 1024 * 1024 + 1));
  await assert.rejects(skillContent(store, 'manual'), /2 MB/);
  await rm(path);
  await assert.rejects(skillContent(store, 'manual'), /找不到 SKILL.md/);
  await mkdir(path);
  await assert.rejects(skillContent(store, 'manual'), /普通文件/);
});

test('same MCP keeps client-specific commands, credentials and native options through toggles and gateway', async t => {
  const store = await isolated(t);
  const claude = join(store.home, '.claude.json');
  const codex = join(store.home, '.codex', 'config.toml');
  const original = JSON.stringify({ mcpServers: { graph: { command: 'cmd', args: ['/c', 'graph'] } } });
  const local = '# local\n[mcp_servers.graph]\ncommand = "node.exe"\nargs = ["graph.js", "--mcp"]\nstartup_timeout_sec = 60\n[mcp_servers.graph.env]\nTOKEN = "private-client-value"\n';
  await put(claude, original);
  await scan(store);
  await put(codex, local);
  const before = await view(store);
  assert.deepEqual(before.differences[0].fields.sort(), ['args', 'command', 'enabled', 'env']);
  assert.equal(before.differences[0].managed, false);
  assert.doesNotMatch(JSON.stringify(before), /private-client-value/);
  await scan(store);
  assert.deepEqual((await view(store)).differences, []);
  const record = (await store.state()).mcps[0];
  assert.deepEqual(record.enabled.sort(), ['claude', 'codex']);
  assert.deepEqual(Object.keys(record.overrides), ['codex']);
  assert.deepEqual((await sync(store, true)).changes, []);
  assert.equal(await readFile(codex, 'utf8'), local);
  await toggle(store, 'mcp', 'graph', 'codex', false);
  assert.doesNotMatch(await readFile(codex, 'utf8'), /node.exe/);
  assert.doesNotMatch(JSON.stringify(await store.state()), /private-client-value/);
  assert.doesNotMatch(JSON.stringify(await view(store)), /private-client-value|suspended|graph\.js/);
  await scan(store);
  await toggle(store, 'mcp', 'graph', 'codex', true);
  assert.deepEqual(parseConfig('toml', await readFile(codex, 'utf8')), parseConfig('toml', local));
  assert.equal(await readFile(claude, 'utf8'), original);
  await gatewayMode(store, 3050);
  const servers = JSON.parse(await readFile(store.gatewayConfig, 'utf8')).mcpServers;
  assert.deepEqual(servers.graph.tags, ['smm-claude']);
  assert.deepEqual(servers['graph--smm-codex'].tags, ['smm-codex']);
  assert.equal(servers['graph--smm-codex'].command, 'node.exe');
  await gatewayMode(store);
  assert.deepEqual(parseConfig('toml', await readFile(codex, 'utf8')), parseConfig('toml', local));
  assert.deepEqual((await sync(store, true)).changes, []);
});

test('explicit adoption rejects stale review and only updates the selected client', async t => {
  const store = await isolated(t);
  await writeServers(store, { graph: { command: 'original' } });
  await scan(store);
  await toggle(store, 'mcp', 'graph', 'codex', true);
  await writeServers(store, { graph: { command: 'changed' } });
  const [diff] = (await view(store)).differences;
  assert.equal(diff.managed, true);
  await writeServers(store, { graph: { command: 'newer', enabled: false } });
  await assert.rejects(adoptClient(store, 'graph', 'cursor', diff.version), /重新确认/);
  const [next] = (await view(store)).differences;
  await adoptClient(store, 'graph', 'cursor', next.version);
  const record = (await store.state()).mcps[0];
  assert.deepEqual(record.enabled, ['codex']);
  assert.equal(record.overrides.cursor.transport === 'stdio' && record.overrides.cursor.command, 'newer');
  assert.equal(record.definition.transport === 'stdio' && record.definition.command, 'original');
  assert.deepEqual((await sync(store, true)).changes, []);
});
