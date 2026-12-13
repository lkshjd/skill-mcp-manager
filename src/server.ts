import { randomUUID } from 'node:crypto';
import { serve } from '@hono/node-server';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { streamSSE } from 'hono/streaming';
import { spawn } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { extname, join } from 'node:path';
import { z } from 'zod';
import { checkMcp, fetchPreview, importMcp, importSkill, parseImport, view } from './actions.js';
import { aiProtocol, clearAiKey, fetchProviderModels, probeAiInput, publicAiView, readAiConfig, saveAiConfig, saveAiInput, testAiConnection } from './ai.js';
import { decide, prepareRepairs, proposals, runAssistant, type RepairReview } from './assistant.js';
import { adoptClient, gatewayMode, profile, removeAsset, scan, secretNames, skillContent, sync, toggle, updateSecret } from './core.js';
import { catalogQuery, trendingCatalog, type DiscoveryCandidate } from './catalog.js';
import { assignCategories, categoryAssignment, classifyInbox, discover, installReviewed, prepareInstall, type InstallReview } from './discovery.js';
import { id } from './schema.js';
import { Store } from './storage.js';

const type = z.enum(['skill', 'mcp']);
const root = fileURLToPath(new URL(import.meta.url.includes('/dist/') ? './web/' : '../dist/web/', import.meta.url));

