#!/usr/bin/env node
import { Command, InvalidArgumentError } from 'commander';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { checkMcp, fetchPreview, importMcp, importSkill, inspect, parseImport, view } from './actions.js';
import { decide, proposals, runAssistant } from './assistant.js';
import { gatewayMode, gatewayState, profile, removeAsset, scan, sync, toggle } from './core.js';
import { ui } from './server.js';
import { json, Store } from './storage.js';

const app = new Command().name('smm').description('Skill 与 MCP 多 Agent 管理器')
  .option('--project <path>', '启用项目级适配器');
const print = (value: unknown) => { process.stdout.write(json(value)); };
const store = () => new Store(app.opts().project ? resolve(app.opts().project) : undefined);

app.command('scan').description('扫描并收编本机资产').action(async () => print(await scan(store())));
app.command('list').description('列出资产矩阵').action(async () => print(await view(store())));
app.command('sync').option('--check', '只预览变更').action(async ({ check }) => print(await sync(store(), check)));
app.command('rollback [snapshot]').action(async snapshot => print({ snapshot: await store().rollback(snapshot) }));
app.command('history').action(async () => print((await store().history()).map(({ id, label, createdAt }) => ({ id, label, createdAt }))));
app.command('probe-mcp <name>').action(async name => {
  const result = await checkMcp(store(), name);
  print(result);
  if (result.status === 'failed') process.exitCode = 1;
});
app.command('inspect <ids...>').action(async ids => print(await inspect(store(), ids)));
app.command('fetch-preview <url>').action(async url => print(await fetchPreview(url)));
app.command('toggle <kind> <name> <agent> <switch>').action(async (kind, name, agent, value) => {
  if (!['skill', 'mcp'].includes(kind) || !['on', 'off'].includes(value)) {
    throw new InvalidArgumentError('用法：smm toggle <skill|mcp> <name> <agent> <on|off>');
  }
  print(await toggle(store(), kind, name, agent, value === 'on'));
});
app.command('remove <kind> <name>').alias('uninstall').description('卸载并删除指定 Skill 或 MCP（可回滚）').action(async (kind, name) => {
  if (!['skill', 'mcp'].includes(kind)) {
    throw new InvalidArgumentError('用法：smm remove <skill|mcp> <name>');
  }
  print(await removeAsset(store(), kind, name));
});
app.command('profile <name>').option('--save', '将当前矩阵保存为场景')
  .action(async (name, { save }) => print({ snapshot: await profile(store(), name, save) }));
app.command('import-mcp <file>').option('--name <id>', '单条导入时覆盖名称')
  .action(async (file, { name }) => {
    const entries = parseImport(await readFile(file, 'utf8'));
    if (entries.length !== 1) throw Error('请传入一个 MCP 定义');
    print({ snapshot: await importMcp(store(), name ?? entries[0].name, entries[0].config) });
  });
app.command('import-skill <id> <url> <directory> <commit>').option('--agent <id...>', '同时开启的客户端')
  .action(async (id, url, directory, commit, opts) => print({
    snapshot: await importSkill(store(), id, url, directory, commit, opts.agent ?? []),
  }));
app.command('assist <prompt>').option('--thread <id>', '续接当前 Codex 线程')
  .action(async (prompt, { thread }) => print(await runAssistant(store(), prompt, { threadId: thread, onEvent: event => console.error(event) })));
app.command('proposals').action(async () => print(await proposals(store())));
app.command('apply [ids...]').option('--low', '仅应用低风险提案').action(async (ids, { low }) => print(await decide(store(), ids, low ? 'low' : 'apply')));
app.command('ignore <ids...>').action(async ids => print(await decide(store(), ids, 'ignore')));
const gateway = app.command('gateway').description('管理本地 1MCP 连接模式');
gateway.command('status').action(async () => {
  const current = store();
  const { port } = await gatewayState(current);
  print({ mode: port ? 'gateway' : 'native', port, config: current.gatewayConfig });
});
gateway.command('on').option('--port <port>', '1MCP 监听端口', '3050')
  .action(async ({ port }) => print(await gatewayMode(store(), Number(port))));
gateway.command('off').action(async () => print(await gatewayMode(store())));
app.command('ui').option('--port <port>', '本地端口，默认自动选择', '0').option('--no-browser')
  .action(async ({ port, browser }) => {
    const value = Number(port);
    if (!/^\d+$/.test(port) || value > 65535) throw new InvalidArgumentError('端口必须在 0 至 65535 之间');
    await ui(store(), value, browser);
  });

try { await app.parseAsync(); }
catch (error) { console.error((error as Error).message); process.exitCode = 1; }
