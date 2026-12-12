import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { streamSSE } from 'hono/streaming';
import { spawn } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { extname, join } from 'node:path';
import { z } from 'zod';
import { checkMcp, fetchPreview, importMcp, importSkill, parseImport, view } from './actions.js';
import { fetchProviderModels, probeAiInput, publicAiView, saveAiConfig, saveAiInput, testAiConnection } from './ai.js';
import { decide, proposals, runAssistant } from './assistant.js';
import { gatewayMode, profile, removeAsset, scan, sync, toggle, updateSecret } from './core.js';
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
  app.get('/api/ai', async c => c.json(await publicAiView(store)));
  app.post('/api/ai', async c => c.json(await saveAiConfig(store, saveAiInput.parse(await c.req.json()))));
  app.post('/api/ai/test', async c => c.json(await testAiConnection(store, probeAiInput.parse(await c.req.json()))));
  app.post('/api/ai/models', async c => c.json(await fetchProviderModels(store, probeAiInput.parse(await c.req.json()))));
  app.get('/api/history', async c => c.json((await store.history()).map(({ id, label, createdAt }) => ({ id, label, createdAt }))));
  app.get('/api/proposals', async c => c.json(await proposals(store)));
  app.get('/api/check', async c => c.json(await sync(store, true)));
  app.post('/api/scan', async c => c.json(await scan(store)));
  app.post('/api/sync', async c => c.json(await sync(store)));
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
    const body = z.object({ ids: id.array().max(30), mode: z.enum(['ignore', 'apply', 'low']) }).parse(await c.req.json());
    return c.json(await decide(store, body.ids, body.mode));
  });
  let running = false;
  app.post('/api/assistant', async c => {
    const { prompt, threadId, locale } = z.object({
      prompt: z.string().trim().min(1).max(10_000),
      threadId: z.guid().optional(),
      locale: z.string().max(32).optional(),
    }).parse(await c.req.json());
    if (running) return c.json({ error: 'Codex 助理正在处理另一个请求' }, 409);
    running = true;
    return streamSSE(c, async stream => {
      const controller = new AbortController();
      stream.onAbort(() => controller.abort());
      try {
        const result = await runAssistant(store, prompt, {
          threadId, locale, signal: controller.signal,
          onEvent: message => { void stream.writeSSE({ event: 'trace', data: JSON.stringify(message) }); },
        });
        await stream.writeSSE({ event: 'result', data: JSON.stringify(result) });
      } catch (error) {
        await stream.writeSSE({ event: 'failure', data: JSON.stringify((error as Error).message) });
      } finally { running = false; }
    });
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
