import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import atomic from 'write-file-atomic';
import { z } from 'zod';
import { forModel } from './actions.js';
import { secretFile, vault } from './core.js';
import { file, json, notes, Store } from './storage.js';
import { executeAgentTool, getAgentToolSpecs, type ToolContext } from './tools.js';

export const aiProtocol = z.enum([
  'codex',
  'openai',
  'openai-responses',
  'anthropic',
  'gemini',
  'azure-openai',
]);
export type AiProtocol = z.infer<typeof aiProtocol>;

export const providerSetting = z.object({
  baseUrl: z.string().trim().max(500).default(''),
  model: z.string().trim().max(160).default(''),
});

const defaultProviders = {
  codex: { baseUrl: '', model: '' },
  openai: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4.1' },
  'openai-responses': { baseUrl: 'https://api.openai.com/v1', model: 'gpt-5.4' },
  anthropic: { baseUrl: 'https://api.anthropic.com', model: 'claude-sonnet-4-5' },
  gemini: { baseUrl: 'https://generativelanguage.googleapis.com', model: 'gemini-2.5-pro' },
  'azure-openai': { baseUrl: '', model: 'gpt-4.1' },
} as const;

export const aiConfigSchema = z.object({
  active: aiProtocol.default('codex'),
  webEnabled: z.boolean().default(true),
  providers: z.object({
    codex: providerSetting.default(defaultProviders.codex),
    openai: providerSetting.default(defaultProviders.openai),
    'openai-responses': providerSetting.default(defaultProviders['openai-responses']),
    anthropic: providerSetting.default(defaultProviders.anthropic),
    gemini: providerSetting.default(defaultProviders.gemini),
    'azure-openai': providerSetting.default(defaultProviders['azure-openai']),
  }).default(defaultProviders),
});
export type AiConfig = z.infer<typeof aiConfigSchema>;

export const aiSecretKeys: Record<AiProtocol, string> = {
  codex: 'SMM_AI_KEY_CODEX',
  openai: 'SMM_AI_KEY_OPENAI',
  'openai-responses': 'SMM_AI_KEY_OPENAI_RESPONSES',
  anthropic: 'SMM_AI_KEY_ANTHROPIC',
  gemini: 'SMM_AI_KEY_GEMINI',
  'azure-openai': 'SMM_AI_KEY_AZURE_OPENAI',
};

export type ModelProfile = {
  family: string;
  contextWindow: number;
  maxOutputTokens: number;
  anthropicMaxTokens: number;
};

const modelPresets: Record<string, ModelProfile> = {
  gpt54: { family: 'GPT-5.4+', contextWindow: 1_050_000, maxOutputTokens: 128_000, anthropicMaxTokens: 64_000 },
  gpt5: { family: 'GPT-5 / Codex', contextWindow: 400_000, maxOutputTokens: 128_000, anthropicMaxTokens: 64_000 },
  gpt41: { family: 'GPT-4.1', contextWindow: 1_047_576, maxOutputTokens: 32_768, anthropicMaxTokens: 32_768 },
  reasoningO: { family: 'OpenAI o3 / o4', contextWindow: 200_000, maxOutputTokens: 100_000, anthropicMaxTokens: 64_000 },
  gpt4o: { family: 'GPT-4o', contextWindow: 128_000, maxOutputTokens: 16_384, anthropicMaxTokens: 16_384 },
  gemini: { family: 'Gemini', contextWindow: 1_048_576, maxOutputTokens: 65_536, anthropicMaxTokens: 64_000 },
  claude1m: { family: 'Claude (1M)', contextWindow: 1_000_000, maxOutputTokens: 64_000, anthropicMaxTokens: 64_000 },
  claude4: { family: 'Claude 4 / 4.5', contextWindow: 200_000, maxOutputTokens: 64_000, anthropicMaxTokens: 64_000 },
  claude35: { family: 'Claude 3.5', contextWindow: 200_000, maxOutputTokens: 8_192, anthropicMaxTokens: 8_192 },
  deepseek1m: { family: 'DeepSeek (1M)', contextWindow: 1_000_000, maxOutputTokens: 128_000, anthropicMaxTokens: 64_000 },
  deepseek: { family: 'DeepSeek', contextWindow: 128_000, maxOutputTokens: 64_000, anthropicMaxTokens: 32_768 },
  cnLong: { family: '长上下文模型', contextWindow: 128_000, maxOutputTokens: 16_384, anthropicMaxTokens: 16_384 },
  generic: { family: '通用模型', contextWindow: 128_000, maxOutputTokens: 16_384, anthropicMaxTokens: 8_192 },
};

