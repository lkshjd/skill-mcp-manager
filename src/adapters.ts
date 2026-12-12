import { parse as parseToml } from 'smol-toml';
import { patchToml } from './toml.js';
import { applyEdits, modify, parse as parseJson, type ParseError } from 'jsonc-parser';
import { isDeepStrictEqual } from 'node:util';
import { platform } from 'node:os';
import { type Adapter, type Definition, definition } from './schema.js';

// Global and project mappings follow rulesync and the clients' native config conventions.
export const defaults: Adapter[] = [
  { id: 'claude', label: 'Claude', skills: '~/.claude/skills', config: '~/.claude.json', format: 'jsonc', style: 'claude', key: 'mcpServers' },
  { id: 'codex', label: 'Codex', skills: '~/.codex/skills', scanSkills: ['@shared-skills'], config: '~/.codex/config.toml', format: 'toml', style: 'codex', key: 'mcp_servers' },
  { id: 'cursor', label: 'Cursor', skills: '~/.cursor/skills', config: '~/.cursor/mcp.json', format: 'jsonc', style: 'standard', key: 'mcpServers' },
  { id: 'gemini', label: 'Gemini', skills: '~/.gemini/skills', config: '~/.gemini/settings.json', format: 'jsonc', style: 'gemini', key: 'mcpServers' },
  { id: 'antigravity', label: 'Antigravity', skills: '~/.gemini/config/skills', scanSkills: ['@shared-skills', '~/.gemini/antigravity/skills'], config: '~/.gemini/config/mcp_config.json', format: 'jsonc', style: 'gemini', key: 'mcpServers' },
  { id: 'windsurf', label: 'Windsurf', skills: '~/.codeium/windsurf/skills', config: '~/.codeium/windsurf/mcp_config.json', format: 'jsonc', style: 'standard', key: 'mcpServers' },
  { id: 'opencode', label: 'OpenCode', skills: '~/.config/opencode/skills', scanSkills: ['~/.opencode/skills'], config: '~/.config/opencode/opencode.json', format: 'jsonc', style: 'opencode', key: 'mcp' },
  { id: 'claude-project', label: 'Claude 项目', skills: '.claude/skills', config: '.mcp.json', format: 'jsonc', style: 'claude', key: 'mcpServers', project: true },
  { id: 'cursor-project', label: 'Cursor 项目', skills: '.cursor/skills', config: '.cursor/mcp.json', format: 'jsonc', style: 'standard', key: 'mcpServers', project: true },
];

export type Obj = Record<string, unknown>;

export function object(value: unknown): Obj {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('预期为配置对象');
  return value as Obj;
}

export function parseConfig(format: Adapter['format'], source: string): Obj {
  if (!source.trim()) return {};
  if (format === 'toml') return normalize(parseToml(source)) as Obj;
  const errors: ParseError[] = [];
  const result = parseJson(source.replace(/^\uFEFF/, ''), errors, { allowTrailingComma: true, allowEmptyContent: true });
  if (errors.length) throw Error('JSONC 配置无效，位置 ' + errors[0].offset);
  return object(result ?? {});
}

function normalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalize);
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === null) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, normalize(item)]));
  }
  return value;
}

export type Edit = { path: string[]; value: unknown };

export function patchConfig(format: Adapter['format'], source: string, edits: Edit[]): string {
  if (!edits.length) return source;
  const previous = parseConfig(format, source);
  const expected = parseConfig(format, source);
  for (const { path, value } of edits) {
    let at = expected;
    for (const key of path.slice(0, -1)) {
      if (!Object.hasOwn(at, key)) at[key] = {};
      at = object(at[key]);
    }
    if (value === undefined) delete at[path.at(-1)!];
    else at[path.at(-1)!] = value;
  }
  let result: string;
  if (format === 'jsonc') {
    const bom = source.startsWith('\uFEFF') ? '\uFEFF' : '';
    result = source.slice(bom.length);
    for (const { path, value } of edits) {
      if (!result.trim()) result = '{}';
      result = applyEdits(result, modify(result, path, value, {
        formattingOptions: { insertSpaces: true, tabSize: 2, eol: source.includes('\r\n') ? '\r\n' : '\n' },
      }));
    }
    result = bom + result;
  } else {
    result = patchToml(source, edits, previous);
  }
  if (!isDeepStrictEqual(parseConfig(format, result), expected)) {
    const actual = parseConfig(format, result);
    if (format === 'toml') {
      for (const { path } of edits) {
        if (path[0] === 'skills' && Array.isArray(object(expected.skills ?? {}).config) &&
          (object(expected.skills).config as unknown[]).length === 0 && !object(actual.skills ?? {}).config) {
          delete object(expected.skills).config;
        }
        for (const key of ['mcp_servers', 'skills']) {
          if (!actual[key] && expected[key] && Object.keys(object(expected[key])).length === 0) delete expected[key];
        }
      }
    }
    if (!isDeepStrictEqual(parseConfig(format, result), expected)) throw Error('配置编辑校验失败');
  }
  return result;
}

export function decode(adapter: Adapter, value: unknown): Definition {
  const raw = object(value);
  const command = Array.isArray(raw.command) ? raw.command[0] : raw.command;
  if (command) {
    return definition.parse({ transport: 'stdio', command,
      args: Array.isArray(raw.command) ? raw.command.slice(1) : raw.args,
      env: raw.env ?? raw.environment, cwd: raw.cwd });
  }
  return definition.parse({
    transport: raw.type === 'sse' || (adapter.style === 'gemini' && !raw.httpUrl && !raw.serverUrl) ? 'sse' : 'http',
    url: raw.httpUrl ?? raw.serverUrl ?? raw.url,
    headers: { ...object(raw.headers ?? raw.http_headers ?? {}),
      ...Object.fromEntries(Object.entries(object(raw.env_http_headers ?? {})).map(([key, env]) => [key, '$' + '{' + env + '}'])),
      ...(typeof raw.bearer_token_env_var === 'string' ? { Authorization: 'Bearer $' + '{' + raw.bearer_token_env_var + '}' } : {}),
    },
  });
}

export function encode(adapter: Adapter, config: Definition): Obj {
  const { style } = adapter;
  if (config.transport === 'stdio') {
    const { command, args, env, cwd } = config;
    if (style === 'opencode') {
      if (cwd) throw Error('OpenCode 无法表示 MCP 工作目录');
      return { type: 'local', command: [command, ...args], environment: env, enabled: true };
    }
    if (cwd && !['codex', 'gemini'].includes(style)) throw Error(adapter.label + ' 无法表示 MCP 工作目录');
    return { ...(style === 'claude' ? { type: 'stdio' } : {}), command, args,
      ...(Object.keys(env).length ? { env } : {}), ...(cwd ? { cwd } : {}) };
  }
  const { url, headers, transport } = config;
  if (transport === 'sse' && style === 'codex') throw Error('Codex 仅支持 Streamable HTTP 远程 MCP');
  if (style === 'opencode') return { type: 'remote', url, headers, enabled: true };
  let location = style === 'gemini' && transport === 'http' ? 'httpUrl' : 'url';
  if (adapter.id === 'antigravity' && transport === 'http') location = 'serverUrl';
  if (platform() === 'win32' && adapter.id === 'windsurf') location = 'serverUrl';
  return { [location]: url,
    ...(style === 'claude' ? { type: transport } : {}),
    ...(Object.keys(headers).length ? { [style === 'codex' ? 'http_headers' : 'headers']: headers } : {}) };
}
