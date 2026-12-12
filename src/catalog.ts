import { z } from 'zod';
import { runWebSearch } from './public-search.js';
import { definition, id } from './schema.js';

const skillsSite = 'https://skills.sh';
const registrySite = 'https://registry.modelcontextprotocol.io';
const githubRepo = /^[\w.-]+\/[\w.-]+$/;
const packageNames = { npm: /^(?:@[\w.-]+\/)?[\w.-]+$/, pypi: /^[\w.-]+$/ };
const revision = /^[a-f0-9]{40}$/;
export const catalogQuery = z.object({ query: z.string().trim().min(1).max(500), kind: z.enum(['all', 'skill', 'mcp']).default('all') });
const common = z.object({
  id, name: z.string().min(1).max(240), sourceUrl: z.url({ protocol: /^https$/ }),
  popularity: z.string().optional(), updatedAt: z.string().optional(), reason: z.string().max(500), tradeoff: z.string().max(300).optional(),
});
export const discoveryCandidate = z.discriminatedUnion('kind', [
  common.extend({ kind: z.literal('skill'), installSpec: z.object({ url: z.string(), slug: z.string().optional(), directory: z.string().optional(), commit: z.string().regex(revision).optional() }) }),
  common.extend({ kind: z.literal('mcp'), installSpec: definition }),
]);
export type DiscoveryCandidate = z.infer<typeof discoveryCandidate>;
type CatalogKind = z.infer<typeof catalogQuery>['kind'];
type Json = Record<string, any>;

function slug(value: string) {
  const safe = value.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 96);
  return id.safeParse(safe).success ? safe : '';
}

async function request(url: string, signal: AbortSignal) {
  const response = await fetch(url, { redirect: 'error', signal, headers: { Accept: 'application/json, text/html' } });
  if (!response.ok) throw Error(`HTTP ${response.status}`);
  return response;
}

function skillHit(repo: string, label?: string, details: Partial<z.infer<typeof common>> = {}) {
  if (!githubRepo.test(repo) || repo.split('/').some(part => part === '.' || part === '..')) return [];
  const name = label || repo.split('/')[1];
  const key = slug(name);
  if (!key) return [];
  const url = 'https://github.com/' + repo;
  return [{ id: key, kind: 'skill' as const, name, sourceUrl: label ? `${skillsSite}/${repo}/${encodeURIComponent(label)}` : url,
    reason: '', ...details, installSpec: { url, slug: label } }];
}

async function skillRanking(query: string, signal: AbortSignal) {
  if (query) {
    const { skills = [] } = await (await request(`${skillsSite}/api/search?q=${encodeURIComponent(query)}&limit=16`, signal)).json() as Json;
    return skills.flatMap((item: Json) => typeof item.skillId === 'string' && /^[\w.-]+$/.test(item.skillId)
      ? skillHit(item.source, item.skillId, { popularity: `skills.sh · ${Number(item.installs || 0).toLocaleString('zh-CN')} 次安装` }) : []);
  }
  const page = await (await request('https://www.skills.sh/trending', signal)).text();
  const links = [...page.matchAll(/href="\/([\w.-]+\/[\w.-]+)\/([\w.-]+)"/g)];
  const unique = [...new Map(links.map(link => [link[0], link])).values()];
  if (!unique.length) throw Error('skills.sh 未返回榜单条目');
  return unique.slice(0, 12).flatMap(([, repo, name], index) => skillHit(repo, name, { popularity: `skills.sh · #${index + 1}` }));
}

async function githubRepositories(query: string, kind: 'skill' | 'mcp', signal: AbortSignal): Promise<Json[]> {
  const suffix = kind === 'skill' ? 'agent-skills' : 'mcp';
  const search = encodeURIComponent(`${query} in:name,description,readme ${suffix}`);
  const { items = [] } = await (await request(`https://api.github.com/search/repositories?q=${search}&sort=stars&per_page=8`, signal)).json() as Json;
  return items.filter((item: Json) => !item.archived && githubRepo.test(item.full_name));
}

async function githubSkills(query: string, signal: AbortSignal) {
  const items = await githubRepositories(query, 'skill', signal);
  return items.flatMap(item => skillHit(item.full_name, undefined, {
    reason: String(item.description ?? '').slice(0, 500), popularity: `GitHub ★ ${item.stargazers_count}`, updatedAt: item.pushed_at,
  }));
}