export function resolveModelProfile(model: string, protocol: AiProtocol): ModelProfile {
  const normalized = model.trim().toLowerCase().replace(/^(?:models\/|[^/]+\/)/, '');
  if (normalized) {
    if (normalized.includes('gemini')) return modelPresets.gemini;
    if (normalized.includes('claude')) {
      if (/claude-(?:[5-9]|(?:sonnet|opus|haiku)-4[.-][6-9]|4[.-][6-9])/.test(normalized)) return modelPresets.claude1m;
      if (/claude-3[.-]5/.test(normalized)) return modelPresets.claude35;
      return modelPresets.claude4;
    }
    if (normalized.includes('deepseek')) {
      if (/deepseek-(?:v[4-9]|r[2-9])/.test(normalized)) return modelPresets.deepseek1m;
      return modelPresets.deepseek;
    }
    if (/gpt-?4\.1/.test(normalized)) return modelPresets.gpt41;
    if (/gpt-?(?:5\.[4-9]|[6-9])/.test(normalized)) return modelPresets.gpt54;
    if (/gpt-?5|codex/.test(normalized)) return modelPresets.gpt5;
    if (/^o[134](?:$|[-._])/.test(normalized)) return modelPresets.reasoningO;
    if (/gpt-?4o|gpt-?4-turbo/.test(normalized)) return modelPresets.gpt4o;
    if (/(?:qwen|glm|kimi|moonshot)/.test(normalized)) return modelPresets.cnLong;
  }
  if (protocol === 'gemini') return modelPresets.gemini;
  if (protocol === 'anthropic') return modelPresets.claude4;
  if (protocol === 'codex' || protocol === 'openai-responses') return modelPresets.gpt54;
  return modelPresets.generic;
}

/** Generous safety ceiling (~60% of context window in chars) so normal workspaces are never arbitrarily truncated. */
export function safeContextChars(profile: ModelProfile) {
  return Math.min(2_000_000, Math.floor(profile.contextWindow * 1.5));
}

const allProtocols: AiProtocol[] = ['codex', 'openai', 'openai-responses', 'anthropic', 'gemini', 'azure-openai'];

