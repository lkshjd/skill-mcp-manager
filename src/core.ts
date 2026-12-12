import { join, resolve } from 'node:path';
import { lstat, readFile, realpath, writeFile } from 'node:fs/promises';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { parseEnv } from 'node:util';
import matter from 'gray-matter';
import { z } from 'zod';
import { decode, defaults, encode, object, parseConfig, patchConfig, type Edit, type Obj } from './adapters.js';
import { asset, definition, id, mcp, newAssetMetadata, type Adapter, type Definition, type State } from './schema.js';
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

export async function skillMeta(directory: string, key: string) {
  const path = join(directory, 'SKILL.md');
  const stat = await lstat(path);
  if (!stat.isFile() || stat.size > 2 * 1024 * 1024) throw Error('SKILL.md 必须为小于 2 MB 的普通文件');
  const body = await readFile(path, 'utf8');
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
const gatewaySchema = z.object({ port: gatewayPort.optional(), owned: z.record(id, z.string()) });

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

export async function migrateLegacySkills(store: Store) {
  const state = await store.state();
  if (!state.skills.length) return;
  const pending: { id: string; legacy: string; canonical: string; kind: 'dir' | 'link' }[] = [];
  for (const item of state.skills) {
    const canonical = join(store.skills, item.id);
    const legacy = join(store.sharedSkills, item.id);
    const canonicalStat = await lstat(canonical).catch(() => undefined);
    const legacyStat = await lstat(legacy).catch(() => undefined);
    if (!canonicalStat && legacyStat?.isDirectory()) {
      pending.push({ id: item.id, legacy, canonical, kind: 'dir' });
    } else if (canonicalStat && legacyStat?.isSymbolicLink()) {
      const cap = await capture(legacy);
      if (cap.kind === 'link' && fingerprint(cap) === fingerprint({ kind: 'link', target: canonical })) {
        pending.push({ id: item.id, legacy, canonical, kind: 'link' });
      }
    }
  }
  if (!pending.length) return;
  await store.locked(async () => {
    const fresh = await store.state();
    const changes: Change[] = [];
    for (const { id: skillId, legacy, canonical, kind } of pending) {
      const record = fresh.skills.find(item => item.id === skillId);
      if (!record) continue;
      if (kind === 'dir') {
        if (await lstat(canonical).catch(() => undefined)) continue;
        const snapshot = await capture(legacy);
        if (snapshot.kind !== 'tree') continue;
        changes.push(await store.change(canonical, snapshot));
        changes.push({ path: legacy, before: snapshot, after: missing });
      } else {
        const before = await capture(legacy);
        if (before.kind !== 'link') continue;
        changes.push({ path: legacy, before, after: missing });
      }
      // Clear stale shared-dir ownership so Antigravity syncs cleanly into ~/.gemini/config/skills
      delete record.owned.antigravity;
      if (!record.enabled.includes('antigravity')) record.enabled.push('antigravity');
    }
    if (changes.length) {
      const agTargetChanges = await syncPlan(store, fresh, undefined, changes);
      const unique = new Map<string, Change>();
      for (const ch of [...changes, ...agTargetChanges]) unique.set(ch.path, ch);
      await store.commit('迁移 Skill 至各客户端独立目录（彻底隔离开关）', [...unique.values(), ...await store.registryChanges(fresh)]);
    }
  });
}

export async function scan(store: Store) {
  await migrateLegacySkills(store);
  return store.locked(async () => {
    const state = await store.state();
    const changes: Change[] = [];
    const warnings: string[] = [];
    const values = { ...await vault(store) };
    const oldVault = digest(values);
    const skills = new Map(state.skills.map(item => [item.id.toLowerCase(), item]));
    const mcps = new Map(state.mcps.map(item => [item.id, item]));
    const targets = await store.adapters();

    for (const item of [{ id: 'shared', label: '资产库', skills: '@skills' }, ...targets]) {
      const locations = [item.skills, ...('scanSkills' in item ? item.scanSkills ?? [] : [])];
      for (const location of new Set(locations)) {
        if (item.id !== 'shared' && location === '@skills') continue;
        const root = store.path(location);
        for (const dir of await dirs(root)) {
          const key = id.safeParse(dir.name);
          if (!key.success || (!dir.isDirectory() && !dir.isSymbolicLink())) continue;
          const local = join(root, dir.name);
          try {
            if (!await notes(join(local, 'SKILL.md'))) continue;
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
            if (item.id === 'shared') continue;
            if (location !== item.skills || record.owned[item.id]) continue;
            const observed = await capture(local);
            const canonical = changes.find(change => change.path === destination)?.after ?? await capture(await realpath(destination));
            const content = observed.kind === 'link' ? await capture(await realpath(local)) : observed;
            if (fingerprint(content) !== fingerprint(canonical)) {
              warnings.push(item.label + ' 同名 Skill 内容冲突：' + mainId);
              continue;
            }
            record.owned[item.id] = fingerprint(observed);
            if (!record.enabled.includes(item.id)) record.enabled.push(item.id);
          } catch (error) {
            warnings.push(item.label + ' / ' + dir.name + '：' + (error as Error).message);
          }
        }
      }
    }

    const gateway = await gatewayState(store);
    for (const agent of targets) {
      try {
        const config = await configFile(store, agent);
        for (const [name, value] of Object.entries(config.entries)) {
          if (!id.safeParse(name).success || name === gatewayName && gateway.owned[agent.id]) continue;
          try {
            const candidate = decode(agent, value);
            const valuesForEntry = { ...values };
            const secured = redact(candidate, name, valuesForEntry);
            const record = mcps.get(name) ?? mcp.parse({ id: name, name, definition: secured });
            if (record.owned[agent.id]) continue;
            if (digest(record.definition) !== digest(secured)) {
              warnings.push(agent.label + ' 同名 MCP 配置冲突：' + name);
              continue;
            }
            Object.assign(values, valuesForEntry);
            record.owned[agent.id] = digest(value);
            if (object(value).enabled !== false && !record.enabled.includes(agent.id)) record.enabled.push(agent.id);
            mcps.set(name, record);
          } catch { warnings.push(agent.label + ' 无法识别 MCP：' + name); }
        }
      } catch (error) { warnings.push(agent.label + '：' + (error as Error).message); }
    }
    state.skills = [...skills.values()];
    state.mcps = [...mcps.values()];
    if (!await notes(store.settings)) changes.push(await store.change(store.settings, file(json(defaults))));
    if (digest(values) !== oldVault) changes.push(await store.change(store.secrets, file(await secretFile(store, values))));
    const snapshot = await store.commit('扫描与收编', [...changes, ...await store.registryChanges(state)]);
    return { skills: state.skills.length, mcps: state.mcps.length, warnings, snapshot };
  });
}

export function keyOf(kind: 'skill' | 'mcp', id: string) { return kind + ':' + id; }

export async function syncPlan(store: Store, state: State, only?: { kind: 'skill' | 'mcp'; id: string; agent?: string }, staged: Change[] = [], mode?: { port?: number }) {
  const changes: Change[] = [];
  const values = await vault(store);
  const gateway = await gatewayState(store);
  const port = mode ? mode.port : gateway.port;
  const agents = await store.adapters();
  if (port !== undefined && state.mcps.some(item => item.id === gatewayName)) throw Error('资产库已使用保留的网关名称 ' + gatewayName);
  if (mode && port !== gateway.port && Object.keys(gateway.owned).some(agent => !agents.some(item => item.id === agent))) {
    throw Error('请从原项目切换 MCP 连接模式，当前缺少已接入网关的适配器');
  }
  const selected = (kind: 'skill' | 'mcp', id: string, agent: string) =>
    mode ? kind === 'mcp' : !only || (only.kind === kind && only.id === id && (!only.agent || only.agent === agent));
  for (const agent of agents) {
    if (only?.agent && only.agent !== agent.id) continue;
    const skills = state.skills.filter(item => selected('skill', item.id, agent.id));
    const mcps = state.mcps.filter(item => selected('mcp', item.id, agent.id));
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
        if (before.kind !== 'missing' && owned !== fingerprint(before)) throw Error(agent.label + ' Skill 冲突：' + item.id);
        if (!enabled) {
          delete item.owned[agent.id];
          changes.push({ path, before, after: missing });
          continue;
        }
        const canonical = staged.find(change => change.path === source)?.after ?? await capture(source);
        if (canonical.kind !== 'tree' && canonical.kind !== 'link') throw Error('资产库找不到 Skill：' + item.id);
        const validOwned = before.kind === 'link' && fingerprint(before) === fingerprint({ kind: 'link', target: source });
        const copy = process.env.SMM_SKILL_COPY === '1';
        if (validOwned && !copy) continue;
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
      if (exists && item.owned[agent.id] !== digest(existing)) throw Error(agent.label + ' MCP 冲突：' + item.id);
      if (!enabled || port !== undefined) {
        delete item.owned[agent.id];
        if (exists) edits.push({ path: [agent.key, item.id], value: undefined });
        continue;
      }
      const compiled = render(item.definition, values);
      if (exists && object(existing).enabled !== false) {
        try { if (digest(render(decode(agent, existing), values)) === digest(compiled)) continue; }
        catch { /* replace a managed obsolete configuration */ }
      }
      const value = encode(agent, compiled);
      item.owned[agent.id] = digest(value);
      edits.push({ path: [agent.key, item.id], value });
    }
    if (edits.length) {
      const modified = patchConfig(agent.format, config.source, edits);
      changes.push({ path: config.path, before: config.before, after: file(modified, config.before.kind === 'file' ? config.before.mode : undefined) });
    }
  }
  if (port !== undefined || gateway.port !== undefined || mode) {
    const backends = Object.fromEntries(state.mcps.filter(item => port !== undefined && item.enabled.length).map(item => {
      const config = render(item.definition, values);
      const tags = [...new Set(item.enabled.map(agent => 'smm-' + agent.toLowerCase()))].sort();
      if (config.transport === 'stdio') {
        const { transport: _transport, ...stdio } = config;
        return [item.id, { type: 'stdio', ...stdio, tags }];
      }
      return [item.id, { type: config.transport, url: config.url, headers: config.headers, tags }];
    }));
    changes.unshift(await store.change(store.gatewayConfig, file(json({ mcpServers: backends }))));
    changes.push(await store.change(store.gatewaySettings, file(json({ port, owned: gateway.owned }))));
  }
  return changes.filter(change => fingerprint(change.before) !== fingerprint(change.after));
}