async function mcpReferences(query: string, signal: AbortSignal) {
  const [github, directories] = await Promise.allSettled([
    githubRepositories(query, 'mcp', signal),
    runWebSearch(`${query} MCP (site:smithery.ai OR site:pulsemcp.com OR site:glama.ai)`, signal, false),
  ]);
  const repos = github.status === 'fulfilled' ? github.value.map(item => ({ title: item.full_name,
    url: 'https://github.com/' + item.full_name, snippet: `★ ${item.stargazers_count} · ${String(item.description ?? '').slice(0, 240)}` })) : [];
  const listings = directories.status === 'fulfilled' ? JSON.parse(directories.value).results as { title: string; url: string; snippet: string }[] : [];
  const sites = new Set(['smithery.ai', 'pulsemcp.com', 'glama.ai']);
  return [...repos, ...listings.filter(item => {
    const url = URL.parse(item.url);
    return url?.protocol === 'https:' && sites.has(url.hostname.replace(/^www\./, ''));
  })];
}

function packageSpec(type: keyof typeof packageNames, name: string, version: string, args: string[] = [], env: Record<string, string> = {}) {
  if (typeof name !== 'string' || typeof version !== 'string' || !packageNames[type].test(name) || name.startsWith('-') || !/^[0-9][\w.+!-]*$/.test(version)) return;
  return { transport: 'stdio' as const, command: type === 'npm' ? 'npx' : 'uvx',
    args: [...(type === 'npm' ? ['-y', `${name}@${version}`] : [`${name}==${version}`]), ...args], env };
}

function template(item: Json, fallback: string): string {
  if (typeof item.value === 'string' && !item.isSecret && !/[{}]/.test(item.value)) return item.value;
  if (item.isRequired || item.isSecret || item.variables || /[{}]/.test(item.value ?? '')) {
    const name = fallback.toUpperCase().replace(/[^A-Z0-9_]/g, '_');
    const value = typeof item.value === 'string' ? item.value : '';
    const prefixed = value.match(/^(Bearer |Basic )?\{([A-Za-z_]\w*)\}$/i);
    return (prefixed?.[1] ?? '') + '${' + (prefixed?.[2].toUpperCase() ?? name) + '}';
  }
  return '';
}

function registrySpec(server: Json) {
  for (const remote of server.remotes ?? []) {
    const url = URL.parse(remote.url);
    if (!url || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || /[{}]/.test(remote.url)) continue;
    if (!['sse', 'streamable-http'].includes(remote.type)) continue;
    return definition.parse({ transport: remote.type === 'sse' ? 'sse' : 'http', url: remote.url,
      headers: Object.fromEntries((remote.headers ?? []).map((item: Json) => [item.name, template(item, item.name)]).filter(([, value]: string[]) => value)) });
  }
  for (const pkg of server.packages ?? []) {
    if (pkg.registryType !== 'npm' && pkg.registryType !== 'pypi') continue;
    if (pkg.transport?.type !== 'stdio' || pkg.runtimeArguments?.length) continue;
    const expectedRegistry = pkg.registryType === 'npm' ? 'https://registry.npmjs.org' : 'https://pypi.org';
    if (pkg.registryBaseUrl && pkg.registryBaseUrl.replace(/\/$/, '') !== expectedRegistry) continue;
    const args: string[] = [];
    for (const arg of pkg.packageArguments ?? []) {
      const value = template(arg, arg.valueHint || 'MCP_ARGUMENT');
      if (arg.type === 'named' && arg.name && (value || (arg.isRequired && arg.format === 'boolean'))) args.push(arg.name);
      if (value) args.push(value);
    }
    const spec = packageSpec(pkg.registryType, pkg.identifier, pkg.version, args,
      Object.fromEntries((pkg.environmentVariables ?? []).map((item: Json) => [item.name, template(item, item.name)]).filter(([, value]: string[]) => value)));
    if (spec) return spec;
  }
}

async function officialRegistry(query: string, signal: AbortSignal, featured = false): Promise<DiscoveryCandidate[]> {
  const url = registrySite + '/v0.1/servers?version=latest&limit=20' + (query ? '&search=' + encodeURIComponent(query) : '');
  const value = await (await request(url, signal)).json() as Json;
  return (value.servers ?? []).flatMap(({ server, _meta }: Json) => {
    const meta = _meta?.['io.modelcontextprotocol.registry/official'];
    if (featured && server.name.toLowerCase() !== query.toLowerCase()) return [];
    if (meta?.status && meta.status !== 'active') return [];
    const key = slug(server.name.split('/').at(-1));
    const installSpec = registrySpec(server);
    if (!key || !installSpec) return [];
    return [{ id: key, kind: 'mcp', name: (server.title || server.name).slice(0, 240),
      sourceUrl: registrySite + '/v0.1/servers?version=latest&search=' + encodeURIComponent(server.name),
      popularity: `MCP Registry · ${featured ? '精选 · ' : ''}${server.version}`, reason: String(server.description ?? '').slice(0, 500), updatedAt: meta?.updatedAt, installSpec }];
  });
}

