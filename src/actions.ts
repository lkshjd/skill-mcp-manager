import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { mkdir, mkdtemp, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { simpleGit } from 'simple-git';
import { z } from 'zod';
import { defaults, decode, object, parseConfig } from './adapters.js';
import { clientDifferences, gatewayState, installMcp, keyOf, render, skillMeta, secretFile, syncPlan, vault } from './core.js';
import { asset, definition, newAssetMetadata, id, type Definition, type Mcp } from './schema.js';
import { capture, digest, dirs, file, inside, json, notes, type Change, Store } from './storage.js';

export async function probe(config: Definition) {
  const timeout = AbortSignal.timeout(12_000);
  const client = new Client({ name: 'smm', version: '0.1.0' });
  let transport;
  if (config.transport === 'stdio') {
    transport = new StdioClientTransport({ command: config.command, args: config.args, env: config.env, cwd: config.cwd, stderr: 'pipe' });
    transport.stderr?.on('data', () => {});
  } else {
    const url = new URL(config.url);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw Error('MCP 需要 HTTP(S) 地址');
    const requestInit = { headers: config.headers, signal: timeout };
    transport = config.transport === 'sse' ? new SSEClientTransport(url, { requestInit,
      eventSourceInit: { fetch: (url, init) => fetch(url, { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), ...config.headers }, signal: timeout }) },
    }) : new StreamableHTTPClientTransport(url, { requestInit });
  }
  try {
    await client.connect(transport, { signal: timeout, timeout: 12_000 });
    const tools: string[] = [];
    let cursor: string | undefined;
    if (client.getServerCapabilities()?.tools) {
      do {
        const result = await client.listTools({ cursor }, { signal: timeout, timeout: 12_000 });
        tools.push(...result.tools.map(tool => tool.name));
        cursor = result.nextCursor;
      } while (cursor && tools.length < 500 && !timeout.aborted);
    }
    return tools.slice(0, 500);
  } finally { await client.close(); await transport.close(); }
}

const nonSecretLiterals = new Set([
  'true', 'false', 'null', 'none', 'auto', 'default', 'local', 'localhost', '127.0.0.1', '0.0.0.0',
  'production', 'development', 'staging', 'test', 'debug', 'info', 'warn', 'error', 'stdio', 'http', 'sse',
  'utf8', 'utf-8', 'zh-cn', 'en-us', 'yes', 'no', 'on', 'off',
]);