export function preview(changes: Change[]) {
  return changes.map(({ path, before, after }) => ({ path, change: before.kind === 'missing' ? 'add' : after.kind === 'missing' ? 'remove' : 'update' }));
}

export async function sync(store: Store, check = false) {
  await migrateLegacySkills(store);
  const action = async () => {
    const state = await store.state();
    const plan = await syncPlan(store, state);
    return { changes: preview(plan), snapshot: check ? null : await store.commit('同步资产', [...plan, ...await store.registryChanges(state)]) };
  };
  return check ? action() : store.locked(action);
}

export async function toggle(store: Store, kind: 'skill' | 'mcp', name: string, agentId: string, enabled: boolean) {
  if (kind === 'skill') await migrateLegacySkills(store);
  return store.locked(async () => {
    const state = await store.state();
    const item = (kind === 'skill' ? state.skills : state.mcps).find(item => item.id === name);
    const agent = (await store.adapters()).find(item => item.id === agentId);
    if (!item || !agent) throw Error('找不到资产或 Agent');
    if (kind === 'skill' && agent.direct) {
      if (agent.style !== 'codex') throw Error(agent.label + ' 直接读取共享 Skill，无法逐条关闭');
      item.owned[agentId] ??= 'direct';
    }
    item.enabled = enabled ? [...new Set([...item.enabled, agentId])] : item.enabled.filter(id => id !== agentId);
    const plan = await syncPlan(store, state, { kind, id: name, agent: agentId });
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
    const plan = await syncPlan(store, state);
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
    return store.commit('更新凭据 ' + safe, [await store.change(store.secrets, file(await secretFile(store, next)))]);
  });
}