function cleanBaseUrl(raw: string, fallback: string, allowQuery = false) {
  const input = (raw.trim() || fallback).replace(/\/+$/, '');
  const parsed = URL.parse(input);
  if (!parsed || !['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw Error('API 地址必须是有效的 HTTP(S) URL，且不能内嵌账号密码');
  }
  if (!allowQuery && (parsed.search || parsed.hash)) {
    throw Error('API 基础地址不应包含查询参数 (?) 或锚点 (#)');
  }
  return input;
}

export function resolveOpenAiEndpoints(raw: string) {
  const base = cleanBaseUrl(raw, 'https://api.openai.com/v1');
  if (/\/chat\/completions$/i.test(base)) {
    const root = base.replace(/\/chat\/completions$/i, '');
    return { chat: base, models: root + '/models' };
  }
  const parsed = new URL(base);
  const path = parsed.pathname.replace(/\/+$/, '');
  const root = !path ? base + '/v1' : base;
  return { chat: root + '/chat/completions', models: root + '/models' };
}

export function resolveOpenAiResponsesEndpoints(raw: string) {
  const base = cleanBaseUrl(raw, 'https://api.openai.com/v1');
  if (/\/responses$/i.test(base)) {
    const root = base.replace(/\/responses$/i, '');
    return { responses: base, models: root + '/models' };
  }
  const parsed = new URL(base);
  const path = parsed.pathname.replace(/\/+$/, '');
  const root = !path ? base + '/v1' : base;
  return { responses: root + '/responses', models: root + '/models' };
}

export function resolveAnthropicEndpoints(raw: string) {
  const base = cleanBaseUrl(raw, 'https://api.anthropic.com');
  if (/\/messages$/i.test(base)) {
    const root = base.replace(/\/messages$/i, '');
    return { messages: base, models: root + '/models' };
  }
  const root = /\/v\d+$/i.test(base) ? base : base + '/v1';
  return { messages: root + '/messages', models: root + '/models' };
}

export function resolveGeminiEndpoints(raw: string, model = 'gemini-2.5-pro') {
  const base = cleanBaseUrl(raw, 'https://generativelanguage.googleapis.com');
  const cleanModel = (model.trim() || 'gemini-2.5-pro').replace(/^models\//i, '');
  if (/:generateContent$/i.test(base)) {
    const root = base.replace(/\/models\/[^/]+:generateContent$/i, '');
    return { generate: base, models: root + '/models' };
  }
  const root = /\/v1(?:beta|alpha)?$/i.test(base) ? base : base + '/v1beta';
  return {
    generate: `${root}/models/${encodeURIComponent(cleanModel)}:generateContent`,
    models: `${root}/models`,
  };
}

export function resolveAzureEndpoints(raw: string, deployment = 'gpt-4.1') {
  if (!raw.trim()) throw Error('请填写 Azure OpenAI 资源地址（例如 https://your-resource.openai.azure.com）');
  const base = cleanBaseUrl(raw, 'https://example.openai.azure.com', true);
  const parsed = new URL(base);
  const apiVersion = parsed.searchParams.get('api-version') || '2024-10-21';
  const originAndPath = (parsed.origin + parsed.pathname).replace(/\/+$/, '');
  if (/\/chat\/completions$/i.test(originAndPath)) {
    const chatUrl = new URL(originAndPath);
    chatUrl.searchParams.set('api-version', apiVersion);
    const root = originAndPath.replace(/\/deployments\/[^/]+\/chat\/completions$/i, '');
    const modelsUrl = new URL(root + '/models');
    modelsUrl.searchParams.set('api-version', apiVersion);
    return { chat: chatUrl.toString(), models: modelsUrl.toString() };
  }
  if (/\/openai\/v1$/i.test(originAndPath)) {
    return { chat: originAndPath + '/chat/completions', models: originAndPath + '/models' };
  }
  const dep = encodeURIComponent(deployment.trim() || 'gpt-4.1');
  const root = /\/openai$/i.test(originAndPath) ? originAndPath : originAndPath + '/openai';
  return {
    chat: `${root}/deployments/${dep}/chat/completions?api-version=${encodeURIComponent(apiVersion)}`,
    models: `${root}/models?api-version=${encodeURIComponent(apiVersion)}`,
  };
}

export async function readAiConfig(store: Store): Promise<AiConfig> {
  const raw = await notes(store.aiSettings);
  return aiConfigSchema.parse(raw ? JSON.parse(raw) : {});
}

export async function publicAiView(store: Store) {
  const [config, secrets] = await Promise.all([readAiConfig(store), vault(store)]);
  const hasKey = Object.fromEntries(
    allProtocols.map(proto => [proto, Boolean(secrets[aiSecretKeys[proto]])]),
  ) as Record<AiProtocol, boolean>;
  return { ...config, hasKey };
}

export const saveAiInput = z.object({
  active: aiProtocol,
  webEnabled: z.boolean().default(true),
  providers: aiConfigSchema.shape.providers,
  apiKey: z.string().max(8000).optional(),
  clearKey: z.boolean().optional(),
});

function checkKeyDestination(protocol: AiProtocol, saved: string, requested: string) {
  const origin = (url: string) => URL.parse(url || defaultProviders[protocol].baseUrl)?.origin;
  if (origin(saved) !== origin(requested)) throw Error(`${protocol} 接口地址已切换，请重新输入 API Key 或先清除旧密钥`);
}

export async function clearAiKey(store: Store, protocol: AiProtocol) {
  return store.locked(async () => {
    const values = await vault(store);
    const key = aiSecretKeys[protocol];
    if (Object.hasOwn(values, key)) {
      delete values[key];
      await store.commit('清除 AI 协议密钥 ' + protocol, [await store.change(store.secrets, file(await secretFile(store, values)))]);
    }
    return publicAiView(store);
  });
}

export async function saveAiConfig(store: Store, input: z.infer<typeof saveAiInput>) {
  const parsed = saveAiInput.parse(input);
  for (const protocol of allProtocols) {
    const url = parsed.providers[protocol].baseUrl;
    if (url) cleanBaseUrl(url, 'https://example.com', protocol === 'azure-openai');
  }
  return store.locked(async () => {
    const values = { ...await vault(store) };
    const current = await readAiConfig(store);
    for (const protocol of allProtocols) {
      if (!values[aiSecretKeys[protocol]] || (protocol === parsed.active && (parsed.clearKey || parsed.apiKey?.trim()))) continue;
      checkKeyDestination(protocol, current.providers[protocol].baseUrl, parsed.providers[protocol].baseUrl);
    }
    const envName = aiSecretKeys[parsed.active];
    if (parsed.clearKey) delete values[envName];
    else if (parsed.apiKey && parsed.apiKey.trim()) values[envName] = parsed.apiKey.trim();

    const nextConfig: AiConfig = { active: parsed.active, webEnabled: parsed.webEnabled, providers: parsed.providers };
    const changes = [
      await store.change(store.aiSettings, file(json(nextConfig))),
      await store.change(store.secrets, file(await secretFile(store, values))),
    ];
    await store.commit('更新 AI 助理配置', changes);
    return publicAiView(store);
  });
}

export const probeAiInput = z.object({
  protocol: aiProtocol,
  baseUrl: z.string().trim().max(500).default(''),
  model: z.string().trim().max(160).default(''),
  apiKey: z.string().max(8000).optional(),
});

async function resolveKey(store: Store, protocol: AiProtocol, baseUrl: string, explicit?: string) {
  if (explicit && explicit.trim()) return explicit.trim();
  const secrets = await vault(store);
  const key = secrets[aiSecretKeys[protocol]] ?? '';
  if (key) checkKeyDestination(protocol, (await readAiConfig(store)).providers[protocol].baseUrl, baseUrl);
  return key;
}

function parseSseDataEvents(raw: string): Record<string, unknown>[] {
  const events: Record<string, unknown>[] = [];
  for (const line of raw.replace(/\r\n/g, '\n').split('\n')) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    try {
      const parsed = JSON.parse(payload);
      if (parsed && typeof parsed === 'object') events.push(parsed as Record<string, unknown>);
    } catch { /* skip partial/non-json frame */ }
  }
  return events;
}

function isSseBody(contentType: string | null, text: string) {
  return Boolean(contentType?.includes('text/event-stream')) || /^(?:event:|data:)/m.test(text.trim());
}

export async function fetchProviderModels(store: Store, input: z.infer<typeof probeAiInput>) {
  const parsed = probeAiInput.parse(input);
  if (parsed.protocol === 'codex') {
    return { models: ['gpt-5.4', 'gpt-5.3-codex', 'gpt-5', 'o3', 'o4-mini', 'gpt-4.1'] };
  }
  const key = await resolveKey(store, parsed.protocol, parsed.baseUrl, parsed.apiKey);
  let url = '';
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (parsed.protocol === 'openai') {
    url = resolveOpenAiEndpoints(parsed.baseUrl).models;
    if (key) headers.Authorization = 'Bearer ' + key;
  } else if (parsed.protocol === 'openai-responses') {
    url = resolveOpenAiResponsesEndpoints(parsed.baseUrl).models;
    if (key) headers.Authorization = 'Bearer ' + key;
  } else if (parsed.protocol === 'anthropic') {
    url = resolveAnthropicEndpoints(parsed.baseUrl).models;
    if (key) {
      headers['x-api-key'] = key;
      headers['anthropic-version'] = '2023-06-01';
    }
  } else if (parsed.protocol === 'gemini') {
    url = resolveGeminiEndpoints(parsed.baseUrl, parsed.model).models;
    if (key) headers['x-goog-api-key'] = key;
  } else {
    url = resolveAzureEndpoints(parsed.baseUrl, parsed.model).models;
    if (key) headers['api-key'] = key;
  }

  const signal = AbortSignal.timeout(12_000);
  let response = await fetch(url, { headers, signal });
  if (response.status === 401 && key && ['anthropic', 'gemini', 'azure-openai'].includes(parsed.protocol)) {
    response = await fetch(url, {
      headers: {
        Accept: 'application/json',
        Authorization: 'Bearer ' + key,
        ...(parsed.protocol === 'anthropic' ? { 'anthropic-version': '2023-06-01' } : {}),
      },
      signal,
    });
  }
  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw Error(forModel(`拉取模型失败 (${response.status})：${detail.slice(0, 240) || response.statusText}`, key ? [key] : []));
  }
  type RawModelItem = { id?: string; name?: string; supportedGenerationMethods?: string[] };
  const payload = await response.json() as {
    data?: RawModelItem[];
    models?: RawModelItem[];
  };
  const rawItems: RawModelItem[] = payload.data ?? payload.models ?? [];
  const list = rawItems
    .filter(item => !item.supportedGenerationMethods || item.supportedGenerationMethods.includes('generateContent'))
    .map(item => (item.id ?? item.name)?.replace(/^models\//i, ''))
    .filter((item): item is string => typeof item === 'string' && item.length > 0);
  return { models: [...new Set(list)].slice(0, 200) };
}

type OpenAiChatTurn = {
  content: string;
  toolCalls: { id: string; type: 'function'; function: { name: string; arguments: string } }[];
};

async function callOpenAiChat(
  url: string,
  key: string,
  body: Record<string, unknown>,
  signal: AbortSignal,
  azureAuth = false,
): Promise<OpenAiChatTurn> {
  const send = (payload: Record<string, unknown>, bearerFallback = false) =>
    fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(key
          ? azureAuth && !bearerFallback
            ? { 'api-key': key }
            : { Authorization: 'Bearer ' + key }
          : {}),
      },
      body: JSON.stringify(payload),
      signal,
    });

  let response = await send(body);
  if (response.status === 401 && azureAuth && key) response = await send(body, true);
  let text = await response.text();
  if (!response.ok && response.status === 400 && body.reasoning_effort && /reasoning|unsupported|unknown|unrecognized/i.test(text)) {
    const { reasoning_effort: _ignored, ...withoutEffort } = body;
    body = withoutEffort;
    response = await send(body);
    text = await response.text();
  }
  if (!response.ok && response.status === 400 && /stream/i.test(text) && !body.stream) {
    response = await send({ ...body, stream: true });
    text = await response.text();
  }
  if (!response.ok) {
    throw Error(forModel(`接口返回 ${response.status}：${text.slice(0, 320) || response.statusText}`, key ? [key] : []));
  }

  if (isSseBody(response.headers.get('content-type'), text)) {
    let content = '';
    const calls = new Map<number, { id: string; name: string; args: string }>();
    for (const frame of parseSseDataEvents(text)) {
      const choice = Array.isArray(frame.choices) ? (frame.choices[0] as Record<string, unknown> | undefined) : undefined;
      const delta = (choice?.delta ?? choice?.message) as Record<string, unknown> | undefined;
      if (typeof delta?.content === 'string') content += delta.content;
      if (Array.isArray(delta?.tool_calls)) {
        for (const [idx, rawCall] of (delta.tool_calls as Record<string, unknown>[]).entries()) {
          const slot = typeof rawCall.index === 'number' ? rawCall.index : idx;
          const prev = calls.get(slot) ?? { id: '', name: '', args: '' };
          if (typeof rawCall.id === 'string') prev.id = rawCall.id;
          const fn = rawCall.function as Record<string, unknown> | undefined;
          if (typeof fn?.name === 'string') prev.name += fn.name;
          if (typeof fn?.arguments === 'string') prev.args += fn.arguments;
          calls.set(slot, prev);
        }
      }
    }
    return {
      content,
      toolCalls: [...calls.values()].filter(c => c.name).map(c => ({
        id: c.id || randomUUID(),
        type: 'function',
        function: { name: c.name, arguments: c.args || '{}' },
      })),
    };
  }

  const parsed = JSON.parse(text) as {
    choices?: {
      message?: {
        content?: string | null;
        tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[];
      };
    }[];
  };
  const msg = parsed.choices?.[0]?.message;
  if (!msg) throw Error('模型未返回有效响应');
  return { content: msg.content ?? '', toolCalls: msg.tool_calls ?? [] };
}

