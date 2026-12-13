import { z } from 'zod';

export const id = z.string().min(1).max(100).regex(/^[a-zA-Z0-9_-]+$/)
  .refine(value => !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9]|constructor|prototype|__proto__)$/i.test(value));
const strings = z.record(z.string(), z.string());
const local = z.object({
  transport: z.literal('stdio'), command: z.string().trim().min(1),
  args: z.array(z.string()).default([]), env: strings.default({}), cwd: z.string().optional(),
});
const remote = z.object({
  transport: z.enum(['sse', 'http']), url: z.string().min(1),
  headers: strings.default({}),
});
export const definition = z.discriminatedUnion('transport', [local, remote]);
export type Definition = z.infer<typeof definition>;
export const health = z.object({
  status: z.enum(['healthy', 'failed']), checkedAt: z.string(),
  tools: z.array(z.string()).optional(), error: z.string().max(500).optional(),
});
export const fields = z.object({
  category: z.string().max(80).optional(), tags: z.array(z.string().max(80)).max(20).optional(),
  summary: z.string().max(300).optional(),
});
export const inboxCategory = '新添加';
export function newAssetMetadata(summary = '') {
  return { category: inboxCategory, addedAt: new Date().toISOString(), summary: summary.slice(0, 300) };
}
export const asset = fields.extend({
  addedAt: z.iso.datetime().optional(),
  sourceCommit: z.string().regex(/^[a-f0-9]{40}$/).optional(),
  sourceDirectory: z.string().optional(),
  id, name: z.string(), description: z.string().default(''), source: z.string().optional(),
  enabled: z.array(id).default([]), owned: z.record(id, z.string()).default({}),
});
export const mcp = asset.extend({
  definition, health: health.optional(),
  overrides: z.record(id, definition).default({}),
  // Encrypted native entries retained while disabled or routed through the gateway.
  suspended: z.record(id, z.string()).default({}),
});
export const registry = z.object({
  skills: z.array(asset), mcps: z.array(mcp),
  profiles: z.array(z.object({ name: id, matrix: z.record(z.string(), z.array(id)) })),
});
export type State = z.infer<typeof registry>;
export type Asset = z.infer<typeof asset>;
export type Mcp = z.infer<typeof mcp>;
export const adapter = z.object({
  id, label: z.string(), skills: z.string(), scanSkills: z.array(z.string()).optional(),
  config: z.string(), format: z.enum(['jsonc', 'toml']),
  style: z.enum(['standard', 'claude', 'codex', 'gemini', 'opencode']), key: z.string(),
  direct: z.boolean().optional(), project: z.boolean().optional(),
});
export type Adapter = z.infer<typeof adapter>;
export const proposal = z.object({
  id, action: z.enum(['classify_tag', 'deduplicate_merge', 'import_asset', 'fix_config', 'remove_asset', 'create_profile', 'risk_warning']),
  headline: z.string().min(1).max(240), recommendedAction: z.string().min(1).max(300),
  riskLevel: z.enum(['low', 'medium', 'high']), targets: z.array(z.string()).max(30),
  patch: z.record(z.string(), z.unknown()), evidence: z.string().max(4000).optional(),
});
export type Proposal = z.infer<typeof proposal>;
