import { execFile } from 'node:child_process';
import { lstat, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { checkMcp, fetchPreview, forModel, probe } from './actions.js';
import { render, vault } from './core.js';
import { definition, id } from './schema.js';
import { notes, Store } from './storage.js';

const execFileAsync = promisify(execFile);

export type AgentToolName =
  | 'read_skill'
  | 'check_path'
  | 'probe_mcp'
  | 'web_search'
  | 'fetch_url'
  | 'preview_github_skill';

export type AgentToolSpec = {
  name: AgentToolName;
  description: string;
  parameters: Record<string, unknown>;
};

export function getAgentToolSpecs(webEnabled: boolean): AgentToolSpec[] {
  const localTools: AgentToolSpec[] = [
    {
      name: 'read_skill',
      description: '读取指定 Skill 的完整脱敏 Markdown 文档（只读）',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string', description: 'Skill ID（可带或不带 skill: 前缀）' } },
        required: ['id'],
        additionalProperties: false,
      },
    },
    {
      name: 'check_path',
      description: '只读检查本机文件路径、目录或命令行程序（如 node/npx/uvx）是否存在；若路径不存在会顺带列出父目录条目，帮助定位新版本号或正确路径',
      parameters: {
        type: 'object',
        properties: { target: { type: 'string', description: '绝对路径、~/ 路径或命令名' } },
        required: ['target'],
        additionalProperties: false,
      },
    },
    {
      name: 'probe_mcp',
      description: '对已有 MCP（传 name）或拟修复的新配置（传 config）执行真实 MCP 握手探测，返回可用工具列表或脱敏报错',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '已有 MCP 的 id（可选）' },
          config: { type: 'object', description: '拟验证的 MCP 定义对象（含 transport 等字段，可选）' },
        },
        additionalProperties: false,
      },
    },
  ];
  if (!webEnabled) return localTools;
  return [
    ...localTools,
    {
      name: 'web_search',
      description: '联网搜索未知 MCP、Skill、报错原因或官方文档（返回精简标题、链接与摘要）',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string', description: '搜索关键词' } },
        required: ['query'],
        additionalProperties: false,
      },
    },
    {
      name: 'fetch_url',
      description: '抓取公网网页、GitHub README 或 npm/PyPI 包文档，返回精简纯文本（用于核对安装命令与配置字段）',
      parameters: {
        type: 'object',
        properties: { url: { type: 'string', description: '公网 http(s) URL' } },
        required: ['url'],
        additionalProperties: false,
      },
    },
    {
      name: 'preview_github_skill',
      description: '预览 GitHub Skill 仓库并返回已验证的 40 位 commit 和子目录列表，供生成合法的 import_asset Skill 提案',
      parameters: {
        type: 'object',
        properties: { url: { type: 'string', description: 'GitHub 仓库 HTTPS URL' } },
        required: ['url'],
        additionalProperties: false,
      },
    },
  ];
}

function isPrivateHost(hostname: string) {
  const lower = hostname.toLowerCase();
  if (lower === 'localhost' || lower.endsWith('.local') || lower === '::1' || lower === '[::1]') return true;
  const ipv4 = lower.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (!ipv4) return false;
  const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
  return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function stripHtml(html: string) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

async function runCheckPath(rawTarget: string): Promise<string> {
  const input = rawTarget.trim();
  if (!input) return JSON.stringify({ exists: false, error: '路径为空' });
  const looksLikeCommand = !input.includes('/') && !input.includes('\\') && !input.startsWith('~') && !input.includes(':');
  if (looksLikeCommand) {
    try {
      const cmd = process.platform === 'win32' ? 'where.exe' : 'which';
      const { stdout } = await execFileAsync(cmd, [input], { timeout: 5000, windowsHide: true });
      const paths = stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean).slice(0, 5);
      return JSON.stringify({ kind: 'command', command: input, exists: paths.length > 0, resolved: paths });
    } catch {
      return JSON.stringify({ kind: 'command', command: input, exists: false });
    }
  }
  const expanded = input.startsWith('~/') ? resolve(homedir(), input.slice(2)) : isAbsolute(input) ? resolve(input) : resolve(input);
  try {
    const stat = await lstat(expanded);
    const kind = stat.isSymbolicLink() ? 'symlink' : stat.isDirectory() ? 'directory' : 'file';
    const entries = stat.isDirectory() ? (await readdir(expanded)).sort().slice(0, 40) : undefined;
    return JSON.stringify({ path: expanded, exists: true, kind, entries });
  } catch {
    const parent = dirname(expanded);
    const siblings = await readdir(parent).then(list => list.sort().slice(0, 40)).catch(() => undefined);
    return JSON.stringify({ path: expanded, exists: false, parent, parentEntries: siblings });
  }
}