type ResponsesOutputItem =
  | { type: 'function_call'; call_id: string; name: string; arguments: string; id?: string }
  | { type: 'message'; content?: { type?: string; text?: string }[] }
  | Record<string, unknown>;

async function callOpenAiResponses(
  url: string,
  key: string,
  body: Record<string, unknown>,
  signal: AbortSignal,
): Promise<{ text: string; toolCalls: { call_id: string; name: string; arguments: string }[]; rawOutput: ResponsesOutputItem[] }> {
  const send = (payload: Record<string, unknown>) =>
    fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(key ? { Authorization: 'Bearer ' + key } : {}),
      },
      body: JSON.stringify(payload),
      signal,
    });

  let response = await send(body);
  let rawText = await response.text();
  if (!response.ok && response.status === 400 && body.reasoning && /reasoning|unsupported|unknown|unrecognized/i.test(rawText)) {
    const { reasoning: _ignored, ...withoutReasoning } = body;
    body = withoutReasoning;
    response = await send(body);
    rawText = await response.text();
  }
  if (!response.ok && response.status === 400 && /stream/i.test(rawText) && !body.stream) {
    response = await send({ ...body, stream: true });
    rawText = await response.text();
  }
  if (!response.ok) {
    throw Error(forModel(`Responses 接口返回 ${response.status}：${rawText.slice(0, 320) || response.statusText}`, key ? [key] : []));
  }

  let outputItems: ResponsesOutputItem[] = [];
  let topOutputText = '';

  if (isSseBody(response.headers.get('content-type'), rawText)) {
    let deltaText = '';
    for (const frame of parseSseDataEvents(rawText)) {
      if (frame.type === 'response.output_text.delta' && typeof frame.delta === 'string') {
        deltaText += frame.delta;
      } else if (frame.type === 'response.output_item.done' && frame.item && typeof frame.item === 'object') {
        outputItems.push(frame.item as ResponsesOutputItem);
      } else if (frame.type === 'response.completed' && frame.response && typeof frame.response === 'object') {
        const resp = frame.response as { output?: ResponsesOutputItem[]; output_text?: string };
        if (Array.isArray(resp.output) && resp.output.length) outputItems = resp.output;
        if (typeof resp.output_text === 'string') topOutputText = resp.output_text;
      }
    }
    if (!topOutputText && deltaText) topOutputText = deltaText;
  } else {
    const parsed = JSON.parse(rawText) as { output?: ResponsesOutputItem[]; output_text?: string };
    outputItems = parsed.output ?? [];
    topOutputText = typeof parsed.output_text === 'string' ? parsed.output_text : '';
  }

  const toolCalls = outputItems
    .filter((item): item is { type: 'function_call'; call_id: string; name: string; arguments: string; id?: string } =>
      item.type === 'function_call' && typeof item.name === 'string')
    .map(item => ({
      call_id: item.call_id || (typeof item.id === 'string' ? item.id : randomUUID()),
      name: item.name,
      arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {}),
    }));

  const extractedMessages = outputItems
    .filter((item): item is { type: 'message'; content?: { type?: string; text?: string }[] } => item.type === 'message')
    .flatMap(item => item.content ?? [])
    .filter(part => typeof part.text === 'string')
    .map(part => part.text!)
    .join('\n');

  return {
    text: extractedMessages || topOutputText,
    toolCalls,
    rawOutput: outputItems,
  };
}

