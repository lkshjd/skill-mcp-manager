import { chmod, cp, lstat, mkdir, readFile, readdir, readlink, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { homedir } from 'node:os';
import lockfile from 'proper-lockfile';
import atomic from 'write-file-atomic';
import { defaults } from './adapters.js';
import { adapter, registry, type Adapter, type State } from './schema.js';

type TreeItem = { path: string; data?: string; mode: number };
export type Entry = { kind: 'missing' } | { kind: 'file'; data: string; mode: number }
  | { kind: 'link'; target: string } | { kind: 'tree'; items: TreeItem[] };
export type Change = { path: string; before: Entry; after: Entry };
export const missing: Entry = { kind: 'missing' };
export const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value, (_key, item) =>
  item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item)).digest('hex');

export async function notes(path: string) {
  try { return await readFile(path, 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; return undefined; }
}

async function dirs(path: string) {
  try { return await readdir(path, { withFileTypes: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; return []; }
}
export { dirs };
export const json = (value: unknown) => JSON.stringify(value, null, 2) + '\n';
export const data = (entry: Entry) => entry.kind === 'file' ? Buffer.from(entry.data, 'base64').toString('utf8') : undefined;
export const file = (content: string, mode = 0o600): Entry => ({ kind: 'file', data: Buffer.from(content).toString('base64'), mode });

async function tree(path: string, checkout: boolean): Promise<TreeItem[]> {
  let total = 0;
  const items: TreeItem[] = [];
  async function walk(full: string, name: string) {
    const stat = await lstat(full);
    const mode = stat.mode & 0o777;
    if (stat.isDirectory()) {
      items.push({ path: name, mode });
      for (const item of (await readdir(full)).sort()) {
        if (item.toLowerCase() === '.git') {
          if (checkout && !name) continue;
          throw Error('Skill 包含 .git，无法安全替换或移除工作目录：' + full);
        }
        await walk(join(full, item), name ? name + '/' + item : item);
      }
    } else if (stat.isFile()) {
      total += stat.size;
      if (total > 40 * 1024 * 1024 || items.length > 10_000) throw Error('Skill 目录超过收编大小限制');
      items.push({ path: name, mode, data: (await readFile(full)).toString('base64') });
    } else throw Error('Skill 附属文件不能是链接或特殊文件：' + name);
  }
  await walk(path, '');
  return items;
}

export async function capture(path: string, options: { checkout?: boolean } = {}): Promise<Entry> {
  const stat = await lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (!stat) return missing;
  // ENOENT below the root means the tree changed while reading, not that it is absent.
  if (stat.isSymbolicLink()) return { kind: 'link', target: resolve(dirname(path), await readlink(path)) };
  if (stat.isDirectory()) return { kind: 'tree', items: await tree(path, !!options.checkout) };
  if (stat.isFile()) return { kind: 'file', data: (await readFile(path)).toString('base64'), mode: stat.mode & 0o777 };
  throw Error('不支持的文件类型：' + path);
}

const comparableMode = (mode: number) => process.platform === 'win32' ? 0 : mode;

export function fingerprint(entry: Entry) {
  if (entry.kind === 'file') return digest({ ...entry, mode: comparableMode(entry.mode) });
  if (entry.kind === 'tree') return digest({ ...entry, items: entry.items.map(item => ({ ...item, mode: comparableMode(item.mode) })) });
  if (entry.kind === 'link') {
    const target = entry.target.replace(/^\\\\\?\\/, '');
    return digest({ ...entry, target: process.platform === 'win32' ? target.toLowerCase() : target });
  }
  return digest(entry);
}

export function inside(base: string, path: string) {
  const rel = relative(base, path);
  return rel === '' || (rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\') && !isAbsolute(rel));
}

const WIN_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const WIN_RETRY_DELAYS = [50, 100, 150, 250, 400, 600, 900, 1200];

async function winRetry<T>(action: () => Promise<T>): Promise<T> {
  let attempt = 0;
  while (true) {
    try {
      return await action();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (process.platform !== 'win32' || !code || !WIN_RETRY_CODES.has(code) || attempt >= WIN_RETRY_DELAYS.length) {
        throw error;
      }
      await new Promise(resolve => setTimeout(resolve, WIN_RETRY_DELAYS[attempt++]));
    }
  }
}

async function safeRm(target: string, recursive = true) {
  await winRetry(() => rm(target, { recursive, force: true, maxRetries: 4, retryDelay: 80 }));
}

async function safeRename(from: string, to: string, allowCopyFallback = false) {
  try {
    await winRetry(() => rename(from, to));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (process.platform === 'win32' && allowCopyFallback && code && WIN_RETRY_CODES.has(code)) {
      const targetExists = await lstat(to).then(() => true, () => false);
      const fromStat = await lstat(from).catch(() => undefined);
      if (!targetExists && fromStat?.isDirectory()) {
        await cp(from, to, { recursive: true, force: false, errorOnExist: true });
        await safeRm(from).catch(() => { /* best effort cleanup */ });
        return;
      }
    }
    throw error;
  }
}

async function write(path: string, entry: Entry) {
  if (entry.kind === 'missing') return;
  await mkdir(dirname(path), { recursive: true });
  if (entry.kind === 'file') {
    await winRetry(() => atomic(path, Buffer.from(entry.data, 'base64'), { mode: entry.mode }));
    return;
  }
  const staged = join(dirname(path), '.smm-' + randomUUID());
  let moved = false;
  try {
    if (entry.kind === 'link') {
      await symlink(entry.target, staged, process.platform === 'win32' ? 'junction' : 'dir');
    } else {
      for (const item of entry.items) {
        const target = resolve(staged, item.path);
        if (!inside(staged, target)) throw Error('快照中的文件路径无效');
        if (item.data === undefined) await mkdir(target, { recursive: true, mode: item.mode });
        else await writeFile(target, Buffer.from(item.data, 'base64'), { mode: item.mode });
      }
    }
    await safeRename(staged, path, entry.kind === 'tree');
    moved = true;
  } finally {
    if (!moved) await safeRm(staged).catch(() => {});
  }
}

async function replace(path: string, entry: Entry) {
  const current = await capture(path);
  if (fingerprint(current) === fingerprint(entry)) return;
  if (current.kind === 'missing' || current.kind === 'file' && entry.kind === 'file') {
    await write(path, entry);
    return;
  }
  if (entry.kind === 'missing' && current.kind !== 'tree') {
    await safeRm(path, false);
    return;
  }
  const saved = join(dirname(path), '.smm-replaced-' + randomUUID());
  await safeRename(path, saved);
  try { await write(path, entry); }
  catch (error) { await safeRename(saved, path); throw error; }
  await safeRm(saved);
}

type Snapshot = { id: string; label: string; createdAt: string; changes: Change[] };
const keys = { skills: 'skills.meta.json', mcps: 'mcps.registry.json', profiles: 'profiles.json' } as const;
const inProcessQueue = new Map<string, Promise<unknown>>();

export class Store {
  readonly home = resolve(process.env.SMM_HOME ?? homedir());
  readonly root = resolve(process.env.SMM_ROOT ?? join(this.home, '.agents'));
  readonly sharedSkills = join(this.root, 'skills');
  readonly private = join(this.root, '.smm');
  readonly skills = join(this.private, 'skills');
  readonly workspace = join(this.private, 'workspace');
  readonly secrets = join(this.private, '.env.local');
  readonly snapshots = join(this.private, 'snapshots');
  readonly gatewayConfig = join(this.private, 'gateway', 'mcp.json');
  readonly gatewaySettings = join(this.private, 'registry', 'gateway.json');
  readonly aiSettings = join(this.private, 'registry', 'ai.json');
  readonly journal = join(this.private, 'pending.json');
  readonly settings = join(this.private, 'registry', 'adapters.json');
  private readonly primaryProject = join(this.private, 'registry', 'primary-project.json');

  private projectKey() {
    const root = resolve(this.project!);
    return digest(process.platform === 'win32' ? root.toLowerCase() : root).slice(0, 16);
  }

  constructor(readonly project?: string) {}

  async ensure() {
    await mkdir(this.private, { recursive: true, mode: 0o700 });
    await chmod(this.private, 0o700);
  }

  async locked<T>(action: () => Promise<T>): Promise<T> {
    const previous = inProcessQueue.get(this.private) ?? Promise.resolve();
    let releaseQueue!: () => void;
    const current = new Promise<void>(resolve => { releaseQueue = resolve; });
    const tail = previous.then(() => current);
    inProcessQueue.set(this.private, tail);
    await previous;
    try {
      await this.ensure();
      const release = await lockfile.lock(this.private, {
        stale: 15_000,
        retries: { retries: 40, minTimeout: 100, maxTimeout: 800 },
      });
      try {
        const pending = await notes(this.journal);
        if (pending) {
          const record = JSON.parse(pending) as Snapshot;
          if (!await notes(join(this.snapshots, record.id + '.json'))) {
            await this.undo(record.changes);
          }
          await rm(this.journal);
        }
        return await action();
      } finally { await release(); }
    } finally {
      releaseQueue();
      if (inProcessQueue.get(this.private) === tail) inProcessQueue.delete(this.private);
    }
  }

  async adapters(): Promise<(Adapter & { alias?: string })[]> {
    const custom = await notes(this.settings);
    const all = custom === undefined ? defaults : adapter.array().parse(JSON.parse(custom));
    // Preserve historical agent IDs for the first project. All other roots get independent
    // ownership fingerprints, matrix entries and gateway tags; CLI aliases stay unchanged.
    const primary = this.project && await notes(this.primaryProject);
    const suffix = primary && JSON.parse(primary) !== this.projectKey() ? '-' + this.projectKey() : '';
    const active = await Promise.all(all.filter(item => !item.project || !!this.project).map(async item => {
      if (item.project && suffix) return { ...item, id: item.id.slice(0, 100 - suffix.length) + suffix, alias: item.id };
      let next = item;
      if (next.id === 'codex' && (next.direct || next.skills === '@skills' || next.skills === '@shared-skills')) {
        const { direct: _direct, ...rest } = next;
        next = { ...rest, skills: '~/.codex/skills', scanSkills: ['@shared-skills'] };
      }
      if (next.id === 'antigravity' && (next.direct || next.skills === '@skills' || next.skills === '@shared-skills')) {
        const { direct: _direct, ...rest } = next;
        next = { ...rest, skills: '~/.gemini/config/skills', scanSkills: ['@shared-skills', '~/.gemini/antigravity/skills'] };
      }
      if (next.id !== 'antigravity' || next.config !== '~/.gemini/antigravity/mcp_config.json') return next;
      const current = '~/.gemini/config/mcp_config.json';
      const actual = await capture(this.path(current));
      if (actual.kind === 'missing' && (await capture(this.path(next.config))).kind !== 'missing') return next;
      return { ...next, config: current };
    }));
    const paths = active.map(item => this.path(item.config));
    if (new Set(active.map(item => item.id)).size !== active.length || new Set(paths).size !== paths.length) {
      throw Error('适配器 ID 或配置文件路径重复');
    }
    return active;
  }

  path(value: string) {
    if (value === '@skills') return this.skills;
    if (value === '@shared-skills') return this.sharedSkills;
    if (value.startsWith('~/')) return resolve(this.home, value.slice(2));
    if (isAbsolute(value)) return resolve(value);
    if (this.project) {
      const path = resolve(this.project, value);
      if (inside(this.project, path)) return path;
    }
    throw Error('适配器路径需要使用 ~/、绝对路径或项目内路径：' + value);
  }

  register(name: keyof State) { return join(this.private, 'registry', keys[name]); }

  async state(): Promise<State> {
    const values = await Promise.all(Object.keys(keys).map(async name =>
      [name, JSON.parse(await notes(this.register(name as keyof State)) ?? '[]')]));
    return registry.parse(Object.fromEntries(values));
  }

  async change(path: string, after: Entry): Promise<Change> {
    return { path, before: await capture(path), after };
  }

  async undo(changes: Change[]) {
    for (const step of [...changes].reverse()) {
      const current = fingerprint(await capture(step.path));
      if (current === fingerprint(step.before)) continue;
      if (current !== fingerprint(step.after)) throw Error('回滚冲突，文件已在工具外修改：' + step.path);
      await replace(step.path, step.before);
    }
  }

  async commit(label: string, proposed: Change[]) {
    const changes = proposed.filter(step => fingerprint(step.before) !== fingerprint(step.after));
    if (!changes.length) return null;
    if (new Set(changes.map(step => step.path)).size !== changes.length) throw Error('事务重复修改同一个路径');
    for (const step of changes) {
      if (fingerprint(await capture(step.path)) !== fingerprint(step.before)) throw Error('文件已在工具外修改：' + step.path);
    }
    const record: Snapshot = { id: Date.now() + '-' + randomUUID().slice(0, 8), label, createdAt: new Date().toISOString(), changes };
    await mkdir(this.snapshots, { recursive: true, mode: 0o700 });
    await atomic(this.journal, json(record), { mode: 0o600 });
    const attempted: Change[] = [];
    try {
      for (const step of changes) {
        if (fingerprint(await capture(step.path)) !== fingerprint(step.before)) throw Error('文件已在工具外修改：' + step.path);
        attempted.push(step);
        await replace(step.path, step.after);
      }
      await atomic(join(this.snapshots, record.id + '.json'), json(record), { mode: 0o600 });
    } catch (error) {
      await this.undo(attempted);
      await rm(this.journal);
      throw error;
    }
    await rm(this.journal);
    return record.id;
  }

  async history() {
    return Promise.all((await dirs(this.snapshots)).filter(item => item.isFile() && /^\d+-[a-f0-9]{8}\.json$/.test(item.name))
      .map(item => item.name).sort().reverse().map(async name => JSON.parse((await notes(join(this.snapshots, name)))!) as Snapshot));
  }

  async rollback(id?: string) {
    return this.locked(async () => {
      const history = await this.history();
      if (!history.length) throw Error('没有同步快照');
      const index = id ? history.findIndex(record => record.id === id) : 0;
      if (index < 0) throw Error('快照不存在');
      const revert = new Map<string, Change>();
      for (const { changes } of history.slice(0, index + 1)) {
        for (const step of [...changes].reverse()) {
          const existing = revert.get(step.path);
          if (existing && fingerprint(existing.after) !== fingerprint(step.after)) {
            throw Error('快照之间存在外部修改：' + step.path);
          }
          revert.set(step.path, { path: step.path, before: existing?.before ?? step.after, after: step.before });
        }
      }
      return this.commit('回滚 ' + history[index].label, [...revert.values()]);
    });
  }

  async registryChanges(state: State) {
    const verified = registry.parse(state);
    const changes = await Promise.all((Object.keys(keys) as (keyof State)[]).map(name =>
      this.change(this.register(name), file(json(verified[name])))));
    if (this.project) {
      const binding = await this.change(this.primaryProject, file(json(this.projectKey())));
      if (binding.before.kind === 'missing') changes.push(binding);
    }
    return changes;
  }
}
