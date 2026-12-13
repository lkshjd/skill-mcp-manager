import { join, resolve } from 'node:path';
import { lstat, readFile, realpath, writeFile } from 'node:fs/promises';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { parseEnv } from 'node:util';
import matter from 'gray-matter';
import { z } from 'zod';
import { decode, defaults, encode, object, parseConfig, patchConfig, type Edit, type Obj } from './adapters.js';
import { asset, definition, id, mcp, newAssetMetadata, type Adapter, type Definition, type Mcp, type State } from './schema.js';
import { capture, data, digest, dirs, file, fingerprint, json, missing, notes, Store, type Change, type Entry } from './storage.js';

const ref = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
const sensitive = /token|api[-_]?key|secret|password|credential|authorization|cookie|bearer/i;

export function render<T extends Definition>(value: T, secrets: Record<string, string>): T {
  const substitute = (item: unknown): unknown => {
    if (typeof item === 'string') return item.replace(ref, (_, key: string) => {
      const result = secrets[key] ?? process.env[key];
      if (result === undefined) throw Error('缺少环境变量 ' + key);
      return result;
    });
    if (Array.isArray(item)) return item.map(substitute);
    if (item && typeof item === 'object') return Object.fromEntries(Object.entries(item).map(([key, val]) => [key, substitute(val)]));
    return item;
  };
  return definition.parse(substitute(value)) as T;
}

export function secretNames(text: string) {
  return [...new Set([...text.matchAll(ref)].map(match => match[1]))].sort();
}

export async function vault(store: Store) {
  const text = await notes(store.secrets) ?? '';
  return readSecrets(store, text);
}

async function readSecrets(store: Store, text: string) {
  const marker = '# smm-encrypted-v1\n';
  if (!text.startsWith(marker)) return parseEnv(text) as Record<string, string>;
  const key = await readFile(join(store.private, 'vault.key'));
  const blob = Buffer.from(text.slice(marker.length).trim(), 'base64');
  const cipher = createDecipheriv('aes-256-gcm', key, blob.subarray(0, 12));
  cipher.setAuthTag(blob.subarray(12, 28));
  return JSON.parse(Buffer.concat([cipher.update(blob.subarray(28)), cipher.final()]).toString('utf8')) as Record<string, string>;
}

export async function secretFile(store: Store, values: Record<string, string>) {
  const path = join(store.private, 'vault.key');
  const key = await readFile(path).catch(async error => {
    if (error.code !== 'ENOENT') throw error;
    const next = randomBytes(32);
    await writeFile(path, next, { mode: 0o600, flag: 'wx' });
    return next;
  });
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  const body = Buffer.concat([cipher.update(JSON.stringify(values), 'utf8'), cipher.final()]);
  return '# smm-encrypted-v1\n' + Buffer.concat([nonce, cipher.getAuthTag(), body]).toString('base64') + '\n';
}

function redact(config: Definition, name: string, values: Record<string, string>): Definition {
  const hide = (field: string, value: string) => {
    if (!value || /^(?:(?:Bearer|Basic) )?\$\{[A-Za-z_]\w*\}$/i.test(value)) return value;
    const key = 'SMM_' + (name + '_' + field).replace(/\W/g, '_').toUpperCase() + '_' + digest(value).slice(0, 8).toUpperCase();
    values[key] = value;
    return '$' + '{' + key + '}';
  };
  const map = (fields: Record<string, string>, prefix: string) => Object.fromEntries(Object.entries(fields)
    .map(([key, value]) => [key, hide(prefix + key, value)]));
  if (config.transport === 'stdio') {
    return { ...config, env: map(config.env, 'ENV_'), args: config.args.map((arg, index) =>
      sensitive.test(config.args[index - 1] ?? '') || sensitive.test(arg) || /https?:\/\/.+[?@]/i.test(arg)
        ? hide('ARG_' + index, arg) : arg) };
  }
  const url = config.url.includes('?') || /^https?:\/\/[^/]+@/i.test(config.url) ? hide('URL', config.url) : config.url;
  return { ...config, url, headers: map(config.headers, 'HEADER_') };
}

async function readSkillFile(directory: string) {
  const path = join(directory, 'SKILL.md');
  const stat = await lstat(path);
  if (!stat.isFile() || stat.size > 2 * 1024 * 1024) throw Error('SKILL.md 必须为小于 2 MB 的普通文件');
  return readFile(path, 'utf8');
}

export async function skillContent(store: Store, key: string) {
  id.parse(key);
  const skill = (await store.state()).skills.find(item => item.id === key);
  if (!skill) throw Error('未找到该 Skill，请刷新资产列表');
  try {
    return await readSkillFile(join(store.skills, skill.id));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') throw Error('资产库中找不到 SKILL.md，请检查 Skill 目录');
    if (code === 'EACCES' || code === 'EPERM') throw Error('没有权限读取 SKILL.md');
    throw error;
  }
}