async function callAnthropic(url: string, key: string, body: Record<string, unknown>, signal: AbortSignal) {
  const send = (bearer: boolean) => fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'anthropic-version': '2023-06-01',
      ...(bearer ? { Authorization: 'Bearer ' + key } : { 'x-api-key': key }),
    },
    body: JSON.stringify(body),
    signal,
  });
  let response = await send(false);
  if (response.status === 401 && !url.startsWith('https://api.anthropic.com/')) {
    response = await send(true);
  }
  let text = await response.text();
  if (!response.ok && response.status === 400 && body.thinking && /thinking|budget|unsupported|unknown/i.test(text)) {
    const { thinking: _ignored, ...withoutThinking } = body;
    body = withoutThinking;
    response = await send(false);
    if (response.status === 401 && !url.startsWith('https://api.anthropic.com/')) response = await send(true);
    text = await response.text();
  }
  if (!response.ok) {
    throw Error(forModel(`Claude 接口返回 ${response.status}：${text.slice(0, 320) || response.statusText}`, key ? [key] : []));
  }
  return JSON.parse(text) as {
    stop_reason?: string;
    content?: ({ type: 'text'; text: string } | { type: 'tool_use'; id: string; name: string; input: unknown })[];
  };
}

type GeminiPart =
  | { text: string }
  | { functionCall: { name: string; args?: Record<string, unknown> } }
  | { functionResponse: { name: string; response: Record<string, unknown> } };

async function callGemini(url: string, key: string, body: Record<string, unknown>, signal: AbortSignal) {
  const send = (bearer: boolean) => fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(bearer ? { Authorization: 'Bearer ' + key } : { 'x-goog-api-key': key }),
    },
    body: JSON.stringify(body),
    signal,
  });
  let response = await send(false);
  if (response.status === 401 && !url.startsWith('https://generativelanguage.googleapis.com/')) {
    response = await send(true);
  }
  let text = await response.text();
  if (!response.ok && response.status === 400 && body.generationConfig && /thinking/i.test(text)) {
    const { generationConfig: _ignored, ...withoutThinking } = body;
    body = withoutThinking;
    response = await send(false);
    if (response.status === 401 && !url.startsWith('https://generativelanguage.googleapis.com/')) response = await send(true);
    text = await response.text();
  }
  if (!response.ok) {
    throw Error(forModel(`Gemini 接口返回 ${response.status}：${text.slice(0, 320) || response.statusText}`, key ? [key] : []));
  }
  return JSON.parse(text) as {
    candidates?: { content?: { role?: string; parts?: GeminiPart[] } }[];
  };
}