async function runWebSearch(query: string, signal: AbortSignal): Promise<string> {
  const q = query.trim();
  if (!q) return JSON.stringify({ results: [] });
  const results: { title: string; url: string; snippet: string }[] = [];

  // 1. DuckDuckGo HTML search (no API key required)
  try {
    const res = await fetch('https://html.duckduckgo.com/html/?q=' + encodeURIComponent(q), {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; SkillMcpManager/0.2)' },
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    });
    if (res.ok) {
      const html = await res.text();
      const blocks = html.matchAll(/<a[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?(?:<a[^>]*class="result__snippet"[^>]*>([\s\S]*?)<\/a>|<div[^>]*class="result__snippet"[^>]*>([\s\S]*?)<\/div>)?/gi);
      for (const m of blocks) {
        let href = m[1];
        const uddg = href.match(/[?&]uddg=([^&]+)/);
        if (uddg?.[1]) {
          try { href = decodeURIComponent(uddg[1]); } catch { /* keep */ }
        }
        const title = stripHtml(m[2] ?? '').slice(0, 140);
        const snippet = stripHtml(m[3] ?? m[4] ?? '').slice(0, 260);
        if (title && /^https?:\/\//i.test(href)) {
          results.push({ title, url: href, snippet });
        }
        if (results.length >= 6) break;
      }
    }
  } catch { /* fallback to GitHub search */ }

  // 2. GitHub repositories search fallback/supplement (great for MCP & Skill lookups)
  if (results.length < 3) {
    try {
      const gh = await fetch('https://api.github.com/search/repositories?per_page=5&q=' + encodeURIComponent(q), {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'skill-mcp-manager' },
        signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      });
      if (gh.ok) {
        const data = await gh.json() as { items?: { full_name: string; html_url: string; description?: string; stargazers_count?: number }[] };
        for (const repo of data.items ?? []) {
          results.push({
            title: `${repo.full_name} (★${repo.stargazers_count ?? 0})`,
            url: repo.html_url,
            snippet: (repo.description ?? '').slice(0, 240),
          });
        }
      }
    } catch { /* ignore */ }
  }

  return JSON.stringify({ query: q, results: results.slice(0, 8) });
}

async function runFetchUrl(rawUrl: string, signal: AbortSignal): Promise<string> {
  const parsed = URL.parse(rawUrl.trim());
  if (!parsed || !['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    return JSON.stringify({ error: '仅支持公网 http(s) URL' });
  }
  if (isPrivateHost(parsed.hostname)) {
    return JSON.stringify({ error: '禁止访问本机或内网地址' });
  }
  const res = await fetch(parsed.toString(), {
    headers: { 'User-Agent': 'skill-mcp-manager/0.2', Accept: 'text/markdown, text/plain, application/json, text/html' },
    signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
  });
  const text = await res.text();
  if (!res.ok) return JSON.stringify({ status: res.status, error: text.slice(0, 300) });
  const contentType = res.headers.get('content-type') ?? '';
  const body = contentType.includes('text/html') ? stripHtml(text) : text;
  return JSON.stringify({ url: parsed.toString(), status: res.status, content: body.slice(0, 12_000) });
}

export type ToolContext = {
  store: Store;
  webEnabled: boolean;
  secrets: string[];
  previews: (Awaited<ReturnType<typeof fetchPreview>> | { url: string; error: string })[];
  signal: AbortSignal;
};

export async function executeAgentTool(name: string, args: Record<string, unknown>, ctx: ToolContext): Promise<string> {
  try {
    switch (name) {
      case 'read_skill': {
        const clean = String(args.id ?? '').replace(/^skill:/, '').trim();
        const parsed = id.safeParse(clean);
        if (!parsed.success) return '无效的 Skill ID';
        return (await notes(join(ctx.store.workspace, 'skills', parsed.data + '.md'))) ?? '未找到对应的 Skill 镜像文档';
      }
      case 'check_path': {
        const out = await runCheckPath(String(args.target ?? ''));
        return forModel(out, ctx.secrets);
      }
      case 'probe_mcp': {
        if (typeof args.name === 'string' && args.name.trim()) {
          const cleanName = args.name.replace(/^mcp:/, '').trim();
          const res = await checkMcp(ctx.store, cleanName);
          return forModel(JSON.stringify(res), ctx.secrets);
        }
        if (args.config && typeof args.config === 'object') {
          const parsedDef = definition.parse(args.config);
          const compiled = render(parsedDef, await vault(ctx.store));
          const tools = await probe(compiled);
          return JSON.stringify({ status: 'healthy', tools });
        }
        return JSON.stringify({ error: '请提供已有 MCP 的 name，或拟测试的 config 对象' });
      }
      case 'web_search': {
        if (!ctx.webEnabled) return JSON.stringify({ error: '当前已在 AI 设置中关闭联网搜索' });
        return forModel(await runWebSearch(String(args.query ?? ''), ctx.signal), ctx.secrets);
      }
      case 'fetch_url': {
        if (!ctx.webEnabled) return JSON.stringify({ error: '当前已在 AI 设置中关闭联网读取' });
        return forModel(await runFetchUrl(String(args.url ?? ''), ctx.signal), ctx.secrets);
      }
      case 'preview_github_skill': {
        if (!ctx.webEnabled) return JSON.stringify({ error: '当前已在 AI 设置中关闭联网拉取' });
        const preview = await fetchPreview(String(args.url ?? ''));
        ctx.previews.push(preview);
        return forModel(JSON.stringify(preview), ctx.secrets);
      }
      default:
        return JSON.stringify({ error: '未知工具：' + name });
    }
  } catch (error) {
    return JSON.stringify({ error: forModel((error as Error).message, ctx.secrets).slice(0, 500) });
  }
}