export async function skillMeta(directory: string, key: string) {
  const body = await readSkillFile(directory);
  const firstLine = body.replace(/^\uFEFF/, '').split(/\r?\n/, 1)[0];
  if (firstLine.startsWith('---') && firstLine !== '---') throw Error('SKILL.md 仅支持 YAML Frontmatter');
  const { data, content } = matter(body, { language: 'yaml' });
  return { id: key, name: typeof data.name === 'string' ? data.name : key,
    markdown: body, description: typeof data.description === 'string' ? data.description : content.trim().slice(0, 300), body: content };
}

async function configFile(store: Store, adapter: Adapter) {
  const path = store.path(adapter.config);
  const before = await capture(path);
  if (!['missing', 'file'].includes(before.kind)) throw Error('配置文件必须是普通文件：' + path);
  const source = data(before) ?? '';
  const parsed = parseConfig(adapter.format, source);
  return { path, before, source, parsed, entries: object(parsed[adapter.key] ?? {}) };
}

function codexSkills(parsed: Obj) {
  return z.array(z.record(z.string(), z.unknown())).parse(object(parsed.skills ?? {}).config ?? []);
}

function codexPath(path: unknown) {
  if (typeof path !== 'string') return '';
  const normalized = resolve(path).replaceAll('\\', '/');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

const gatewayName = 'smm-gateway';
const gatewayPort = z.number().int().min(1024).max(65535);
const gatewaySchema = z.object({ port: gatewayPort.optional(), configFingerprint: z.string().optional(), owned: z.record(id, z.string()) });

export async function gatewayState(store: Store) {
  return gatewaySchema.parse(JSON.parse(await notes(store.gatewaySettings) ?? '{"owned":{}}'));
}

export async function gatewayMode(store: Store, port?: number) {
  if (port !== undefined) gatewayPort.parse(port);
  return store.locked(async () => {
    const state = await store.state();
    const plan = await syncPlan(store, state, undefined, [], { port });
    return { changes: preview(plan), snapshot: await store.commit('切换 MCP 连接模式', [...plan, ...await store.registryChanges(state)]) };
  });
}

async function statIfPresent(path: string) {
  return lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
}

// Stage legacy moves alongside the requested operation. Reads and previews must never commit them.
async function legacyPlan(store: Store, state: State, only?: string) {
  const changes: Change[] = [];
  const migrated = new Set<string>();
  for (const item of state.skills) {
    if (only && item.id !== only) continue;
    const legacy = join(store.sharedSkills, item.id);
    const stat = await statIfPresent(legacy);
    if (!stat) continue;
    const canonical = join(store.skills, item.id);
    const current = await statIfPresent(canonical);
    if (current && !stat.isSymbolicLink()) continue;
    const previous = await capture(legacy);
    if (!current) {
      const source = previous.kind === 'link' ? await capture(await realpath(legacy)) : previous;
      if (source.kind !== 'tree') continue;
      await skillMeta(legacy, item.id);
      changes.push({ path: canonical, before: missing, after: source });
      // External links and their targets belong to the user, not this migration.
      if (previous.kind === 'tree') changes.push({ path: legacy, before: previous, after: missing });
    } else if (pointsTo(previous, canonical)) {
      changes.push({ path: legacy, before: previous, after: missing });
    } else continue;
    // A shared-path fingerprint cannot authorize replacing an independent client directory.
    delete item.owned.antigravity;
    delete item.owned.codex;
    migrated.add(keyOf('skill', item.id));
  }
  return { changes, migrated };
}

function pointsTo(entry: Entry, target: string) {
  return entry.kind === 'link' && fingerprint(entry) === fingerprint({ kind: 'link', target });
}

function setEnabled(item: { enabled: string[] }, agent: string, enabled: boolean) {
  if (enabled === item.enabled.includes(agent)) return;
  if (enabled) item.enabled.push(agent);
  else item.enabled = item.enabled.filter(value => value !== agent);
}

function sameDefinition(left: Definition, right: Definition, values: Record<string, string>) {
  if (digest(left) === digest(right)) return true;
  try { return digest(render(left, values)) === digest(render(right, values)); }
  catch { return false; }
}

function clientDefinition(item: Mcp, agent: string) {
  return Object.hasOwn(item.overrides, agent) ? item.overrides[agent] : item.definition;
}

function adoptEntry(record: Mcp, agent: Adapter, value: unknown, secured: Definition, values: Record<string, string>) {
  const current = clientDefinition(record, agent.id);
  if (!sameDefinition(current, secured, values)) {
    if (sameDefinition(record.definition, secured, values)) delete record.overrides[agent.id];
    else record.overrides[agent.id] = secured;
    delete record.health;
  }
  delete record.suspended[agent.id];
  record.owned[agent.id] = digest(value);
  setEnabled(record, agent.id, object(value).enabled !== false);
}

function difference(record: Mcp, agent: Adapter, entry: unknown, values: Record<string, string>) {
  const expected = clientDefinition(record, agent.id);
  const local = decode(agent, entry);
  let baseline: Definition;
  try { baseline = render(expected, values); } catch { baseline = expected; }
  const fields = Object.keys({ ...baseline, ...local }).filter(key =>
    digest([object(baseline)[key]]) !== digest([object(local)[key]]));
  const enabled = object(entry).enabled !== false;
  if (enabled !== record.enabled.includes(agent.id)) fields.push('enabled');
  return { name: record.id, agent: agent.id, label: agent.label, enabled, fields,
    managed: !!(record.owned[agent.id] || record.suspended[agent.id]), version: digest([record, agent.id, entry]) };
}

// Compare only registered names. Never send arguments, credentials or native entries to the UI.
export async function clientDifferences(store: Store, state: State, agents: Adapter[], values: Record<string, string>) {
  const differences: ReturnType<typeof difference>[] = [];
  for (const agent of agents) {
    const config = await configFile(store, agent).catch(() => undefined);
    if (!config) continue; // Scan reports unreadable files; never infer removal from a parse error.
    for (const record of state.mcps) {
      if (!Object.hasOwn(config.entries, record.id)) continue;
      const entry = config.entries[record.id];
      if (record.owned[agent.id] === digest(entry)) continue;
      try { differences.push(difference(record, agent, entry, values)); }
      catch { /* Unsupported entries remain protected by the sync guard. */ }
    }
  }
  return differences;
}

export async function adoptClient(store: Store, name: string, agentId: string, version: string) {
  return store.locked(async () => {
    if ((await gatewayState(store)).port !== undefined) throw Error('请先切回原生模式');
    const state = await store.state();
    const record = state.mcps.find(item => item.id === name);
    const agent = (await store.adapters()).find(item => item.id === agentId);
    if (!record || !agent) throw Error('找不到资产或客户端');
    const { entries } = await configFile(store, agent);
    const entry = entries[name];
    const values = await vault(store);
    if (!entry || record.owned[agent.id] === digest(entry) || difference(record, agent, entry, values).version !== version) throw Error('配置已变化，请刷新后重新确认');
    const before = digest(values);
    const secured = redact(decode(agent, entry), name, values);
    adoptEntry(record, agent, entry, secured, values);
    const changes = await store.registryChanges(state);
    if (before !== digest(values)) changes.push(await store.change(store.secrets, file(await secretFile(store, values))));
    return { snapshot: await store.commit(`采用 ${agent.label} 本机配置：${name}`, changes) };
  });
}

export async function scan(store: Store) {
  return store.locked(async () => {
    const state = await store.state();
    const { changes, migrated } = await legacyPlan(store, state);
    const warnings: string[] = [];
    const values = { ...await vault(store) };
    const oldVault = digest(values);
    const skills = new Map(state.skills.map(item => [item.id.toLowerCase(), item]));
    const mcps = new Map(state.mcps.map(item => [item.id, item]));
    const targets = await store.adapters();
    const missingSources = new Set(state.skills.filter(item => !migrated.has(keyOf('skill', item.id))).map(item => item.id));

    for (const item of [{ id: 'shared', label: '资产库', skills: '@skills' }, ...targets]) {
      const locations = [item.skills, ...('scanSkills' in item ? item.scanSkills ?? [] : [])];
      for (const location of new Set(locations)) {
        if (item.id !== 'shared' && location === '@skills') continue;
        const root = store.path(location);
        const entries = await dirs(root);
        if (item.id !== 'shared' && location === item.skills) {
          const present = new Set(entries.map(dir => dir.name.toLowerCase()));
          for (const record of skills.values()) {
            if (record.owned[item.id] && !present.has(record.id.toLowerCase())) {
              delete record.owned[item.id];
              setEnabled(record, item.id, false);
              warnings.push(`${item.label} 已在外部移除 Skill：${record.id}`);
            }
          }
        }
        for (const dir of entries) {
          const key = id.safeParse(dir.name);
          if (!key.success || (!dir.isDirectory() && !dir.isSymbolicLink())) continue;
          const local = join(root, dir.name);
          try {
            if (!await notes(join(local, 'SKILL.md'))) {
              if (location === item.skills && skills.get(dir.name.toLowerCase())?.owned[item.id]) {
                warnings.push(`${item.label} Skill 缺少 SKILL.md：${dir.name}`);
              }
              continue;
            }
            const mainId = skills.get(dir.name.toLowerCase())?.id ?? dir.name;
            const destination = join(store.skills, mainId);
            let record = skills.get(dir.name.toLowerCase());
            if (!record) {
              const { body: _body, markdown: _markdown, ...meta } = await skillMeta(local, mainId);
              record = asset.parse(meta);
              if (item.id !== 'shared') {
                const snapshot = await capture(await realpath(local));
                if (snapshot.kind !== 'tree') throw Error('Skill 不是目录');
                const change = await store.change(destination, snapshot);
                if (change.before.kind !== 'missing') throw Error('资产库存在同名目录');
                changes.push(change);
              }
              skills.set(dir.name.toLowerCase(), record);
            }
            if (item.id === 'shared') {
              missingSources.delete(mainId);
              continue;
            }
            if (location !== item.skills) continue;
            const observed = await capture(local);
            const unchanged = record.owned[item.id] === fingerprint(observed);
            if (unchanged && observed.kind === 'tree' && missingSources.has(mainId)) {
              const restore = await store.change(destination, observed);
              if (restore.before.kind === 'missing') {
                changes.push(restore);
                missingSources.delete(mainId);
                warnings.push(`已根据受管副本恢复 Skill 真源：${mainId}`);
              }
            }
            if (unchanged && (observed.kind !== 'link' || pointsTo(observed, destination))) continue;
            const canonical = changes.find(change => change.path === destination)?.after ?? await capture(await realpath(destination));
            const content = observed.kind === 'link' ? await capture(await realpath(local)) : observed;
            if (fingerprint(content) !== fingerprint(canonical)) {
              warnings.push(item.label + ' 同名 Skill 内容冲突：' + mainId);
              continue;
            }
            record.owned[item.id] = fingerprint(observed);
            setEnabled(record, item.id, true);
          } catch (error) {
            warnings.push(item.label + ' / ' + dir.name + '：' + (error as Error).message);
          }
        }
      }
    }

    for (const name of missingSources) warnings.push(`资产库缺少 Skill 真源：${name}`);
    const gateway = await gatewayState(store);
    // Defer removals until all clients have been checked, so conflicts do not depend on scan order.
    const removed: { agent: Adapter; record: State['mcps'][number] }[] = [];
    for (const agent of targets) {
      try {
        const config = await configFile(store, agent);
        if (gateway.owned[agent.id]) {
          const current = config.entries[gatewayName];
          if (!current || digest(current) !== gateway.owned[agent.id]) warnings.push(`${agent.label} 网关配置已在外部变动`);
        }
        for (const record of state.mcps) {
          if (record.owned[agent.id] && !Object.hasOwn(config.entries, record.id)) removed.push({ agent, record });
        }
        for (const [name, value] of Object.entries(config.entries)) {
          if (!id.safeParse(name).success || name === gatewayName && gateway.owned[agent.id]) continue;
          try {
            const candidate = decode(agent, value);
            const valuesForEntry = { ...values };
            const secured = redact(candidate, name, valuesForEntry);
            const record = mcps.get(name) ?? mcp.parse({ id: name, name, definition: secured });
            const owned = record.owned[agent.id];
            const observed = digest(value);
            if (owned === observed) continue;
            const current = clientDefinition(record, agent.id);
            if (!sameDefinition(current, secured, valuesForEntry)) {
              if (gateway.port !== undefined || record.suspended[agent.id] ||
                  (owned && (Object.keys(record.owned).length > 1 || Object.keys(record.suspended).length))) {
                warnings.push(`${agent.label} MCP 配置冲突：${name}，请核对客户端差异`);
                continue;
              }
              // Only a sole managed default can change the shared definition on rescan.
              if (owned && !Object.keys(record.overrides).length) {
                record.definition = secured;
                delete record.health;
              }
            }
            adoptEntry(record, agent, value, secured, valuesForEntry);
            if (digest(clientDefinition(record, agent.id)) === digest(secured)) Object.assign(values, valuesForEntry);
            if (record.overrides[agent.id]) warnings.push(`已独立保留 ${agent.label} 的 MCP 配置：${name}`);
            else if (owned) warnings.push(`已更新 ${agent.label} 在外部变动的 MCP：${name}`);
            mcps.set(name, record);
          } catch { warnings.push(agent.label + ' 无法识别 MCP：' + name); }
        }
      } catch (error) { warnings.push(agent.label + '：' + (error as Error).message); }
    }
    for (const { agent, record } of removed) {
      delete record.owned[agent.id];
      if (gateway.port === undefined) setEnabled(record, agent.id, false);
      warnings.push(`${agent.label} 已在外部移除 MCP：${record.id}`);
    }
    state.skills = [...skills.values()];
    state.mcps = [...mcps.values()];
    if (migrated.size) changes.push(...await syncPlan(store, state, { keys: migrated }, changes));
    if (!await notes(store.settings)) changes.push(await store.change(store.settings, file(json(defaults))));
    if (digest(values) !== oldVault) changes.push(await store.change(store.secrets, file(await secretFile(store, values))));
    const snapshot = await store.commit('扫描与收编', [...changes, ...await store.registryChanges(state)]);
    return { skills: state.skills.length, mcps: state.mcps.length, warnings, snapshot };
  });
}

export function keyOf(kind: 'skill' | 'mcp', id: string) { return kind + ':' + id; }

const managedMcpFields = new Set(['type', 'command', 'args', 'env', 'environment', 'cwd', 'enabled',
  'url', 'httpUrl', 'serverUrl', 'headers', 'http_headers', 'env_http_headers', 'bearer_token_env_var']);

type SyncScope = { keys: Set<string>; agent?: string; removing?: boolean };

export async function syncPlan(store: Store, state: State, only?: SyncScope, staged: Change[] = [], mode?: { port?: number }, previewOnly = false) {
  const changes: Change[] = [];
  const includeMcp = !only || [...only.keys].some(key => key.startsWith('mcp:'));
  const values = includeMcp ? await vault(store) : {};
  const gateway: z.infer<typeof gatewaySchema> = includeMcp ? await gatewayState(store) : { owned: {} };
  const port = mode ? mode.port : gateway.port;
  const agents = await store.adapters();
  if (port !== undefined && state.mcps.some(item => item.id === gatewayName)) throw Error('资产库已使用保留的网关名称 ' + gatewayName);
  const activeAgents = new Set(agents.map(agent => agent.id));
  if (mode && port !== gateway.port && (Object.keys(gateway.owned).some(agent => !activeAgents.has(agent)) ||
      state.mcps.some(item => item.enabled.some(agent => !activeAgents.has(agent))))) {
    throw Error('其他项目仍有启用的 MCP，请先在对应项目关闭后再切换网关模式');
  }
  const selected = (kind: 'skill' | 'mcp', id: string) =>
    mode ? kind === 'mcp' : !only || only.keys.has(keyOf(kind, id));
  for (const agent of agents) {
    if (only?.agent && only.agent !== agent.id) continue;
    const skills = state.skills.filter(item => selected('skill', item.id));
    const mcps = state.mcps.filter(item => selected('mcp', item.id));
    let codex: Awaited<ReturnType<typeof configFile>> | undefined;
    const edits: Edit[] = [];
    if (agent.direct && agent.style === 'codex' && skills.some(item => item.owned[agent.id])) {
      codex = await configFile(store, agent);
      const entries = codexSkills(codex.parsed);
      const next = [...entries];
      for (const item of skills.filter(item => item.owned[agent.id])) {
        const expected = item.owned[agent.id];
        const path = join(store.sharedSkills, item.id, 'SKILL.md');
        const index = next.findIndex(entry => codexPath(entry.path) === codexPath(path));
        const current = index < 0 ? undefined : next[index];
        const enabled = item.enabled.includes(agent.id);
        const managed = expected !== 'direct';
        if (current && (!managed || digest(current) !== expected)) throw Error('Codex Skill 开关已在工具外修改：' + item.id);
        if (enabled && current) next.splice(index, 1);
        if (enabled) delete item.owned[agent.id];
        else if (!current) {
          const disabled = { path, enabled: false };
          next.push(disabled);
          item.owned[agent.id] = digest(disabled);
        }
      }
      if (digest(next) !== digest(entries)) edits.push({ path: ['skills', 'config'], value: next });
    }
    if (!agent.direct) {
      for (const item of skills) {
        const enabled = item.enabled.includes(agent.id);
        const owned = item.owned[agent.id];
        if (!enabled && !owned) continue;
        const source = join(store.skills, item.id);
        const path = join(store.path(agent.skills), item.id);
        const before = await capture(path);
        const canonical = staged.find(change => change.path === source)?.after ?? await capture(source);
        if (!only?.removing && canonical.kind === 'tree' && !canonical.items.some(file => file.path === 'SKILL.md' && file.data !== undefined)) {
          throw Error('资产库缺少 SKILL.md，已停止同步：' + item.id);
        }
        const validOwned = pointsTo(before, source);
        if (before.kind !== 'missing' && !validOwned) {
          if (!only?.removing && canonical.kind === 'missing') throw Error('资产库找不到 Skill，请先扫描恢复：' + item.id);
          // A link fingerprint identifies its destination, not the content at that destination.
          const externalLink = before.kind === 'link';
          const content = externalLink ? await capture(await realpath(path)) : before;
          if ((externalLink || owned !== fingerprint(before)) && fingerprint(content) !== fingerprint(canonical)) {
            throw Error(agent.label + ' Skill 冲突：' + item.id);
          }
        }
        if (!enabled) {
          delete item.owned[agent.id];
          changes.push({ path, before, after: missing });
          continue;
        }
        if (canonical.kind !== 'tree' && canonical.kind !== 'link') throw Error('资产库找不到 Skill：' + item.id);
        const copy = process.env.SMM_SKILL_COPY === '1';
        if (validOwned && !copy) {
          item.owned[agent.id] = fingerprint(before);
          continue;
        }
        const after: Entry = copy
          ? canonical.kind === 'link' ? await capture(await realpath(source)) : canonical
          : { kind: 'link', target: source };
        if (copy && after.kind !== 'tree') throw Error('Skill 真源必须指向目录：' + item.id);
        item.owned[agent.id] = fingerprint(after);
        changes.push({ path, before, after });
      }
    }
    const actionable = mcps.filter(item => item.enabled.includes(agent.id) || item.owned[agent.id]);
    const gatewayOwned = gateway.owned[agent.id];
    const wantsGateway = port !== undefined && state.mcps.some(item => item.enabled.includes(agent.id));
    if (!actionable.length && !edits.length && !gatewayOwned && !wantsGateway) continue;
    const config = codex ?? await configFile(store, agent);
    if (gatewayOwned || wantsGateway) {
      const existing = config.entries[gatewayName];
      if (Object.hasOwn(config.entries, gatewayName) && digest(existing) !== gatewayOwned) throw Error(agent.label + ' 网关配置冲突');
      if (wantsGateway) {
        const value = encode(agent, { transport: 'http', url: `http://127.0.0.1:${port}/mcp?tags=smm-${agent.id.toLowerCase()}`, headers: {} });
        gateway.owned[agent.id] = digest(value);
        if (existing === undefined || digest(existing) !== gateway.owned[agent.id]) edits.push({ path: [agent.key, gatewayName], value });
      } else {
        delete gateway.owned[agent.id];
        if (existing !== undefined) edits.push({ path: [agent.key, gatewayName], value: undefined });
      }
    }
    for (const item of actionable) {
      const exists = Object.hasOwn(config.entries, item.id);
      const existing = exists ? config.entries[item.id] : undefined;
      const enabled = item.enabled.includes(agent.id);
      if (exists && item.owned[agent.id] !== digest(existing)) throw Error(`${agent.label} MCP 冲突：${item.id}，请刷新并核对客户端差异，或重新扫描本机`);
      // A disabled native entry still carries user settings. Leave it alone unless uninstalling.
      if (!enabled && exists && object(existing).enabled === false && !only?.removing) continue;
      if (!enabled || port !== undefined) {
        if (exists && !only?.removing && !previewOnly) {
          item.suspended[agent.id] = await secretFile(store, { entry: JSON.stringify(existing) });
        }
        delete item.owned[agent.id];
        if (exists) edits.push({ path: [agent.key, item.id], value: undefined });
        continue;
      }
      const saved = item.suspended[agent.id];
      let native = exists ? object(existing) : undefined;
      if (!native && saved) {
        try { native = object(JSON.parse((await readSecrets(store, saved)).entry)); }
        catch { throw Error(`无法解密 ${agent.label} 的 ${item.id} 原生配置，请检查 vault.key`); }
      }
      const desired = clientDefinition(item, agent.id);
      delete item.suspended[agent.id];
      let value: Obj;
      if (native && sameDefinition(decode(agent, native), desired, values)) {
        if (exists && native.enabled !== false) continue;
        value = native.enabled === false ? { ...native, enabled: true } : native;
        if (exists) {
          item.owned[agent.id] = digest(value);
          edits.push({ path: [agent.key, item.id, 'enabled'], value: true });
          continue;
        }
      } else {
        value = encode(agent, render(desired, values));
        for (const [key, field] of Object.entries(native ?? {})) {
          if (!managedMcpFields.has(key) && !Object.hasOwn(value, key)) value[key] = field;
        }
      }
      item.owned[agent.id] = digest(value);
      edits.push({ path: [agent.key, item.id], value });
    }
    if (edits.length) {
      const modified = patchConfig(agent.format, config.source, edits);
      changes.push({ path: config.path, before: config.before, after: file(modified, config.before.kind === 'file' ? config.before.mode : undefined) });
    }
  }
  if (port !== undefined || gateway.port !== undefined || mode) {
    const backends: Record<string, Obj> = Object.create(null);
    const reserved = new Set(state.mcps.map(item => item.id));
    for (const item of port === undefined ? [] : state.mcps) {
      const groups = new Map<string, { config: Definition; tags: Set<string>; custom: boolean }>();
      for (const agent of item.enabled) {
        const config = render(clientDefinition(item, agent), values);
        const key = digest(config);
        const group = groups.get(key) ?? { config, tags: new Set<string>(), custom: true };
        group.tags.add('smm-' + agent.toLowerCase());
        if (!item.overrides[agent]) group.custom = false;
        groups.set(key, group);
      }
      for (const { config, tags, custom } of groups.values()) {
        let name = item.id;
        if (custom) {
          name += '--' + [...tags].sort()[0];
          while (reserved.has(name)) name += '-';
          reserved.add(name);
        }
        const { transport, ...fields } = config;
        backends[name] = { type: transport, ...fields, tags: [...tags].sort() };
      }
    }
    const backendChange = await store.change(store.gatewayConfig, file(json({ mcpServers: backends })));
    const previous = fingerprint(backendChange.before);
    const configFingerprint = fingerprint(backendChange.after);
    if (previous !== configFingerprint && backendChange.before.kind !== 'missing' &&
        (gateway.configFingerprint ? previous !== gateway.configFingerprint :
          gateway.port === undefined && previous !== fingerprint(file(json({ mcpServers: {} }))))) {
      throw Error('网关后端配置冲突，请检查外部修改：' + store.gatewayConfig);
    }
    changes.unshift(backendChange);
    changes.push(await store.change(store.gatewaySettings, file(json({ port, owned: gateway.owned, configFingerprint }))));
  }
  return changes.filter(change => fingerprint(change.before) !== fingerprint(change.after));
}

export function preview(changes: Change[]) {
  return changes.map(({ path, before, after }) => ({ path, change: before.kind === 'missing' ? 'add' : after.kind === 'missing' ? 'remove' : 'update' }));
}

export async function sync(store: Store, check = false, expectedPlan?: string) {
  const action = async () => {
    const state = await store.state();
    const { changes } = await legacyPlan(store, state);
    const plan = [...changes, ...await syncPlan(store, state, undefined, changes, undefined, check)];
    const planId = digest(plan.map(change => [change.path, fingerprint(change.before), fingerprint(change.after)]));
    if (expectedPlan !== undefined && expectedPlan !== planId) throw Error('同步内容已变动，请重新预览后再应用');
    return { changes: preview(plan), planId, snapshot: check ? null : await store.commit('同步资产', [...plan, ...await store.registryChanges(state)]) };
  };
  return check ? action() : store.locked(action);
}

export async function toggle(store: Store, kind: 'skill' | 'mcp', name: string, agentId: string, enabled: boolean) {
  return store.locked(async () => {
    const state = await store.state();
    const item = (kind === 'skill' ? state.skills : state.mcps).find(item => item.id === name);
    const agent = (await store.adapters()).find(item => item.id === agentId || item.alias === agentId);
    if (!item || !agent) throw Error('找不到资产或 Agent');
    if (kind === 'skill' && agent.direct) {
      if (agent.style !== 'codex') throw Error(agent.label + ' 直接读取共享 Skill，无法逐条关闭');
      item.owned[agent.id] ??= 'direct';
    }
    const { changes } = kind === 'skill' ? await legacyPlan(store, state, name) : { changes: [] };
    setEnabled(item, agent.id, enabled);
    const scope = { keys: new Set([keyOf(kind, name)]), agent: changes.length ? undefined : agent.id };
    const plan = [...changes, ...await syncPlan(store, state, scope, changes)];
    return { changes: preview(plan), snapshot: await store.commit((enabled ? '开启 ' : '关闭 ') + name + ' / ' + agent.label, [...plan, ...await store.registryChanges(state)]) };
  });
}

export async function profile(store: Store, name: string, save = false) {
  return store.locked(async () => {
    id.parse(name);
    const state = await store.state();
    const agents = await store.adapters();
    const codex = agents.filter(agent => agent.direct && agent.style === 'codex');
    const matrix = Object.fromEntries([
      ...state.skills.map(item => [keyOf('skill', item.id), [...new Set([
        ...item.enabled, ...codex.filter(agent => !item.owned[agent.id]).map(agent => agent.id),
      ])]]),
      ...state.mcps.map(item => [keyOf('mcp', item.id), item.enabled]),
    ]);
    if (save) {
      state.profiles = [...state.profiles.filter(item => item.name !== name), { name, matrix }];
      return store.commit('保存场景 ' + name, await store.registryChanges(state));
    }
    const chosen = state.profiles.find(item => item.name === name);
    if (!chosen) throw Error('场景不存在');
    const active = new Set(agents.map(agent => agent.id));
    for (const [kind, items] of [['skill', state.skills], ['mcp', state.mcps]] as const) {
      for (const item of items) {
        const target = chosen.matrix[keyOf(kind, item.id)] ?? [];
        item.enabled = [...item.enabled.filter(agent => !active.has(agent)), ...target.filter(agent => active.has(agent))];
        if (kind === 'skill') {
          for (const agent of codex) if (!target.includes(agent.id)) item.owned[agent.id] ??= 'direct';
        }
      }
    }
    const { changes } = await legacyPlan(store, state);
    const plan = [...changes, ...await syncPlan(store, state, undefined, changes)];
    return store.commit('切换场景 ' + name, [...plan, ...await store.registryChanges(state)]);
  });
}

export function installMcp(state: State, name: string, config: unknown, values: Record<string, string>, metadata: { name?: string; source?: string; summary?: string } = {}) {
  id.parse(name);
  if (state.mcps.some(item => item.id.toLowerCase() === name.toLowerCase())) throw Error('MCP 已存在：' + name);
  const normalized = definition.parse(config);
  state.mcps.push(mcp.parse({ id: name, ...newAssetMetadata(metadata.summary), name: metadata.name ?? name,
    source: metadata.source, definition: redact(normalized, name, values) }));
}

export async function updateSecret(store: Store, key: string, value: string) {
  return store.locked(async () => {
    const values = await vault(store);
    const safe = z.string().regex(/^[A-Za-z_]\w*$/).parse(key);
    const next = Object.fromEntries([...Object.entries(values), [safe, value]]);
    const changes = [await store.change(store.secrets, file(await secretFile(store, next)))];
    if (values[safe] !== value) {
      const state = await store.state();
      const affected = state.mcps.filter(item => item.health && secretNames(json(item.definition)).includes(safe));
      for (const item of affected) delete item.health;
      if (affected.length) changes.push(...await store.registryChanges(state));
    }
    return store.commit('更新凭据 ' + safe, changes);
  });
}

// Build one combined plan so every client config (and gateway) is patched exactly once.
export async function removalPlan(store: Store, state: State, keys: Set<string>) {
  const agents = await store.adapters();
  const active = new Set(agents.map(agent => agent.id));
  const skills = state.skills.filter(item => keys.has(keyOf('skill', item.id)));
  const mcps = state.mcps.filter(item => keys.has(keyOf('mcp', item.id)));
  if (!keys.size || skills.length + mcps.length !== keys.size) throw Error('卸载目标不存在或已过期');
  for (const item of [...skills, ...mcps]) {
    if ([...item.enabled, ...Object.keys(item.owned)].some(agent => !active.has(agent))) {
      throw Error(`请在包含所有关联客户端的原项目中卸载：${item.id}`);
    }
    item.enabled = [];
  }
  const changes: Change[] = [];
  for (const item of skills) {
    const canonical = await store.change(join(store.skills, item.id), missing);
    const legacyPath = join(store.sharedSkills, item.id);
    const stat = await statIfPresent(legacyPath);
    if (stat && canonical.before.kind === 'missing') throw Error('请先扫描迁移旧版 Skill：' + item.id);
    if (stat?.isSymbolicLink()) {
      const legacy = await capture(legacyPath);
      if (pointsTo(legacy, canonical.path)) changes.push({ path: legacyPath, before: legacy, after: missing });
    }
    item.enabled = agents.filter(agent => agent.direct && agent.style === 'codex' && item.owned[agent.id]).map(agent => agent.id);
    changes.push(canonical);
  }
  changes.unshift(...await syncPlan(store, state, { keys, removing: true }));
  state.skills = state.skills.filter(item => !keys.has(keyOf('skill', item.id)));
  state.mcps = state.mcps.filter(item => !keys.has(keyOf('mcp', item.id)));
  for (const profile of state.profiles) for (const key of keys) delete profile.matrix[key];
  return changes;
}

export async function removeAsset(store: Store, kind: 'skill' | 'mcp', name: string) {
  id.parse(name);
  return store.locked(async () => {
    const state = await store.state();
    const item = (kind === 'skill' ? state.skills : state.mcps).find(item => item.id === name);
    if (!item) throw Error('找不到资产：' + name);
    const changes = await removalPlan(store, state, new Set([keyOf(kind, name)]));
    const label = (kind === 'skill' ? '卸载 Skill ' : '卸载 MCP ') + item.name;
    const snapshot = await store.commit(label, [...changes, ...await store.registryChanges(state)]);
    return { changes: preview(changes), snapshot };
  });
}