export async function testAiConnection(store: Store, input: z.infer<typeof probeAiInput>) {
  const parsed = probeAiInput.parse(input);
  const started = Date.now();
  const key = await resolveKey(store, parsed.protocol, parsed.baseUrl, parsed.apiKey);
  if (parsed.protocol === 'codex') {
    if (parsed.baseUrl) cleanBaseUrl(parsed.baseUrl, 'https://api.openai.com/v1');
    return {
      ok: true,
      latencyMs: Date.now() - started,
      configOnly: true,
      detail: '仅检查了配置格式，未验证登录状态或实际模型连接',
    };
  }
  const signal = AbortSignal.timeout(20_000);
  const isLocal = /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::|\/|$)/i.test(parsed.baseUrl);
  if (!key && !isLocal) throw Error('请先填写 API Key');

  const model = parsed.model || defaultProviders[parsed.protocol].model;
  if (parsed.protocol === 'openai') {
    const { chat } = resolveOpenAiEndpoints(parsed.baseUrl);
    await callOpenAiChat(chat, key, { model, max_tokens: 16, messages: [{ role: 'user', content: 'Reply with OK' }] }, signal);
  } else if (parsed.protocol === 'openai-responses') {
    const { responses } = resolveOpenAiResponsesEndpoints(parsed.baseUrl);
    await callOpenAiResponses(responses, key, { model, max_output_tokens: 16, input: [{ role: 'user', content: 'Reply with OK' }] }, signal);
  } else if (parsed.protocol === 'azure-openai') {
    const { chat } = resolveAzureEndpoints(parsed.baseUrl, model);
    await callOpenAiChat(chat, key, { model, max_tokens: 16, messages: [{ role: 'user', content: 'Reply with OK' }] }, signal, true);
  } else if (parsed.protocol === 'anthropic') {
    const { messages } = resolveAnthropicEndpoints(parsed.baseUrl);
    await callAnthropic(messages, key, { model, max_tokens: 16, messages: [{ role: 'user', content: 'Reply with OK' }] }, signal);
  } else {
    const { generate } = resolveGeminiEndpoints(parsed.baseUrl, model);
    await callGemini(generate, key, {
      contents: [{ role: 'user', parts: [{ text: 'Reply with OK' }] }],
      generationConfig: { maxOutputTokens: 16 },
    }, signal);
  }
  return { ok: true, latencyMs: Date.now() - started, detail: `${model} 连通正常` };
}

export function extractJsonPayload(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) return trimmed;
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) return fenced[1].trim();
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start >= 0 && end > start) return trimmed.slice(start, end + 1);
  return trimmed;
}

const jsonContractPrompt = [
  '最终输出必须是严格的 JSON 对象（不要包含多余解释），格式如下：',
  '{"proposals":[{"action":"classify_tag|deduplicate_merge|import_asset|fix_config|remove_asset|create_profile|risk_warning","headline":"中文一句话结论","recommendedAction":"建议操作文案","targets":["skill:id 或 mcp:id"],"patchJson":"{\\"...\\":\\"...\\"}","evidence":"诊断依据"}]}',
  '请主动使用可用工具（如 check_path、probe_mcp、read_skill、web_search、fetch_url、preview_github_skill）核实事实后再输出可执行提案。',
].join('\n');

function toGeminiSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === 'additionalProperties') continue;
    if (k === 'type' && typeof v === 'string') out[k] = v.toUpperCase();
    else if (k === 'properties' && v && typeof v === 'object') {
      out[k] = Object.fromEntries(Object.entries(v as Record<string, Record<string, unknown>>).map(([pk, pv]) => [pk, toGeminiSchema(pv)]));
    } else out[k] = v;
  }
  return out;
}

type SavedTurn = { user: string; assistant: string };

async function loadThreadHistory(store: Store, threadId?: string): Promise<{ id: string; turns: SavedTurn[] }> {
  const dir = join(store.workspace, 'threads');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (threadId && /^[0-9a-f-]{36}$/i.test(threadId)) {
    const raw = await notes(join(dir, threadId + '.json'));
    if (raw) {
      const turns = z.array(z.object({ user: z.string(), assistant: z.string() })).safeParse(JSON.parse(raw));
      if (turns.success) return { id: threadId, turns: turns.data.slice(-20) };
    }
  }
  return { id: randomUUID(), turns: [] };
}

async function saveThreadHistory(store: Store, threadId: string, turns: SavedTurn[]) {
  const dir = join(store.workspace, 'threads');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await atomic(join(dir, threadId + '.json'), json(turns.slice(-20)), { mode: 0o600 });
}

const MAX_TOOL_STEPS = 20;