export function forModel(message: string, secrets: string[]) {
  return [...new Set(secrets)]
    .map(s => s.trim())
    .filter(s => s.length >= 6 && !/^\d+$/.test(s) && !nonSecretLiterals.has(s.toLowerCase()))
    .sort((a, b) => b.length - a.length)
    .reduce((text, secret) => text.replaceAll(secret, '[已脱敏]'), message)
    .replace(/https?:\/\/[^\s@/]+@[^\s"'<>]+/gi, '[已脱敏 URL]')
    .replace(/(https?:\/\/[^\s"'<>?#]+)\?[^\s"'<>]+/gi, '$1?[已脱敏]')
    .replace(/\b(?:sk-[\w-]{12,}|gh[pousr]_[\w-]{12,}|github_pat_[\w-]{12,}|Bearer\s+[\w.-]{5,})\b/gi, '[已脱敏]')
    .replace(/(\b(?:api[-_ ]?key|token|secret|password|authorization)\b["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|(?!\$\{)[^\s,;]+)/gi, '$1[已脱敏]');
}

export async function checkMcp(store: Store, name: string) {
  const first = (await store.state()).mcps.find(item => item.id === name);
  if (!first) throw Error('找不到 MCP：' + name);
  let result: NonNullable<Mcp['health']>;
  let message: string | undefined;
  const secrets = await vault(store);
  let compiled: Definition | undefined;
  const checkedAt = new Date().toISOString();
  try {
    compiled = render(first.definition, secrets);
    result = { status: 'healthy', checkedAt, tools: await probe(compiled) };
  } catch (error) {
    const values = [...Object.values(secrets)];
    if (compiled?.transport === 'stdio') {
      values.push(...Object.values(compiled.env));
      if (first.definition.transport === 'stdio') {
        const original = first.definition;
        values.push(...compiled.args.filter((arg, index) => arg !== original.args[index]));
        if (compiled.command !== original.command) values.push(compiled.command);
        if (compiled.cwd && compiled.cwd !== original.cwd) values.push(compiled.cwd);
      }
    } else if (compiled) {
      values.push(...Object.values(compiled.headers));
      if (first.definition.transport !== 'stdio' && compiled.url !== first.definition.url) values.push(compiled.url);
    }
    const detail = error as Error & { code?: unknown };
    const code = typeof detail.code === 'number' || typeof detail.code === 'string' ? `${detail.code} · ` : '';
    message = forModel(code + detail.message, values).slice(0, 500);
    result = { status: 'failed', checkedAt, error: message };
  }
  await store.locked(async () => {
    const state = await store.state();
    const current = state.mcps.find(item => item.id === name);
    if (!current || digest(current.definition) !== digest(first.definition)) throw Error('探测期间 MCP 配置已更改');
    if (compiled && digest(render(current.definition, await vault(store))) !== digest(compiled)) throw Error('探测期间 MCP 凭据已更改');
    current.health = result;
    await store.commit('MCP 探测 ' + name, await store.registryChanges(state));
  });
  return { ...result, message };
}

export async function inspect(store: Store, names: string[]) {
  const state = await store.state();
  const assets = [];
  for (const name of names.slice(0, 10)) {
    const matches = state.mcps.filter(item => name === item.id || name === 'mcp:' + item.id);
    for (const item of matches) assets.push(publicMcp(item));
    const skill = state.skills.find(item => name === item.id || name === 'skill:' + item.id);
    if (skill) {
      const { markdown: _markdown, ...meta } = await skillMeta(join(store.skills, skill.id), skill.id);
      assets.push({ ...skill, ...meta });
    }
  }
  return { assets, remaining: names.slice(10) };
}

export function publicMcp(item: Mcp) {
  const { definition, owned: _owned, overrides, suspended: _saved, ...metadata } = item;
  return {
    ...metadata, independent: Object.keys(overrides), transport: definition.transport,
    ...(definition.transport === 'stdio'
      ? { command: basename(definition.command.replaceAll('\\', '/')), argumentCount: definition.args.length, env: Object.keys(definition.env) }
      : { headers: Object.keys(definition.headers) }),
  };
}

const safeSegment = (part: string) => /^[\w.-]+$/.test(part) && part !== '..' && part !== '.';
export const sourceUrl = z.string().max(500).transform((value, ctx) => {
  const url = URL.parse(value);
  if (!url || url.protocol !== 'https:' || url.hostname !== 'github.com' || url.username || url.password || url.port || url.search || url.hash) {
    ctx.addIssue({ code: 'custom', message: 'Skill 导入需要 GitHub HTTPS URL' });
    return z.NEVER;
  }
  let parts: string[];
  try { parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent); }
  catch { parts = []; }
  const [owner, repo, view, branch, ...sub] = parts;
  if (!owner || !repo || ![owner, repo, ...sub].every(safeSegment) ||
      (view !== undefined && (view !== 'tree' || !branch || !safeSegment(branch) || branch.startsWith('-')))) {
    ctx.addIssue({ code: 'custom', message: '支持 GitHub 仓库地址或 /tree/<分支>/<子目录>' });
    return z.NEVER;
  }
  return { url: 'https://github.com/' + parts.join('/'), owner, repo, branch, sub };
});

async function checkout<T>(input: string, commit: string | undefined, run: (root: string, name: string, commit: string, sub: string[]) => Promise<T>) {
  const { owner, repo, branch, sub } = sourceUrl.parse(input);
  const remote = 'https://github.com/' + owner + '/' + repo.replace(/\.git$/, '') + '.git';
  const proxy = process.env.HTTPS_PROXY ?? (await simpleGit().getConfig('http.proxy', 'global')).value;
  const temporary = await mkdtemp(join(tmpdir(), 'smm-preview-'));
  const gitEnvironment = { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never', GIT_ALLOW_PROTOCOL: 'https',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(temporary, 'empty-git-config') };
  const git = simpleGit(temporary, {
    allowEnvironment: Object.keys(gitEnvironment),
    allowConfig: ['core.hooksPath', 'protocol.file.allow', 'protocol.ext.allow', 'core.symlinks', 'credential.helper', 'http.followRedirects'],
    timeout: { block: 45_000 },
    config: ['core.hooksPath=' + join(temporary, 'no-hooks'), 'protocol.file.allow=never', 'protocol.ext.allow=never', 'core.symlinks=true', 'credential.helper=', 'http.followRedirects=false'],
  }).env({ ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:GIT_|EDITOR$|VISUAL$|PAGER$)/i.test(key))), ...gitEnvironment, ...(proxy ? { HTTPS_PROXY: proxy } : {}) });
  try {
    const checkout = join(temporary, 'repo');
    if (commit) {
      await mkdir(checkout);
      await git.cwd(checkout).init();
      await git.fetch([remote, commit, '--depth=1', '--no-tags']);
      await git.checkout(['--detach', 'FETCH_HEAD']);
    } else {
      await git.clone(remote, checkout, ['--depth', '1', ...(branch ? ['--branch', branch] : [])]);
      await git.cwd(checkout);
    }
    const revision = (await git.revparse(['HEAD'])).trim();
    if (commit && revision !== commit) throw Error('无法检出已确认的提交，请重新预览');
    return await run(await realpath(checkout), repo.replace(/\.git$/, ''), revision, sub);
  } catch (error) {
    throw Error(forModel((error as Error).message, proxy ? [proxy] : []));
  } finally { await rm(temporary, { recursive: true, force: true }); }
}

export async function fetchPreview(url: string, slug?: string) {
  return checkout(url, undefined, async (root, name, commit, sub) => {
    const skills: { directory: string; name: string; description: string }[] = [];
    async function discover(directory: string, depth: number) {
      if (skills.length >= 30) return;
      const path = join(root, directory);
      const children = await dirs(path);
      if (children.some(child => child.isFile() && child.name === 'SKILL.md')) {
        const meta = await skillMeta(path, basename(directory) || name);
        if (!slug || [basename(directory) || name, meta.name].some(value => value.toLowerCase() === slug.toLowerCase())) {
          skills.push({ directory, name: meta.name, description: meta.description.slice(0, 240) });
        }
        return;
      }
      if (depth <= 0) return;
      for (const item of children.filter(item => item.isDirectory() && !item.name.startsWith('.'))) {
        await discover([directory, item.name].filter(Boolean).join('/'), depth - 1);
      }
    }
    const scope = await realpath(join(root, ...sub));
    if (!inside(root, scope)) throw Error('Skill 预览路径超出仓库');
    await discover(sub.join('/'), 3);
    return { url, commit, skills };
  });
}

export async function stageSkill(store: Store, name: string, url: string, directory: string, commit: string): Promise<Change> {
  id.parse(name);
  if (!/^[a-f0-9]{40}$/.test(commit)) throw Error('请先预览并选择 Skill 版本');
  return checkout(url, commit, async (root, _name, _revision, sub) => {
    const source = await realpath(resolve(root, directory));
    const scope = await realpath(resolve(root, ...sub));
    if (!inside(root, scope) || !inside(scope, source)) throw Error('Skill 路径超出预览目录');
    await skillMeta(source, name);
    const change = await store.change(join(store.skills, name), await capture(source, { checkout: true }));
    if (change.after.kind !== 'tree') throw Error('Skill 目录不存在或已改变');
    if (change.before.kind !== 'missing') throw Error('资产库已存在该 Skill');
    return change;
  });
}

export async function importSkill(store: Store, name: string, url: string, directory: string, commit: string, agents: string[], metadata: { name?: string; summary?: string } = {}) {
  const staged = await stageSkill(store, name, url, directory, commit);
  return store.locked(async () => {
    const state = await store.state();
    if (state.skills.some(item => item.id.toLowerCase() === name.toLowerCase())) throw Error('已有同名 Skill');
    const available = await store.adapters();
    const destinations = agents.map(id => {
      const agent = available.find(item => item.id === id || item.alias === id);
      if (!agent) throw Error('导入目标包含未知客户端');
      return agent.id;
    });
    const record = asset.parse({ ...newAssetMetadata(metadata.summary), id: name, name: metadata.name ?? name, source: url, sourceCommit: commit, sourceDirectory: directory, enabled: [...new Set(destinations)] });
    state.skills.push(record);
    const changes = agents.length ? await syncPlan(store, state, { keys: new Set([keyOf('skill', name)]) }, [staged]) : [];
    return store.commit('导入 Skill ' + name, [staged, ...changes, ...await store.registryChanges(state)]);
  });
}

export function parseImport(text: string) {
  let config;
  try { config = parseConfig('jsonc', text); } catch { config = parseConfig('toml', text); }
  if (config.transport) return [{ name: typeof config.name === 'string' ? config.name : 'mcp-server', config: definition.parse(config) }];
  if (config.command || config.url || config.httpUrl || config.serverUrl) {
    const style = config.httpUrl ? defaults[3] : defaults[0];
    return [{ name: typeof config.name === 'string' ? config.name : 'mcp-server', config: decode(style, config) }];
  }
  const adapter = config.mcp_servers ? defaults[1] : config.mcp ? defaults[6] : defaults[0];
  const servers = object(config[adapter.key] ?? config);
  return Object.entries(servers).map(([name, value]) => ({ name: id.parse(name), config: decode(adapter, value) }));
}

export async function importMcp(store: Store, name: string, config: unknown, metadata: { name?: string; source?: string; summary?: string } = {}, credentials: Record<string, string> = {}) {
  return store.locked(async () => {
    const state = await store.state();
    const previous = await vault(store);
    for (const [key, value] of Object.entries(credentials)) {
      if (previous[key] !== undefined && previous[key] !== value) throw Error('凭据已存在：' + key);
    }
    const values = { ...previous, ...credentials };
    installMcp(state, name, config, values, metadata);
    const changes = await store.registryChanges(state);
    if (JSON.stringify(previous) !== JSON.stringify(values)) changes.push(await store.change(store.secrets, file(await secretFile(store, values))));
    return store.commit('导入 MCP ' + name, changes);
  });
}

export async function view(store: Store) {
  const [state, agents, values, gateway] = await Promise.all([store.state(), store.adapters(), vault(store), gatewayState(store)]);
  const differences = gateway.port === undefined ? await clientDifferences(store, state, agents, values) : [];
  return { differences, skills: state.skills.map(({ owned, ...item }) => ({ ...item,
    enabled: [...new Set([...item.enabled, ...agents.filter(agent => agent.direct && !item.addedAt && !owned[agent.id]).map(agent => agent.id)])],
  })), mcps: state.mcps.map(publicMcp), profiles: state.profiles.map(item => item.name),
    agents: agents.map(({ id, label, direct, style }) => ({ id, label, direct, skillToggle: !direct || style === 'codex' })),
    secrets: Object.keys(values).sort(), gatewayPort: gateway.port,
  };
}