function open(url: string) {
  const [program, args]: [string, string[]] = process.platform === 'win32'
    ? ['rundll32.exe', ['url.dll,FileProtocolHandler', url]]
    : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  const child = spawn(program, args, { detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', () => { /* printed URL is available */ });
  child.unref();
}

export async function ui(store: Store, port: number, browser: boolean) {
  await stat(join(root, 'index.html')).catch(() => { throw Error('请先执行 npm run build'); });
  const app = new Hono();
  let expected = '';
  app.use('*', async (c, next) => {
    if (c.req.header('host') !== expected) return c.text('Invalid host', 403);
    const origin = c.req.header('origin');
    if (origin && origin !== 'http://' + expected) return c.text('Invalid origin', 403);
    if (c.req.method === 'POST' && origin !== 'http://' + expected) return c.text('Origin required', 403);
    c.header('Cache-Control', 'no-store');
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    await next();
  });
  app.use('/api/*', bodyLimit({ maxSize: 64 * 1024 }));
  app.onError((error, c) => c.json({ error: error.message }, 400));
  app.get('/api/view', async c => c.json(await view(store)));
  app.get('/api/skills/:id/content', async c => c.json({ markdown: await skillContent(store, c.req.param('id')) }));
  app.get('/api/ai', async c => c.json(await publicAiView(store)));
  app.post('/api/ai', async c => c.json(await saveAiConfig(store, saveAiInput.parse(await c.req.json()))));
  app.post('/api/ai/clear-key', async c => c.json(await clearAiKey(store, aiProtocol.parse((await c.req.json()).protocol))));
  app.post('/api/ai/test', async c => c.json(await testAiConnection(store, probeAiInput.parse(await c.req.json()))));
  app.post('/api/ai/models', async c => c.json(await fetchProviderModels(store, probeAiInput.parse(await c.req.json()))));
  app.get('/api/history', async c => c.json((await store.history()).map(({ id, label, createdAt }) => ({ id, label, createdAt }))));
  app.get('/api/proposals', async c => c.json(await proposals(store)));
  app.get('/api/check', async c => c.json(await sync(store, true)));
  app.post('/api/mcp/adopt', async c => {
    const input = z.object({ name: id, agent: id, version: z.string().regex(/^[a-f0-9]{64}$/) }).parse(await c.req.json());
    return c.json(await adoptClient(store, input.name, input.agent, input.version));
  });
  app.post('/api/scan', async c => c.json(await scan(store)));
  app.post('/api/sync', async c => {
    const { planId } = z.object({ planId: z.string().length(64) }).parse(await c.req.json());
    return c.json(await sync(store, false, planId));
  });
  app.post('/api/toggle', async c => {
    const body = z.object({ kind: type, name: id, agent: id, enabled: z.boolean() }).parse(await c.req.json());
    return c.json(await toggle(store, body.kind, body.name, body.agent, body.enabled));
  });
  app.post('/api/remove', async c => {
    const body = z.object({ kind: type, name: id }).parse(await c.req.json());
    return c.json(await removeAsset(store, body.kind, body.name));
  });
  app.post('/api/probe', async c => c.json(await checkMcp(store, id.parse((await c.req.json()).name))));
  app.post('/api/rollback', async c => c.json({ snapshot: await store.rollback((await c.req.json()).id) }));
  app.post('/api/profile', async c => {
    const body = z.object({ name: id, save: z.boolean().optional() }).parse(await c.req.json());
    return c.json({ snapshot: await profile(store, body.name, body.save) });
  });
  app.post('/api/gateway', async c => {
    const { port } = z.object({ port: z.number().int().optional() }).parse(await c.req.json());
    return c.json(await gatewayMode(store, port));
  });
  app.post('/api/secrets', async c => {
    const body = z.object({ key: z.string(), value: z.string().min(1).max(8000) }).parse(await c.req.json());
    return c.json({ snapshot: await updateSecret(store, body.key, body.value) });
  });
  app.post('/api/preview', async c => {
    const value = z.string().trim().min(1).max(24_000).parse((await c.req.json()).content);
    if (/^https:\/\/github\.com\//i.test(value)) return c.json({ kind: 'skill', ...await fetchPreview(value) });
    return c.json({ kind: 'mcp', entries: parseImport(value) });
  });
  app.post('/api/import', async c => {
    const body = z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('mcp'), name: id, config: z.unknown() }),
      z.object({ kind: z.literal('skill'), name: id, url: z.string(), directory: z.string(), commit: z.string(), agents: id.array().default([]) }),
    ]).parse(await c.req.json());
    const snapshot = body.kind === 'mcp'
      ? await importMcp(store, body.name, body.config)
      : await importSkill(store, body.name, body.url, body.directory, body.commit, body.agents);
    return c.json({ snapshot });
  });
  app.post('/api/decision', async c => {
    const body = z.object({ ids: id.array().max(1000), mode: z.enum(['ignore', 'apply', 'low']) }).parse(await c.req.json());
    return c.json(await decide(store, body.ids, body.mode));
  });
  function createTickets<T>(expired: string) {
    const tickets = new Map<string, { value: T; expires: number }>();
    function ticket(value: T) {
      for (const [key, record] of tickets) if (record.expires <= Date.now()) tickets.delete(key);
      if (tickets.size >= 300) tickets.delete(tickets.keys().next().value!);
      const key = randomUUID();
      tickets.set(key, { value, expires: Date.now() + 30 * 60_000 });
      return key;
    }
    function lookup(key: string) {
      const record = tickets.get(key);
      if (!record || record.expires <= Date.now()) throw Error(expired);
      return record.value;
    }
    return { ticket, lookup, tickets };
  }
  const { ticket, lookup, tickets } = createTickets<DiscoveryCandidate | InstallReview>('安装信息已过期，请重新检索');
  const repairs = createTickets<RepairReview>('修复方案已过期，请重新审阅');
  const publish = (candidate: DiscoveryCandidate) => ({ ...candidate, requiredEnv: candidate.kind === 'mcp' ? secretNames(JSON.stringify(candidate.installSpec)) : [], ticket: ticket(candidate) });
  app.get('/api/trending', async c => {
    if (!(await readAiConfig(store)).webEnabled) throw Error('请先在 AI 设置中开启联网搜索');
    const result = await trendingCatalog();
    return c.json({ ...result, candidates: result.candidates.map(publish) });
  });
  app.post('/api/discover/review', async c => {
    const key = z.guid().parse((await c.req.json()).ticket);
    const candidate = lookup(key);
    if ('candidate' in candidate) throw Error('无效的候选凭证');
    const review = await prepareInstall(store, candidate);
    return c.json({ ...review, ticket: ticket(review) });
  });
  app.post('/api/discover/install', async c => {
    const { ticket: key, credentials, directory, probe, name } = z.object({ ticket: z.guid(),
      credentials: z.record(z.string().regex(/^[A-Za-z_]\w*$/), z.string().min(1).max(8000)).default({}),
      directory: z.string().max(500).optional(), name: id.optional(), probe: z.boolean().default(false),
    }).parse(await c.req.json());
    const review = lookup(key);
    if (!('candidate' in review)) throw Error('请先审阅安装内容');
    const snapshot = await installReviewed(store, review, credentials, directory, name);
    tickets.delete(key);
    const health = probe && review.candidate.kind === 'mcp' ? await checkMcp(store, name ?? review.candidate.id).catch(error => ({ status: 'failed', message: error.message })) : undefined;
    return c.json({ snapshot, health });
  });
  app.post('/api/inbox/category', async c => {
    const items = categoryAssignment.array().min(1).max(50).parse(await c.req.json());
    return c.json(await assignCategories(store, items));
  });
  let running = false;
  const aiStream = (c: Context, run: (options: { signal: AbortSignal; onEvent: (message: string) => void }, emit: (event: string, data: unknown) => Promise<void>) => Promise<unknown>) => {
    if (running) return c.json({ error: 'AI 助理正在处理另一个请求' }, 409);
    running = true;
    return streamSSE(c, async stream => {
      const controller = new AbortController();
      stream.onAbort(() => controller.abort());
      const emit = async (event: string, data: unknown) => { await stream.writeSSE({ event, data: JSON.stringify(data) }); };
      try {
        const result = await run({ signal: controller.signal, onEvent: message => { void emit('trace', message); } }, emit);
        await emit('result', result);
      } catch (error) {
        await emit('failure', (error as Error).message);
      } finally { running = false; }
    });
  };
  app.post('/api/discover', async c => {
    const { query, kind } = catalogQuery.parse(await c.req.json());
    return aiStream(c, async (options, emit) => {
      const result = await discover(store, query, kind, options);
      for (const candidate of result.candidates) await emit('candidate', publish(candidate));
      return { count: result.candidates.length, unavailable: result.unavailable };
    });
  });
  app.post('/api/inbox/classify', c => aiStream(c, options => classifyInbox(store, options)));
  app.post('/api/repair', async c => {
    const { ids } = z.object({ ids: id.array().min(1).max(30) }).parse(await c.req.json());
    return aiStream(c, async options => (await prepareRepairs(store, ids, options)).map(item =>
      'review' in item ? { id: item.id, plan: item.review.plan, ticket: repairs.ticket(item.review) } : item));
  });
  app.post('/api/repair/apply', async c => {
    const { ticket } = z.object({ ticket: z.guid() }).parse(await c.req.json());
    const review = repairs.lookup(ticket);
    repairs.tickets.delete(ticket);
    return c.json(await decide(store, [review.issue.id], 'apply', review));
  });
  app.post('/api/assistant', async c => {
    const { prompt, threadId, locale } = z.object({
      prompt: z.string().trim().min(1).max(10_000),
      threadId: z.guid().optional(),
      locale: z.string().max(32).optional(),
    }).parse(await c.req.json());
    return aiStream(c, options => runAssistant(store, prompt, { ...options, threadId, locale }));
  });
  app.get('/', async c => c.html(await readFile(join(root, 'index.html'), 'utf8')));
  app.get('/assets/:asset', async c => {
    const name = c.req.param('asset');
    if (!/^[\w.-]+\.(?:js|css)$/.test(name) || name.includes('..')) return c.notFound();
    const body = await readFile(join(root, 'assets', name)).catch(() => undefined);
    if (!body) return c.notFound();
    c.header('Content-Type', extname(name) === '.css' ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8');
    return c.body(new Uint8Array(body));
  });
  return serve({ fetch: app.fetch, hostname: '127.0.0.1', port }, info => {
    expected = '127.0.0.1:' + info.port;
    const url = 'http://' + expected;
    console.log(url);
    if (browser) open(url);
  });
}