export async function removeAsset(store: Store, kind: 'skill' | 'mcp', name: string) {
  id.parse(name);
  if (kind === 'skill') await migrateLegacySkills(store);
  return store.locked(async () => {
    const state = await store.state();
    const agents = await store.adapters();
    const list = kind === 'skill' ? state.skills : state.mcps;
    const index = list.findIndex(item => item.id === name);
    if (index < 0) throw Error('找不到资产：' + name);
    const item = list[index];

    if (kind === 'skill') {
      // Enable codex direct entries briefly during syncPlan so any managed disabled entry in config.toml is cleanly removed.
      item.enabled = agents.filter(agent => agent.direct && agent.style === 'codex' && item.owned[agent.id]).map(agent => agent.id);
    } else {
      item.enabled = [];
    }

    const plan = await syncPlan(store, state, { kind, id: name });
    const changes: Change[] = [...plan];

    if (kind === 'skill') {
      changes.push(await store.change(join(store.skills, name), missing));
      state.skills.splice(index, 1);
    } else {
      state.mcps.splice(index, 1);
    }

    const assetKey = keyOf(kind, name);
    for (const prof of state.profiles) {
      delete prof.matrix[assetKey];
    }

    const label = (kind === 'skill' ? '卸载 Skill ' : '卸载 MCP ') + item.name;
    const snapshot = await store.commit(label, [...changes, ...await store.registryChanges(state)]);
    return { changes: preview(changes), snapshot };
  });
}