export async function runHttpProtocolAssistant(params: {
  store: Store;
  protocol: Exclude<AiProtocol, 'codex'>;
  baseUrl: string;
  model: string;
  apiKey: string;
  webEnabled: boolean;
  previews: ToolContext['previews'];
  systemPrompt: string;
  contract?: string;
  allowedTools?: string[];
  userPrompt: string;
  secrets: string[];
  threadId?: string;
  signal?: AbortSignal;
  onEvent?: (event: string) => void;
}): Promise<{ threadId: string; finalText: string }> {
  const { store, protocol, baseUrl, apiKey, webEnabled, previews, systemPrompt, userPrompt, secrets, signal } = params;
  const model = params.model || defaultProviders[protocol].model;
  const profile = resolveModelProfile(model, protocol);
  const isLocal = /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::|\/|$)/i.test(baseUrl);
  if (!apiKey && !isLocal) {
    throw Error('未配置 AI 助理 API Key，请先在「AI 设置」中填写并保存');
  }
  const allSecrets = apiKey ? [...secrets, apiKey] : secrets;
  const session = await loadThreadHistory(store, params.threadId);
  const fullSystem = systemPrompt + '\n\n' + (params.contract ?? jsonContractPrompt);
  const timeout = AbortSignal.timeout(180_000);
  const combinedSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const toolSpecs = getAgentToolSpecs(webEnabled).filter(tool => !params.allowedTools || params.allowedTools.includes(tool.name));
  const toolCtx: ToolContext = { store, webEnabled, secrets: allSecrets, previews, signal: combinedSignal };

  const runTool = async (name: string, rawArgs: unknown) => {
    if (!toolSpecs.some(tool => tool.name === name)) return JSON.stringify({ error: '此任务未启用该工具' });
    let args: Record<string, unknown> = {};
    if (typeof rawArgs === 'string') {
      try { args = JSON.parse(rawArgs || '{}'); } catch { args = {}; }
    } else if (rawArgs && typeof rawArgs === 'object') {
      args = rawArgs as Record<string, unknown>;
    }
    const hint = String(args.id ?? args.name ?? args.target ?? args.query ?? args.url ?? '').slice(0, 60);
    params.onEvent?.(`tool.${name}${hint ? ' · ' + hint : ''}`);
    return executeAgentTool(name, args, toolCtx);
  };

  const ctxLabel = profile.contextWindow >= 1_000_000
    ? `${(profile.contextWindow / 1_000_000).toFixed(profile.contextWindow % 1_000_000 ? 2 : 0).replace(/\.?0+$/, '')}M`
    : `${Math.round(profile.contextWindow / 1000)}K`;
  params.onEvent?.(`${protocol}.started · ${model} (${profile.family} · ${ctxLabel})`);

  if (protocol === 'openai' || protocol === 'azure-openai') {
    const { chat } = protocol === 'azure-openai' ? resolveAzureEndpoints(baseUrl, model) : resolveOpenAiEndpoints(baseUrl);
    const messages: Record<string, unknown>[] = [
      { role: 'system', content: fullSystem },
      ...session.turns.flatMap(turn => [
        { role: 'user', content: turn.user },
        { role: 'assistant', content: turn.assistant },
      ]),
      { role: 'user', content: userPrompt },
    ];
    const tools = toolSpecs.map(spec => ({
      type: 'function',
      function: { name: spec.name, description: spec.description, parameters: spec.parameters },
    }));

    for (let step = 0; step < MAX_TOOL_STEPS; step++) {
      let turn: OpenAiChatTurn;
      const effortField = /gpt-?(?:3\.5|4o|4\.1|4-turbo)/i.test(model) ? {} : { reasoning_effort: 'medium' };
      try {
        turn = await callOpenAiChat(chat, apiKey, { model, messages, ...(tools.length ? { tools } : {}), ...effortField }, combinedSignal, protocol === 'azure-openai');
      } catch (err) {
        if (step === 0 && /tool|function/i.test((err as Error).message)) {
          turn = await callOpenAiChat(chat, apiKey, { model, messages, ...effortField }, combinedSignal, protocol === 'azure-openai');
        } else throw Error(forModel((err as Error).message, allSecrets));
      }
      if (turn.toolCalls.length) {
        messages.push({ role: 'assistant', content: turn.content || null, tool_calls: turn.toolCalls });
        for (const call of turn.toolCalls) {
          const content = await runTool(call.function.name, call.function.arguments);
          messages.push({ role: 'tool', tool_call_id: call.id, content });
        }
        continue;
      }
      const finalText = extractJsonPayload(turn.content);
      params.onEvent?.('turn.completed');
      await saveThreadHistory(store, session.id, [...session.turns, { user: userPrompt.slice(0, 32_000), assistant: finalText.slice(0, 64_000) }]);
      return { threadId: session.id, finalText };
    }
    throw Error('AI 工具调用轮次超限');
  }

  if (protocol === 'openai-responses') {
    const { responses } = resolveOpenAiResponsesEndpoints(baseUrl);
    const inputItems: Record<string, unknown>[] = [
      ...session.turns.flatMap(turn => [
        { role: 'user', content: turn.user },
        { role: 'assistant', content: turn.assistant },
      ]),
      { role: 'user', content: userPrompt },
    ];
    const tools = toolSpecs.map(spec => ({
      type: 'function',
      name: spec.name,
      description: spec.description,
      parameters: spec.parameters,
    }));

    for (let step = 0; step < MAX_TOOL_STEPS; step++) {
      const turn = await callOpenAiResponses(responses, apiKey, {
        model,
        instructions: fullSystem,
        input: inputItems,
        ...(toolSpecs.length ? { tools } : {}),
        reasoning: { effort: 'medium' },
      }, combinedSignal).catch(err => {
        throw Error(forModel((err as Error).message, allSecrets));
      });
      if (turn.toolCalls.length) {
        for (const call of turn.toolCalls) {
          inputItems.push({ type: 'function_call', call_id: call.call_id, name: call.name, arguments: call.arguments });
          const content = await runTool(call.name, call.arguments);
          inputItems.push({ type: 'function_call_output', call_id: call.call_id, output: content });
        }
        continue;
      }
      const finalText = extractJsonPayload(turn.text);
      params.onEvent?.('turn.completed');
      await saveThreadHistory(store, session.id, [...session.turns, { user: userPrompt.slice(0, 32_000), assistant: finalText.slice(0, 64_000) }]);
      return { threadId: session.id, finalText };
    }
    throw Error('AI 工具调用轮次超限');
  }

  if (protocol === 'gemini') {
    const { generate } = resolveGeminiEndpoints(baseUrl, model);
    const contents: Record<string, unknown>[] = [
      ...session.turns.flatMap(turn => [
        { role: 'user', parts: [{ text: turn.user }] },
        { role: 'model', parts: [{ text: turn.assistant }] },
      ]),
      { role: 'user', parts: [{ text: userPrompt }] },
    ];
    const tools = [{
      functionDeclarations: toolSpecs.map(spec => ({
        name: spec.name,
        description: spec.description,
        parameters: toGeminiSchema(spec.parameters),
      })),
    }];

    const geminiThinking = /gemini-3/i.test(model)
      ? { thinkingConfig: { thinkingLevel: 'MEDIUM' } }
      : /gemini-2\.5/i.test(model)
        ? { thinkingConfig: { thinkingBudget: 8192 } }
        : undefined;

    for (let step = 0; step < MAX_TOOL_STEPS; step++) {
      const data = await callGemini(generate, apiKey, {
        systemInstruction: { parts: [{ text: fullSystem }] },
        contents,
        ...(toolSpecs.length ? { tools } : {}),
        ...(geminiThinking ? { generationConfig: geminiThinking } : {}),
      }, combinedSignal).catch(err => {
        throw Error(forModel((err as Error).message, allSecrets));
      });
      const parts = data.candidates?.[0]?.content?.parts ?? [];
      const calls = parts.filter((p): p is { functionCall: { name: string; args?: Record<string, unknown> } } => 'functionCall' in p);
      if (calls.length) {
        contents.push({ role: 'model', parts });
        const responses: GeminiPart[] = [];
        for (const call of calls) {
          const content = await runTool(call.functionCall.name, call.functionCall.args ?? {});
          responses.push({
            functionResponse: {
              name: call.functionCall.name,
              response: { content },
            },
          });
        }
        contents.push({ role: 'user', parts: responses });
        continue;
      }
      const text = parts.filter((p): p is { text: string } => 'text' in p && typeof p.text === 'string').map(p => p.text).join('\n');
      const finalText = extractJsonPayload(text);
      params.onEvent?.('turn.completed');
      await saveThreadHistory(store, session.id, [...session.turns, { user: userPrompt.slice(0, 32_000), assistant: finalText.slice(0, 64_000) }]);
      return { threadId: session.id, finalText };
    }
    throw Error('AI 工具调用轮次超限');
  }

  // Anthropic / Claude Messages protocol
  const { messages: endpoint } = resolveAnthropicEndpoints(baseUrl);
  const messages: Record<string, unknown>[] = [
    ...session.turns.flatMap(turn => [
      { role: 'user', content: turn.user },
      { role: 'assistant', content: turn.assistant },
    ]),
    { role: 'user', content: userPrompt },
  ];
  const tools = toolSpecs.map(spec => ({
    name: spec.name,
    description: spec.description,
    input_schema: spec.parameters,
  }));

  const claudeThinking = profile.anthropicMaxTokens > 8_192 ? { thinking: { type: 'enabled', budget_tokens: 4096 } } : {};

  for (let step = 0; step < MAX_TOOL_STEPS; step++) {
    const data = await callAnthropic(endpoint, apiKey, {
      model,
      max_tokens: profile.anthropicMaxTokens,
      system: fullSystem,
      messages,
      ...(toolSpecs.length ? { tools } : {}),
      ...claudeThinking,
    }, combinedSignal).catch(async err => {
      if (profile.anthropicMaxTokens > 8_192 && /max_tokens/i.test((err as Error).message)) {
        return callAnthropic(endpoint, apiKey, {
          model,
          max_tokens: 8_192,
          system: fullSystem,
          messages,
          ...(toolSpecs.length ? { tools } : {}),
        }, combinedSignal);
      }
      throw Error(forModel((err as Error).message, allSecrets));
    });
    const blocks = data.content ?? [];
    const toolUses = blocks.filter((b): b is { type: 'tool_use'; id: string; name: string; input: unknown } => b.type === 'tool_use');
    if (toolUses.length) {
      messages.push({ role: 'assistant', content: blocks });
      const results = [];
      for (const use of toolUses) {
        const content = await runTool(use.name, use.input);
        results.push({ type: 'tool_result', tool_use_id: use.id, content });
      }
      messages.push({ role: 'user', content: results });
      continue;
    }
    const text = blocks.filter((b): b is { type: 'text'; text: string } => b.type === 'text').map(b => b.text).join('\n');
    const finalText = extractJsonPayload(text);
    params.onEvent?.('turn.completed');
    await saveThreadHistory(store, session.id, [...session.turns, { user: userPrompt.slice(0, 32_000), assistant: finalText.slice(0, 64_000) }]);
    return { threadId: session.id, finalText };
  }
  throw Error('AI 工具调用轮次超限');
}
