import { parseTOML, type AST } from 'toml-eslint-parser';
import { stringify } from 'smol-toml';
import { isDeepStrictEqual } from 'node:util';
import type { Edit } from './adapters.js';

type Path = (string | number)[];
const same = (a: Path, b: Path) => a.length === b.length && starts(a, b);
const starts = (path: Path, prefix: Path) => prefix.every((key, i) => path[i] === key);
const keyPath = (key: AST.TOMLKey) => key.keys.map(part => part.type === 'TOMLBare' ? part.name : part.value);
const quoted = (key: string) => /^[\w-]+$/.test(key) ? key : JSON.stringify(key);

function literal(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(literal).join(', ') + ']';
  if (value && typeof value === 'object') {
    return '{ ' + Object.entries(value).map(([key, item]) => quoted(key) + ' = ' + literal(item)).join(', ') + ' }';
  }
  return stringify({ value: value as string }).trimEnd().slice('value = '.length);
}

export function patchToml(original: string, edits: Edit[], previous: Record<string, unknown>) {
  const bom = original.startsWith('\uFEFF') ? '\uFEFF' : '';
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  let source = original.slice(bom.length);
  for (const { path, value } of edits) {
    const ast = parseTOML(source);
    const nodes = ast.body[0].body;
    const tables = nodes.filter(node => node.type === 'TOMLTable');
    const assignments = nodes.flatMap(node => node.type === 'TOMLTable'
      ? node.body.map(item => ({ node: item, key: [...node.resolvedKey, ...keyPath(item.key)] }))
      : [{ node, key: keyPath(node.key) }]);
    const matches = assignments.filter(entry => starts(entry.key, path));
    const blocks = tables.filter(node => starts(node.resolvedKey, path));
    const parent = assignments.find(entry => entry.key.length < path.length && starts(path, entry.key));
    const exact = matches.find(entry => same(entry.key, path));
    const replace = ([start, end]: readonly number[], text: string) => {
      source = source.slice(0, start) + text + source.slice(end);
    };
    if (parent) {
      let key = parent.key;
      let contents = parent.node.value;
      while (contents.type === 'TOMLInlineTable') {
        const next = contents.body.find(node => starts(path, [...key, ...keyPath(node.key)]));
        const child = next ? [...key, ...keyPath(next.key)] : undefined;
        if (next && child && same(path, child)) {
          if (value !== undefined) replace(next.value.range, literal(value));
          else {
            const index = contents.body.indexOf(next);
            const following = contents.body[index + 1];
            const preceding = contents.body[index - 1];
            replace([following || !preceding ? next.range[0] : preceding.range[1],
              following ? following.range[0] : next.range[1]], '');
          }
          break;
        }
        if (!next || !child) {
          if (value !== undefined) replace([contents.range[1] - 1, contents.range[1] - 1],
            (contents.body.length ? ', ' : '') + path.slice(key.length).map(quoted).join('.') + ' = ' + literal(value));
          break;
        }
        key = child;
        contents = next.value;
      }
      continue;
    }
    if (exact && value !== undefined) {
      replace(exact.node.value.range, literal(value));
      continue;
    }
    const isArray = blocks.length > 0 && blocks.every(block => block.kind === 'array' && block.resolvedKey.length === path.length + 1);
    const oldList = isArray ? path.reduce<unknown>((item, name) => (item as Record<string, unknown>)?.[name], previous) : undefined;
    const keep = Array.isArray(oldList) && Array.isArray(value) ? new Set(oldList.flatMap((old, index) =>
      isDeepStrictEqual(old, value[index]) || value.length < oldList.length && value.some(item => isDeepStrictEqual(item, old)) ? [index] : [])) : new Set<number>();
    const removed = blocks.filter(block => !keep.has(Number(block.resolvedKey.at(-1))));
    const removedParents = new Set(removed);
    const headerRange = (block: AST.TOMLTable) => {
      const closing = ast.tokens.findIndex(token => token.range[0] >= block.key.range[1]);
      const last = ast.tokens[closing + Number(block.kind === 'array')];
      if (closing < 0 || last?.value !== ']') throw Error('无法定位 TOML 表头');
      return [block.range[0], last.range[1]];
    };
    const ranges = [
      ...removed.map(headerRange),
      ...assignments.filter(({ node, key }) => starts(key, path) && (!isArray || removedParents.has(node.parent as AST.TOMLTable))).map(({ node }) => node.range),
    ];
    // Delete syntax spans, leaving adjacent comments in place.
    for (const range of ranges.sort((a, b) => b[0] - a[0])) replace(range, '');
    if (value === undefined || isArray && Array.isArray(value) && keep.size === value.length) continue;
    const name = path.map(quoted).join('.');
    if (Array.isArray(value)) {
      const additions = isArray ? value.filter(item => !(oldList as unknown[]).some((old, index) => keep.has(index) && isDeepStrictEqual(old, item))) : value;
      if (additions.length && additions.every(item => item && typeof item === 'object' && !Array.isArray(item))) {
        source += eol + additions.map(item => '[[' + name + ']]' + eol + Object.entries(item).map(([key, val]) => quoted(key) + ' = ' + literal(val)).join(eol)).join(eol + eol) + eol;
        continue;
      }
      if (isArray) continue; // implicit empty array after removing the final array table
    }
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      source += eol + '[' + name + ']' + eol + Object.entries(value).map(([key, val]) => quoted(key) + ' = ' + literal(val)).join(eol) + eol;
    } else {
      const remainingTables = parseTOML(source).body[0].body.filter(node => node.type === 'TOMLTable');
      const target = remainingTables.find(block => same(block.resolvedKey, path.slice(0, -1)));
      const firstTable = remainingTables[0];
      const position = target ? target.range[1] : firstTable?.range[0] ?? source.length;
      const key = target ? quoted(path.at(-1)!) : name;
      replace([position, position], eol + key + ' = ' + literal(value) + eol);
    }
  }
  return bom + source;
}