async function npmSearch(query: string, signal: AbortSignal): Promise<DiscoveryCandidate[]> {
  const { objects = [] } = await (await request(`https://registry.npmjs.org/-/v1/search?text=${encodeURIComponent(query + ' mcp')}&size=12`, signal)).json() as Json;
  return objects.flatMap(({ package: pkg, downloads }: Json) => {
    if (!pkg || (pkg.date && Date.parse(pkg.date) < Date.now() - 3 * 365 * 86_400_000) || !/mcp|model.context.protocol/i.test([pkg.name, ...(pkg.keywords ?? [])].join(' '))) return [];
    const spec = packageSpec('npm', pkg.name, pkg.version);
    const key = slug(pkg.name);
    if (!spec || !key) return [];
    return [{ id: key, name: pkg.name, kind: 'mcp', sourceUrl: 'https://www.npmjs.com/package/' + pkg.name,
      reason: String(pkg.description ?? '').slice(0, 500), popularity: `npm · ${pkg.version}${downloads?.weekly ? ` · 周下载 ${downloads.weekly}` : ''}`,
      updatedAt: pkg.date, installSpec: spec }];
  });
}

const featuredMcps = [
  'io.github.github/github-mcp-server', 'io.github.microsoft/playwright-mcp',
  'io.github.upstash/context7', 'io.github.ChromeDevTools/chrome-devtools-mcp',
];

async function featuredRegistry(signal: AbortSignal) {
  const results = await Promise.allSettled(featuredMcps.map(name => officialRegistry(name, signal, true)));
  const hits = results.flatMap(result => result.status === 'fulfilled' ? result.value : []);
  if (!hits.length) throw Error('MCP Registry 未返回精选条目');
  return hits;
}

export function catalogKey(item: DiscoveryCandidate) {
  if (item.kind === 'skill') return `${item.installSpec.url}/${item.installSpec.slug ?? ''}`.toLowerCase();
  const spec = item.installSpec;
  if (spec.transport !== 'stdio') return spec.url;
  return spec.command === 'npx' ? `npm:${spec.args[1]?.replace(/@[^@]+$/, '')}` : `pypi:${spec.args[0]?.split('==')[0]}`;
}

export async function searchCatalog(query: string, kind: CatalogKind, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(10_000);
  const bound = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const sources: [string, Promise<DiscoveryCandidate[]>][] = [];
  if (kind !== 'mcp') {
    sources.push(['skills.sh', skillRanking(query, bound)]);
    if (query) sources.push(['GitHub', githubSkills(query, bound)]);
  }
  if (kind !== 'skill') {
    sources.push(['MCP Registry', query ? officialRegistry(query, bound) : featuredRegistry(bound)]);
    if (query) sources.push(['npm', npmSearch(query, bound)]);
  }
  const [results, references] = await Promise.all([Promise.allSettled(sources.map(([, task]) => task)),
    query && kind !== 'skill' ? mcpReferences(query, bound) : []]);
  signal?.throwIfAborted();
  const candidates = new Map<string, DiscoveryCandidate>();
  const unavailable: string[] = [];
  results.forEach((result, index) => {
    if (result.status === 'rejected') { unavailable.push(sources[index][0]); return; }
    for (const hit of result.value) {
      const checked = discoveryCandidate.safeParse(hit);
      if (!checked.success) continue;
      const key = catalogKey(checked.data);
      if (!candidates.has(key)) candidates.set(key, checked.data);
    }
  });
  return { candidates: [...candidates.values()], references, unavailable };
}

let trendingCache: { expires: number; result: Awaited<ReturnType<typeof searchCatalog>> } | undefined;
export async function trendingCatalog() {
  if (trendingCache && trendingCache.expires > Date.now()) return trendingCache.result;
  const result = await searchCatalog('', 'all');
  if (result.candidates.length) trendingCache = { expires: Date.now() + 5 * 60_000, result };
  return result;
}

export async function verifyPackage(spec: z.infer<typeof definition>) {
  if (spec.transport !== 'stdio') return;
  const npm = spec.command === 'npx' && spec.args[0] === '-y';
  const uvx = spec.command === 'uvx';
  const ref = npm ? spec.args[1]?.match(/^(.+)@([^@]+)$/) : uvx ? spec.args[0]?.match(/^(.+)==([^=]+)$/) : undefined;
  if (!ref || !packageNames[npm ? 'npm' : 'pypi'].test(ref[1])) throw Error('无法核验注册表包');
  const [, name, version] = ref;
  const url = npm ? `https://registry.npmjs.org/${encodeURIComponent(name)}/${encodeURIComponent(version)}` : `https://pypi.org/pypi/${encodeURIComponent(name)}/${encodeURIComponent(version)}/json`;
  await (await request(url, AbortSignal.timeout(10_000))).body?.cancel();
}
