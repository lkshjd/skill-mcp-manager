import { repairMessage, api, streamApi } from './api';
import { DiscoveryPanel } from './discovery';
import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  Activity,
  AlertCircle,
  AlertTriangle,
  BookOpen,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  Eye,
  Folder,
  History as HistoryIcon,
  KeyRound,
  Layers,
  LayoutGrid,
  Loader2,
  Moon,
  Network,
  Plug,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  ShieldAlert,
  SlidersHorizontal,
  Sparkles,
  Sun,
  Trash2,
  Upload,
  Wrench,
  X,
  Zap,
} from 'lucide-react';
import './style.css';

const SkillReader = React.lazy(() => import('./skill-reader'));

type Asset = {
  id: string;
  name: string;
  description: string;
  summary?: string;
  category?: string;
  addedAt?: string;
  tags?: string[];
  enabled: string[];
  independent?: string[];
  health?: { status: 'healthy' | 'failed'; tools?: string[]; error?: string };
};

type ClientDifference = {
  name: string; agent: string; label: string; managed: boolean; enabled: boolean; fields: string[]; version: string;
};
const fieldLabels: Record<string, string> = {
  transport: '连接方式', command: '启动命令', args: '启动参数', cwd: '工作目录', env: '环境变量',
  url: '服务地址', headers: '请求头', enabled: '启用状态',
};

type View = {
  differences?: ClientDifference[];
  agents: { id: string; label: string; skillToggle: boolean }[];
  skills: Asset[];
  mcps: Asset[];
  profiles: string[];
  secrets: string[];
  gatewayPort?: number;
};

type AiProtocol = 'codex' | 'openai' | 'openai-responses' | 'anthropic' | 'gemini' | 'azure-openai';
type AiView = {
  active: AiProtocol;
  webEnabled: boolean;
  providers: Record<AiProtocol, { baseUrl: string; model: string }>;
  hasKey: Record<AiProtocol, boolean>;
};

type Proposal = {
  id: string;
  headline: string;
  recommendedAction: string;
  riskLevel: 'low' | 'medium' | 'high';
  action: string;
  patch: Record<string, unknown>;
  targets: string[];
  evidence?: string;
};

type SyncPreview = { planId: string; changes: { path: string; change: 'add' | 'remove' | 'update' }[] };
type HistoryEntry = { id: string; label: string; createdAt: string };
type Preview =
  | { kind: 'skill'; url: string; commit: string; skills: { directory: string; name: string; description: string }[] }
  | { kind: 'mcp'; entries: { name: string; config: unknown }[] };

const shortcuts = [
  { label: '一键分类整理', prompt: '将所有未分类或英文分类的资产按用途统一归类为简洁的简体中文分类（2-6字），并补充中文标签和中文一句话摘要' },
  { label: '同类干扰与冗余排查', prompt: '分别在 Skill 内部和 MCP 内部排查触发重叠、功能雷同、指令冲突或没必要同时存在的冗余项（Skill 与 MCP 之间互补不互相判重），对比保留最优项并给出停用或卸载提案' },
  { label: 'MCP 配置体检', prompt: '检查异常或配置有误的 MCP，结合报错信息用中文说明问题并给出修复提案' },
];

const allProtocols: AiProtocol[] = ['codex', 'openai', 'openai-responses', 'anthropic', 'gemini', 'azure-openai'];

const protocolMeta: Record<AiProtocol, { title: string; sub: string; urlPlaceholder: string; keyPlaceholder: string; modelPlaceholder: string }> = {
  codex: {
    title: 'Codex SDK',
    sub: '本机免配 / 自定义端点',
    urlPlaceholder: '留空则复用本机 Codex CLI 登录态',
    keyPlaceholder: 'sk-...（可选）',
    modelPlaceholder: '点击选择或输入，留空用默认',
  },
  openai: {
    title: 'OpenAI Chat',
    sub: '/v1/chat/completions',
    urlPlaceholder: 'https://api.openai.com/v1',
    keyPlaceholder: 'sk-...',
    modelPlaceholder: '如 gpt-4.1 / deepseek-chat',
  },
  'openai-responses': {
    title: 'OpenAI Responses',
    sub: '/v1/responses (GPT-5/Codex)',
    urlPlaceholder: 'https://api.openai.com/v1',
    keyPlaceholder: 'sk-...',
    modelPlaceholder: '如 gpt-5.4 / gpt-5.3-codex / o3',
  },
  anthropic: {
    title: 'Claude Messages',
    sub: '/v1/messages',
    urlPlaceholder: 'https://api.anthropic.com',
    keyPlaceholder: 'sk-ant-...',
    modelPlaceholder: '如 claude-sonnet-4-5',
  },
  gemini: {
    title: 'Google Gemini',
    sub: '/v1beta/...:generateContent',
    urlPlaceholder: 'https://generativelanguage.googleapis.com',
    keyPlaceholder: 'AIza...',
    modelPlaceholder: '如 gemini-2.5-pro / gemini-2.5-flash',
  },
  'azure-openai': {
    title: 'Azure OpenAI',
    sub: 'deployments/... (api-key)',
    urlPlaceholder: 'https://your-resource.openai.azure.com',
    keyPlaceholder: 'Azure API Key',
    modelPlaceholder: '填写 Azure Deployment 部署名称',
  },
};

const protocolPresets: Partial<Record<AiProtocol, { label: string; baseUrl: string; model: string }[]>> = {
  openai: [
    { label: 'OpenAI 官方', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4.1' },
    { label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
    { label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', model: 'openai/gpt-4.1' },
    { label: 'SiliconFlow', baseUrl: 'https://api.siliconflow.cn/v1', model: 'deepseek-ai/DeepSeek-V3' },
    { label: '通义千问', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus' },
    { label: '智谱 GLM', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4.5' },
    { label: 'Moonshot Kimi', baseUrl: 'https://api.moonshot.cn/v1', model: 'kimi-k2-0711-preview' },
    { label: 'Ollama 本地', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5-coder' },
  ],
  'openai-responses': [
    { label: 'OpenAI Responses 官方', baseUrl: 'https://api.openai.com/v1', model: 'gpt-5.4' },
    { label: 'Codex Responses 模板', baseUrl: 'https://api.openai.com/v1', model: 'gpt-5.3-codex' },
  ],
  anthropic: [
    { label: 'Anthropic 官方', baseUrl: 'https://api.anthropic.com', model: 'claude-sonnet-4-5' },
  ],
  gemini: [
    { label: 'Google AI Studio 官方', baseUrl: 'https://generativelanguage.googleapis.com', model: 'gemini-2.5-pro' },
  ],
  'azure-openai': [
    { label: 'Azure 资源模板', baseUrl: 'https://your-resource.openai.azure.com', model: 'gpt-4.1' },
  ],
};

const builtinModels: Record<AiProtocol, string[]> = {
  codex: ['gpt-5.4', 'gpt-5.3-codex', 'gpt-5', 'o3', 'o4-mini', 'gpt-4.1'],
  openai: ['gpt-4.1', 'gpt-4.1-mini', 'gpt-4o', 'o3', 'o4-mini', 'deepseek-chat', 'deepseek-reasoner', 'qwen-plus', 'glm-4.5'],
  'openai-responses': ['gpt-5.4', 'gpt-5.3-codex', 'gpt-5', 'gpt-5-mini', 'o3', 'o4-mini', 'gpt-4.1'],
  anthropic: ['claude-sonnet-4-5', 'claude-opus-4-5', 'claude-3-7-sonnet-latest', 'claude-3-5-haiku-latest'],
  gemini: ['gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-2.0-flash'],
  'azure-openai': ['gpt-4.1', 'gpt-4.1-mini', 'gpt-4o', 'o3-mini'],
};

const riskNames: Record<Proposal['riskLevel'], string> = {
  low: '低风险',
  medium: '中风险',
  high: '高风险',
};

const actionNames: Record<string, string> = {
  classify_tag: '分类打标',
  deduplicate_merge: '去重停用',
  import_asset: '导入安装',
  fix_config: '配置修复',
  remove_asset: '卸载清理',
  create_profile: '创建场景',
  risk_warning: '待核查',
};

function matchModelPresetLabel(model: string, protocol: AiProtocol): string {
  const normalized = model.trim().toLowerCase().replace(/^(?:models\/|[^/]+\/)/, '');
  if (normalized) {
    if (normalized.includes('gemini')) return 'Gemini · 1M 上下文 · 64K 输出（不额外限流）';
    if (normalized.includes('claude')) {
      if (/claude-(?:[5-9]|(?:sonnet|opus|haiku)-4[.-][6-9]|4[.-][6-9])/.test(normalized)) {
        return 'Claude · 1M 上下文 · 64K 输出';
      }
      if (/claude-3[.-]5/.test(normalized)) return 'Claude 3.5 · 200K 上下文 · 8K 输出';
      return 'Claude 4 / 4.5 · 200K 上下文 · 64K 输出';
    }
    if (normalized.includes('deepseek')) {
      if (/deepseek-(?:v[4-9]|r[2-9])/.test(normalized)) return 'DeepSeek · 1M 上下文（原生输出不限流）';
      return 'DeepSeek · 128K 上下文（原生输出不限流）';
    }
    if (/gpt-?4\.1/.test(normalized)) return 'GPT-4.1 · 1M 上下文 · 32K 输出（不额外限流）';
    if (/gpt-?(?:5\.[4-9]|[6-9])/.test(normalized)) return 'GPT-5.4+ · 1.05M 上下文 · 128K 输出（不额外限流）';
    if (/gpt-?5|codex/.test(normalized)) return 'GPT-5 / Codex · 400K 上下文 · 128K 输出（不额外限流）';
    if (/^o[134](?:$|[-._])/.test(normalized)) return 'OpenAI o3 / o4 · 200K 上下文 · 100K 输出（不额外限流）';
    if (/gpt-?4o|gpt-?4-turbo/.test(normalized)) return 'GPT-4o · 128K 上下文 · 16K 输出（不额外限流）';
    if (/(?:qwen|glm|kimi|moonshot)/.test(normalized)) return '长上下文模型 · 128K 上下文（不额外限流）';
  }
  if (protocol === 'gemini') return 'Gemini · 1M 上下文 · 64K 输出（不额外限流）';
  if (protocol === 'anthropic') return 'Claude 4 / 4.5 · 200K 上下文 · 64K 输出';
  if (protocol === 'codex' || protocol === 'openai-responses') return 'GPT-5.4+ · 1.05M 上下文 · 128K 输出（不额外限流）';
  return '通用模型 · 128K 上下文（不额外限流）';
}

function previewEndpoint(protocol: AiProtocol, raw: string, model: string): string {
  const clean = raw.trim().replace(/\/+$/, '');
  if (protocol === 'codex') return clean || '使用本机 ~/.codex 默认登录会话';
  if (protocol === 'openai') {
    const base = clean || 'https://api.openai.com/v1';
    if (/\/chat\/completions$/i.test(base)) return base;
    try {
      const parsed = new URL(base);
      const path = parsed.pathname.replace(/\/+$/, '');
      return (!path ? base + '/v1' : base) + '/chat/completions';
    } catch {
      return base + '/chat/completions';
    }
  }
  if (protocol === 'openai-responses') {
    const base = clean || 'https://api.openai.com/v1';
    if (/\/responses$/i.test(base)) return base;
    try {
      const parsed = new URL(base);
      const path = parsed.pathname.replace(/\/+$/, '');
      return (!path ? base + '/v1' : base) + '/responses';
    } catch {
      return base + '/responses';
    }
  }
  if (protocol === 'gemini') {
    const base = clean || 'https://generativelanguage.googleapis.com';
    if (/:generateContent$/i.test(base)) return base;
    const m = (model.trim() || 'gemini-2.5-pro').replace(/^models\//i, '');
    const root = /\/v1(?:beta|alpha)?$/i.test(base) ? base : base + '/v1beta';
    return `${root}/models/${m}:generateContent`;
  }
  if (protocol === 'azure-openai') {
    const base = clean || 'https://<your-resource>.openai.azure.com';
    if (/\/chat\/completions/i.test(base)) return base;
    if (/\/openai\/v1$/i.test(base)) return base + '/chat/completions';
    const dep = model.trim() || '<deployment>';
    const root = /\/openai$/i.test(base) ? base : base + '/openai';
    return `${root}/deployments/${dep}/chat/completions?api-version=2024-10-21`;
  }
  const base = clean || 'https://api.anthropic.com';
  if (/\/messages$/i.test(base)) return base;
  return (/\/v\d+$/i.test(base) ? base : base + '/v1') + '/messages';
}

function initialTheme(): 'light' | 'dark' {
  const saved = localStorage.getItem('smm-theme');
  if (saved === 'light' || saved === 'dark') return saved;
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

const defaultAiView: AiView = {
  active: 'codex',
  webEnabled: true,
  providers: {
    codex: { baseUrl: '', model: '' },
    openai: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4.1' },
    'openai-responses': { baseUrl: 'https://api.openai.com/v1', model: 'gpt-5.4' },
    anthropic: { baseUrl: 'https://api.anthropic.com', model: 'claude-sonnet-4-5' },
    gemini: { baseUrl: 'https://generativelanguage.googleapis.com', model: 'gemini-2.5-pro' },
    'azure-openai': { baseUrl: '', model: 'gpt-4.1' },
  },
  hasKey: {
    codex: false,
    openai: false,
    'openai-responses': false,
    anthropic: false,
    gemini: false,
    'azure-openai': false,
  },
};

const emptyKeyMap = (): Record<AiProtocol, string> => ({
  codex: '',
  openai: '',
  'openai-responses': '',
  anthropic: '',
  gemini: '',
  'azure-openai': '',
});

const emptyModelsMap = (): Record<AiProtocol, string[]> => ({
  codex: [],
  openai: [],
  'openai-responses': [],
  anthropic: [],
  gemini: [],
  'azure-openai': [],
});

const AI_DRAFT_STORAGE_KEY = 'smm-ai-draft-v1';

function loadSavedAiDraft(): Pick<AiView, 'active' | 'providers'> & { webEnabled?: boolean } | undefined {
  try {
    const raw = sessionStorage.getItem(AI_DRAFT_STORAGE_KEY);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw);
    if (parsed && parsed.active && parsed.providers) return parsed;
  } catch { /* ignore */ }
  return undefined;
}

function saveSessionAiDraft(draft?: Pick<AiView, 'active' | 'providers' | 'webEnabled'>) {
  try {
    if (!draft) sessionStorage.removeItem(AI_DRAFT_STORAGE_KEY);
    else sessionStorage.setItem(AI_DRAFT_STORAGE_KEY, JSON.stringify({ active: draft.active, webEnabled: draft.webEnabled, providers: draft.providers }));
  } catch { /* ignore */ }
}

type RepairPlan = { id: string; ticket: string; plan: Proposal };
type RepairOutcome = RepairPlan | { id: string; reason: string };
const canRepair = (item: Proposal) => ['risk_warning', 'fix_config', 'deduplicate_merge'].includes(item.action);

function RepairDialog({ results, proposals, cancel, apply }: {
  results: RepairOutcome[];
  proposals: Proposal[];
  cancel: () => void;
  apply: (plans: RepairPlan[]) => void;
}) {
  const [approved, setApproved] = useState<string[]>([]);
  const plans = results.filter((r): r is RepairPlan => 'ticket' in r);
  const selected = plans.length === 1 ? plans : plans.filter(r => approved.includes(r.id));
  return (
    <div className="overlay confirm" onClick={cancel}>
      <section className="card repair-review" role="alertdialog" aria-modal="true" aria-label="确认修复" onClick={e => e.stopPropagation()}>
        <div className="confirm-head"><ShieldAlert size={18} /><h2>确认修复</h2></div>
        <p>请核对实际变更。{plans.some(r => r.plan.action === 'fix_config') && '验证 MCP 会运行下方本地命令或连接远程地址，并使用所列凭据。握手失败不会写入该方案。'}成功后将关闭对应问题，可在时光机回滚。</p>
        {results.map(result => (
          <div key={result.id} className="repair-item">
            <strong>{proposals.find(p => p.id === result.id)?.headline}</strong>
            {'reason' in result ? <p>无法修复：{result.reason}</p> : <>
              <p>{actionNames[result.plan.action]} · {result.plan.recommendedAction}</p>
              <pre className="install-config">{JSON.stringify(result.plan.patch, null, 2)}</pre>
              {plans.length > 1 && <label><input type="checkbox" checked={approved.includes(result.id)}
                onChange={e => setApproved(e.target.checked ? [...approved, result.id] : approved.filter(id => id !== result.id))} /> 已核对，同意执行此项</label>}
            </>}
          </div>
        ))}
        <div className="buttons">
          <button autoFocus onClick={cancel}>取消</button>
          <button className="primary" disabled={!selected.length} onClick={() => apply(selected)}>确认修复 ({selected.length})</button>
        </div>
      </section>
    </div>
  );
}

function App() {
  const [theme, setTheme] = useState<'light' | 'dark'>(initialTheme);
  const [data, setData] = useState<View>();
  const [ai, setAi] = useState<AiView>(defaultAiView);
  const [aiDraft, setAiDraft] = useState<AiView>(() => {
    const cached = loadSavedAiDraft();
    return cached
      ? {
          ...defaultAiView,
          webEnabled: cached.webEnabled ?? defaultAiView.webEnabled,
          active: allProtocols.includes(cached.active) ? cached.active : 'codex',
          providers: { ...defaultAiView.providers, ...cached.providers },
        }
      : defaultAiView;
  });
  const [aiDirty, setAiDirty] = useState<boolean>(() => Boolean(loadSavedAiDraft()));
  const aiDirtyRef = useRef(aiDirty);
  aiDirtyRef.current = aiDirty;
  const [aiKeyInputs, setAiKeyInputs] = useState<Record<AiProtocol, string>>(emptyKeyMap);
  const [modelOptions, setModelOptions] = useState<Record<AiProtocol, string[]>>(emptyModelsMap);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [modelFilterActive, setModelFilterActive] = useState(false);
  const comboRef = useRef<HTMLDivElement>(null);
  const modelInputRef = useRef<HTMLInputElement>(null);
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string }>();
  const overlayMouseDown = useRef(false);
  const confirmMouseDown = useRef(false);

  const [scope, setScope] = useState<'all' | 'skill' | 'mcp'>('all');
  const [category, setCategory] = useState('');
  const [importTab, setImportTab] = useState<'discover' | 'paste'>('discover');
  const [classification, setClassification] = useState<{ kind: 'skill' | 'mcp'; id: string; category: string }[]>();
  const [filter, setFilter] = useState('');
  const [reading, setReading] = useState<Asset>();
  const [panel, setPanel] = useState<'assistant' | 'ai' | 'import' | 'history' | 'vault' | 'check' | 'reader'>();
  const [busy, setBusy] = useState('');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [warnings, setWarnings] = useState<string[]>([]);
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [proposals, setProposals] = useState<Proposal[]>([]);
  const [selectedProposals, setSelectedProposals] = useState<string[]>([]);
  const [repairs, setRepairs] = useState<RepairOutcome[]>();
  const [repairNotes, setRepairNotes] = useState<Record<string, string>>({});
  const [trace, setTrace] = useState<string[]>([]);
  const [thread, setThread] = useState<string>();
  const [prompt, setPrompt] = useState('');
  const [pasted, setPasted] = useState('');
  const [input, setInput] = useState<Preview>();
  const [selection, setSelection] = useState(0);
  const [importName, setImportName] = useState('');
  const [secretName, setSecretName] = useState('');
  const [secret, setSecret] = useState('');
  const [profileName, setProfileName] = useState('');
  const [gatewayPort, setGatewayPort] = useState(3050);
  const [preview, setPreview] = useState<SyncPreview>();
  const [pending, setPending] = useState<{ text: string; action: () => void }>();

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem('smm-theme', theme);
  }, [theme]);

  const reload = async () => {
    const [nextView, nextProposals, nextAi] = await Promise.all([
      api<View>('view'),
      api<Proposal[]>('proposals'),
      api<AiView>('ai'),
    ]);
    setData(nextView);
    setProposals(nextProposals);
    setSelectedProposals(prev => prev.filter(id => nextProposals.some(p => p.id === id)));
    setAi(nextAi);
    setAiDraft(prev => (aiDirtyRef.current ? { ...prev, hasKey: nextAi.hasKey } : nextAi));
  };

  useEffect(() => {
    void reload().catch(e => setError((e as Error).message));
  }, []);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.isComposing) return;
      if (modelMenuOpen) {
        setModelMenuOpen(false);
        setModelFilterActive(false);
        return;
      }
      const target = event.target as HTMLElement | null;
      if (target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) {
        target.blur();
        return;
      }
      if (repairs) setRepairs(undefined);
      else if (classification) setClassification(undefined);
      else if (pending) setPending(undefined);
      else setPanel(undefined);
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [pending, modelMenuOpen, classification, repairs]);

  useEffect(() => {
    if (!modelMenuOpen) return;
    function onPointerDown(event: MouseEvent) {
      if (comboRef.current && !comboRef.current.contains(event.target as Node)) {
        setModelMenuOpen(false);
        setModelFilterActive(false);
      }
    }
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, [modelMenuOpen]);

  useEffect(() => {
    if (!message || busy || error) return;
    const timer = setTimeout(() => setMessage(''), 4200);
    return () => clearTimeout(timer);
  }, [message, busy, error]);

  async function work(label: string, action: () => Promise<unknown>, success?: string) {
    setBusy(label);
    setMessage('');
    setError('');
    try {
      await action();
      if (success) setMessage(success);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy('');
    }
  }

  function openAiSettings() {
    if (!aiDirtyRef.current) setAiDraft(ai);
    setPanel('ai');
  }

  function resetAiDraft() {
    setAiDraft(ai);
    setAiKeyInputs(emptyKeyMap());
    setAiDirty(false);
    saveSessionAiDraft(undefined);
    setTestResult(undefined);
  }

  async function analyze(text: string) {
    if (!text.trim()) return;
    setPanel('assistant');
    setTrace([]);
    const baseLabel = 'AI 助理正在分析资产';
    await work(
      baseLabel,
      async () => {
        await streamApi('assistant', { prompt: text, threadId: thread, locale: document.documentElement.lang || 'zh-CN' }, async (event, output) => {
          if (event === 'trace') {
            setTrace(items => [...items.slice(-99), output]);
            setBusy(`${baseLabel} · ${String(output).slice(0, 48)}`);
          }
          if (event === 'result') {
            setThread(output.threadId);
            await reload();
            setSelectedProposals([]);
            setMessage(output.proposals.length ? `分析已完成，新增 ${output.proposals.length} 条提案待审阅` : '分析已完成，未生成新提案');
          }
        });
      },
    );
  }

  function reviewClient(diff: ClientDifference) {
    const fields = diff.fields.map(key => fieldLabels[key] ?? key).join('、') || '客户端特有选项或配置格式';
    setPending({
      text: `${diff.label} 的 ${diff.name} ${diff.managed ? '已在外部修改' : '尚未接管'}。与管理器记录不同的项：${fields}。采用本机配置（${diff.enabled ? '已启用' : '已停用'}）？仅更新该客户端的管理记录，不改写配置文件。取消则保持现状。`,
      action: () => void work('采用本机配置', async () => {
        await api('mcp/adopt', { name: diff.name, agent: diff.agent, version: diff.version });
        setWarnings(prev => prev.filter(line => !line.startsWith(`${diff.label} MCP 配置冲突：${diff.name}，`)));
        await reload();
      }, `已保留 ${diff.label} 的 ${diff.name} 配置`),
    });
  }

  const items = [
    ...(data?.skills ?? []).map(item => ({ ...item, kind: 'skill' as const })),
    ...(data?.mcps ?? []).map(item => ({ ...item, kind: 'mcp' as const })),
  ];
  const inboxCount = items.filter(item => item.category === '新添加').length;
  const categories = [...new Set(items.map(item => item.category || '未分类'))].filter(name => name !== '新添加').sort();
  useEffect(() => {
    if (category && category !== '异常项' && data && !items.some(item => (item.category || '未分类') === category)) setCategory('');
  }, [category, data]);
  async function showInbox() {
    await reload();
    setCategory('新添加');
    setScope('all');
    setFilter('');
    setPanel(undefined);
  }
  function suggestCategories() {
    void work('正在整理新添加资产', async () => {
      await streamApi('inbox/classify', {}, (event, result) => {
        if (event !== 'result') return;
        if (!result.length) throw Error('没有生成分类建议');
        setClassification(result);
      });
    });
  }
  function applyClassification() {
    void work('归入正式分类', async () => {
      await api('inbox/category', classification);
      setClassification(undefined);
      await reload();
    }, '已归入正式分类');
  }
  const failedCount = items.filter(item => item.health?.status === 'failed').length;
  const filtered = items.filter(
    item =>
      (scope === 'all' || scope === item.kind) &&
      (!category || (category === '异常项' ? item.health?.status === 'failed' : category === (item.category || '未分类'))) &&
      [item.name, item.id, item.summary, item.description, ...(item.tags ?? [])]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
        .includes(filter.toLowerCase()),
  );

  const locked = Boolean(busy);
  const lowRiskCount = proposals.filter(item => item.riskLevel === 'low').length;

  const choose = (value: Preview, index: number) => {
    setInput(value);
    setSelection(index);
    const name =
      (value.kind === 'mcp'
        ? value.entries[index]?.name
        : value.skills[index]?.directory?.split('/').at(-1) || value.url.split('/').at(-1)) ?? '';
    setImportName(name.replace(/\.git$/, '').replace(/[^a-zA-Z0-9_-]/g, '-'));
  };

  function reportRepairs(completed: number, unchanged: string[], failures: Record<string, string>) {
    const entries = Object.entries(failures);
    setRepairNotes(failures);
    const reasons = entries.map(([id, reason]) => {
      const proposal = proposals.find(item => item.id === id);
      const target = proposal?.targets.join('、') || proposal?.headline;
      return target ? `${target}：${reason}` : reason;
    });
    const feedback = repairMessage(completed, completed + unchanged.length + entries.length, unchanged, reasons[0]);
    if (entries.length) setError(feedback);
    else setMessage(feedback);
  }

  async function fixWithAi(targetsToFix: Proposal[]) {
    if (!targetsToFix.length) return;
    if (targetsToFix.length > 30) { setError('每次最多修复 30 条问题'); return; }
    setTrace([]);
    await work('准备修复方案', async () => {
      await streamApi('repair', { ids: targetsToFix.map(p => p.id) }, (event, output) => {
        if (event === 'trace') {
          setTrace(items => [...items.slice(-99), output]);
          setBusy(`正在查证选中问题 · ${String(output).slice(0, 48)}`);
        }
        if (event === 'result') {
          const results: RepairOutcome[] = output;
          if (results.some(r => 'ticket' in r)) { setRepairNotes({}); setRepairs(results); }
          else reportRepairs(0, [], Object.fromEntries(results.flatMap(r => 'reason' in r ? [[r.id, r.reason]] : [])));
        }
      });
    });
  }

  async function applyRepairs(plans: RepairPlan[]) {
    const failures: Record<string, string> = Object.fromEntries((repairs ?? []).flatMap(r => 'reason' in r ? [[r.id, r.reason]] : []));
    const unchanged: string[] = [];
    setRepairs(undefined);
    await work('执行修复', async () => {
      let completed = 0;
      for (const [index, plan] of plans.entries()) {
        setBusy(`正在验证并修复 ${index + 1}/${plans.length}`);
        try {
          const result = await api<{ applied: number; alreadyDisabled?: string[] }>('repair/apply', { ticket: plan.ticket });
          if (!result.applied && result.alreadyDisabled?.length) {
            unchanged.push(result.alreadyDisabled.join('、'));
            continue;
          }
          if (result.applied !== 1) throw Error('方案未应用，请刷新后重试');
          completed++;
        } catch (error) {
          failures[plan.id] = (error as Error).message;
        }
      }
      await reload();
      setSelectedProposals([]);
      reportRepairs(completed, unchanged, failures);
    });
  }

  async function handleDecision(ids: string[], mode: 'ignore' | 'apply' | 'low', successText: string) {
    await work(
      mode === 'ignore' ? '关闭提案' : '执行提案',
      async () => {
        const result = await api<{ applied: number; warnings?: string[] }>('decision', { ids, mode });
        if (result.warnings?.length) setWarnings(result.warnings);
        await reload();
        setMessage(result.applied ? successText : '没有可处理的提案，列表已刷新');
      },
    );
  }

  const activeProvider = ai.providers[ai.active];
  const activeSummary =
    ai.active === 'codex'
      ? `Codex SDK · ${activeProvider.model || '本机默认'}`
      : `${protocolMeta[ai.active].title} · ${activeProvider.model || '默认模型'}`;

  const draftProto = aiDraft.active;
  const draftProvider = aiDraft.providers[draftProto] ?? defaultAiView.providers[draftProto];
  const aiKeyInput = aiKeyInputs[draftProto];
  const hasUnsavedKey = Object.values(aiKeyInputs).some(Boolean);
  const isAiModified = aiDirty || hasUnsavedKey;
  const currentModelPool = modelOptions[draftProto].length ? modelOptions[draftProto] : builtinModels[draftProto];
  const visibleModels = modelFilterActive && draftProvider.model.trim()
    ? currentModelPool.filter(m => m.toLowerCase().includes(draftProvider.model.trim().toLowerCase()))
    : currentModelPool;

  const updateDraftField = (field: 'baseUrl' | 'model', value: string) => {
    setTestResult(undefined);
    setAiDirty(true);
    setAiDraft(prev => {
      const next = {
        ...prev,
        providers: {
          ...prev.providers,
          [draftProto]: { ...prev.providers[draftProto], [field]: value },
        },
      };
      saveSessionAiDraft(next);
      return next;
    });
  };

  const drawerHeader = {
    assistant: { title: 'AI 助理', icon: <Sparkles size={17} /> },
    ai: { title: 'AI 模型与协议设置', icon: <SlidersHorizontal size={17} /> },
    import: { title: '导入资产', icon: <Upload size={17} /> },
    history: { title: '时光机快照', icon: <HistoryIcon size={17} /> },
    vault: { title: '凭据库', icon: <KeyRound size={17} /> },
    reader: { title: 'Skill 内容', icon: <BookOpen size={17} /> },
    check: { title: '同步预览', icon: <Eye size={17} /> },
  };

  // A running server can serve a rebuilt UI while still using the previous registry schema.
  // Do not allow that server to save a registry without per-client configuration.
  if (!data || !Array.isArray(data.differences)) {
    const loading = !data && !error;
    return (
      <main className="empty" role={loading ? 'status' : 'alert'}>
        <div className="empty-icon">{loading ? <RefreshCw className="spin" /> : <AlertTriangle />}</div>
        <h2>{loading ? '正在读取资产…' : data ? '后台版本过旧，已暂停操作' : '无法读取资产'}</h2>
        {!loading && <>
          <p>{data ? `端口 ${window.location.port} 的后台不支持 MCP 独立配置。请重启管理器，并打开新服务打印的地址。` : error}</p>
          <button onClick={() => window.location.reload()}>重新加载</button>
        </>}
      </main>
    );
  }

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <div className="brand-mark" aria-hidden="true">
            <Layers size={17} strokeWidth={2.2} />
          </div>
          <div className="brand-title">
            <span>Skill &amp; MCP</span>
            <span className="brand-badge">Studio</span>
          </div>
        </div>
        <div className="top-actions">
          <button
            className="quiet"
            onClick={() => {
              setPanel('history');
              void work('读取快照', async () => setHistory(await api('history')));
            }}
          >
            <HistoryIcon size={15} />
            <span className="hide-sm">时光机</span>
          </button>
          <button className="quiet" onClick={() => setPanel('vault')}>
            <KeyRound size={15} />
            <span className="hide-sm">凭据库</span>
          </button>
          <button className="quiet" onClick={openAiSettings} title={`当前引擎：${activeSummary}`}>
            <SlidersHorizontal size={15} />
            <span className="hide-sm">AI 设置</span>
          </button>
          <div className="divider-v" aria-hidden="true" />
          <button
            className="quiet icon-only"
            aria-label={theme === 'dark' ? '切换到浅色模式' : '切换到深色模式'}
            title={theme === 'dark' ? '切换到浅色模式' : '切换到深色模式'}
            onClick={() => setTheme(current => (current === 'dark' ? 'light' : 'dark'))}
          >
            {theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />}
          </button>
          <button
            className="ai-btn"
            onClick={() => {
              setPanel('assistant');
              void work('读取提案', async () => setProposals(await api('proposals')));
            }}
          >
            <Sparkles size={15} />
            <span>AI 助理</span>
            {proposals.length > 0 && <span className="badge-count">{proposals.length}</span>}
          </button>
        </div>
      </header>

      <aside className="sidebar">
        <section className="side-section">
          <span className="eyelabel">场景套件</span>
          <div className="side-card">
            <select
              id="profile"
              aria-label="切换场景 Profile"
              value=""
              disabled={locked}
              onChange={event => {
                const name = event.target.value;
                if (name) {
                  setPending({
                    text: `同步场景「${name}」的所有客户端开关？`,
                    action: () => {
                      void work(
                        '切换场景',
                        async () => {
                          await api('profile', { name });
                          await reload();
                        },
                        `已切换到场景「${name}」`,
                      );
                    },
                  });
                }
              }}
            >
              <option value="">切换 Profile…</option>
              {data?.profiles.map(name => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
            <form
              className="inline-form"
              onSubmit={e => {
                e.preventDefault();
                void work(
                  '保存场景',
                  async () => {
                    await api('profile', { name: profileName, save: true });
                    setProfileName('');
                    await reload();
                  },
                  '当前矩阵已保存为场景',
                );
              }}
            >
              <input
                aria-label="新场景名称"
                placeholder="保存为新场景，如 daily"
                value={profileName}
                onChange={e => setProfileName(e.target.value)}
                required
              />
              <button disabled={locked || !profileName.trim()} title="保存当前场景">
                <Save size={13} />
              </button>
            </form>
          </div>
        </section>

        <section className="side-section">
          <span className="eyelabel">MCP 模式</span>
          <div className="side-card">
            <div className="mode-header">
              <span className="mode-pill">
                <i className={data?.gatewayPort ? 'dot accent' : 'dot ok'} />
                {data?.gatewayPort ? `1MCP 网关 · :${data.gatewayPort}` : '原生配置同步'}
              </span>
              <Network size={14} className="muted" />
            </div>
            <form
              className="inline-form"
              onSubmit={event => {
                event.preventDefault();
                const port = data?.gatewayPort ? undefined : gatewayPort;
                setPending({
                  text: port ? `切换到端口 ${port} 上的本地 1MCP 聚合网关？` : '恢复各客户端的原生 MCP 配置条目？',
                  action: () => {
                    void work(
                      '切换 MCP 模式',
                      async () => {
                        await api('gateway', { port });
                        await reload();
                      },
                      port ? '已切换至 1MCP 网关模式' : '已恢复原生配置同步',
                    );
                  },
                });
              }}
            >
              {!data?.gatewayPort && (
                <input
                  aria-label="1MCP 监听端口"
                  type="number"
                  min={1024}
                  max={65535}
                  required
                  value={gatewayPort}
                  onChange={e => setGatewayPort(Number(e.target.value))}
                />
              )}
              <button disabled={locked || !data}>{data?.gatewayPort ? '切回原生模式' : '接入 1MCP'}</button>
            </form>
            <span className="side-hint">
              {data?.gatewayPort ? '客户端仅连 1MCP 单入口，按矩阵标签过滤工具。' : '零后台进程，直接无损同步到各客户端。'}
            </span>
          </div>
        </section>

        <section className="side-section">
          <span className="eyelabel">资产分类</span>
          <nav className="navigation" aria-label="资产分类">
            <button className={category === '' ? 'nav active' : 'nav'} onClick={() => setCategory('')}>
              <span className="nav-left">
                <LayoutGrid size={14} />
                <span>全部资产</span>
              </span>
              <span className="nav-count">{items.length}</span>
            </button>
            {inboxCount > 0 && (
              <button className={'nav inbox-nav' + (category === '新添加' ? ' active' : '')} onClick={() => { setCategory('新添加'); setScope('all'); setFilter(''); }}>
                <span className="nav-left"><Sparkles size={14} /> 新添加</span><span className="nav-count">{inboxCount}</span>
              </button>
            )}
            {categories.map(name => {
              const count = items.filter(item => name === (item.category || '未分类')).length;
              return (
                <button className={category === name ? 'nav active' : 'nav'} key={name} onClick={() => setCategory(name)}>
                  <span className="nav-left">
                    <Folder size={14} />
                    <span>{name}</span>
                  </span>
                  <span className="nav-count">{count}</span>
                </button>
              );
            })}
            <button className={category === '异常项' ? 'nav active' : 'nav'} onClick={() => setCategory('异常项')}>
              <span className="nav-left">
                <AlertCircle size={14} />
                <span>异常项</span>
              </span>
              <span className={failedCount > 0 ? 'nav-count danger' : 'nav-count'}>{failedCount}</span>
            </button>
          </nav>
        </section>
      </aside>

      <main>
        <div className="page-heading">
          <div>
            <h1>{category || '资产矩阵'}</h1>
            <div className="stats-strip">
              <span className="stat-chip">
                <BookOpen size={12} /> Skills <strong>{data?.skills.length ?? 0}</strong>
              </span>
              <span className="stat-chip">
                <Plug size={12} /> MCP <strong>{data?.mcps.length ?? 0}</strong>
              </span>
              <span className="stat-chip">
                已接入客户端 <strong>{data?.agents.length ?? 0}</strong>
              </span>
            </div>
          </div>
          <div className="buttons">
            <button
              disabled={locked}
              onClick={() =>
                void work(
                  '扫描本机资产',
                  async () => {
                    const result = await api<{ warnings: string[] }>('scan', {});
                    setWarnings(result.warnings);
                    await reload();
                  },
                  '本机资产扫描完成',
                )
              }
            >
              <RefreshCw size={14} className={busy === '扫描本机资产' ? 'spin' : undefined} />
              <span>扫描本机</span>
            </button>
            <button
              disabled={locked}
              onClick={() => {
                setPanel('check');
                setPreview(undefined);
                void work('生成同步预览', async () => setPreview(await api<SyncPreview>('check')));
              }}
            >
              <Eye size={14} />
              <span>同步预览</span>
            </button>
            <button
              className="primary"
              disabled={locked}
              onClick={() => {
                setInput(undefined);
                setImportTab('discover');
                setPanel('import');
              }}
            >
              <Plus size={15} />
              <span>导入资产</span>
            </button>
          </div>
        </div>

        {category === '新添加' && <div className="inbox-banner">
          <span>勾选下方开关分发给对应 Agent，配置完成后可移出「新添加」。</span>
          <button disabled={locked} onClick={suggestCategories}><Sparkles size={14} /> 一键归入正式分类</button>
        </div>}
        <div className="matrix">
          <div className="toolbar">
            <div className="tabs" role="group" aria-label="资产类型">
              {(['all', 'skill', 'mcp'] as const).map(tab => (
                <button key={tab} aria-pressed={tab === scope} onClick={() => setScope(tab)}>
                  {tab === 'all' ? '全部' : tab === 'skill' ? 'Skills' : 'MCP'}
                </button>
              ))}
            </div>
            <div className="search-wrap">
              <Search size={14} className="search-icon" />
              <input
                className="search"
                type="text"
                aria-label="搜索资产"
                placeholder="搜索名称、用途或标签…"
                value={filter}
                onChange={e => setFilter(e.target.value)}
              />
              {filter && (
                <button className="search-clear" type="button" aria-label="清除搜索" onClick={() => setFilter('')}>
                  <X size={13} />
                </button>
              )}
            </div>
          </div>

          {filtered.length > 0 ? (
            <div className="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th scope="col">资产</th>
                    <th scope="col">内容 / 状态</th>
                    {data?.agents.map(agent => (
                      <th scope="col" key={agent.id}>
                        {agent.label}
                      </th>
                    ))}
                    <th scope="col">操作</th>
                  </tr>
                </thead>
                <tbody>
                  {filtered.map(item => (
                    <tr key={item.kind + item.id}>
                      <td>
                        <div className="asset">
                          <span aria-hidden="true" className={'asset-icon ' + item.kind}>
                            {item.kind === 'skill' ? <BookOpen size={15} /> : <Plug size={15} />}
                          </span>
                          <div className="asset-body">
                            <div className="asset-title-row">
                              <strong>{item.name}</strong>
                              {!!item.independent?.length && <span className="tag-pill cat" title="探测与 AI 配置修复针对默认配置，不覆盖独立配置">
                                独立配置：{item.independent.map(id => data?.agents.find(a => a.id === id)?.label ?? id).join('、')}
                              </span>}
                              {item.kind === 'mcp' && data?.differences?.filter(d => d.name === item.id).map(diff => (
                                <button key={diff.agent} className="health failed" disabled={locked} onClick={() => reviewClient(diff)}>
                                  {diff.label} · {diff.managed ? '核对差异' : '待接管'}
                                </button>
                              ))}
                              {item.category && <span className="tag-pill cat">{item.category}</span>}
                              {(item.tags ?? []).slice(0, 2).map(tag => (
                                <span className="tag-pill" key={tag}>
                                  {tag}
                                </span>
                              ))}
                            </div>
                            <small title={item.summary || item.description}>
                              {item.summary || item.description || (item.kind === 'skill' ? 'Skill 指令包' : 'MCP Server')}
                            </small>
                          </div>
                        </div>
                      </td>
                      <td>
                        {item.kind === 'skill' ? (
                          <button className="health" aria-label={'查看内容：' + item.name} onClick={() => {
                            setReading(item);
                            setPanel('reader');
                          }}>
                            <Eye size={13} /> 查看内容
                          </button>
                        ) : (
                          <button
                            className={'health ' + (item.health?.status ?? '')}
                            disabled={locked}
                            title={item.health?.error || item.health?.tools?.join(', ') || '点击探测 MCP 连通性'}
                            aria-label={'探测 ' + item.name}
                            onClick={() =>
                              setPending({
                                text: `探测「${item.name}」连通性？本地 stdio MCP 将临时启动对应进程。`,
                                action: () =>
                                  void work('探测 MCP', async () => {
                                    const result = await api<{ status: string; tools?: string[]; message?: string }>('probe', {
                                      name: item.id,
                                    });
                                    await reload();
                                    if (result.status === 'failed') throw Error(result.message || '握手失败');
                                    setMessage(`探测通过 · 发现 ${result.tools?.length ?? 0} 个工具`);
                                  }),
                              })
                            }
                          >
                            <Activity size={12} />
                            <span>
                              {item.health?.status === 'healthy'
                                ? `正常 · ${item.health.tools?.length ?? 0}`
                                : item.health?.status === 'failed'
                                  ? '异常'
                                  : '探测'}
                            </span>
                          </button>
                        )}
                      </td>
                      {data?.agents.map(agent => {
                        const diff = item.kind === 'mcp' ? data.differences?.find(d => d.name === item.id && d.agent === agent.id) : undefined;
                        return <td key={agent.id}>
                          <button
                            type="button"
                            role="switch"
                            aria-label={`${item.name} · ${agent.label}`}
                            aria-checked={diff?.enabled ?? item.enabled.includes(agent.id)}
                            title={diff ? '先核对本机配置，再切换启用状态' : item.kind === 'skill' && !agent.skillToggle ? '直接读取 ~/.agents/skills 共享目录' : undefined}
                            className="switch"
                            disabled={locked || (item.kind === 'skill' && !agent.skillToggle)}
                            onClick={() => {
                              if (diff) return reviewClient(diff);
                              void work(
                                '同步 ' + item.name,
                                async () => {
                                  await api('toggle', {
                                    kind: item.kind,
                                    name: item.id,
                                    agent: agent.id,
                                    enabled: !item.enabled.includes(agent.id),
                                  });
                                  await reload();
                                },
                                `${item.name} 已同步至 ${agent.label}`,
                              );
                            }}
                          >
                            <span />
                          </button>
                        </td>;
                      })}
                      <td>
                        {item.category === '新添加' && <button type="button" disabled={locked} title="归入正式分类" aria-label={`设置 ${item.name} 的分类`}
                          onClick={() => setClassification([{ kind: item.kind, id: item.id, category: '' }])}><Folder size={14} /></button>}
                        <button
                          type="button"
                          className="row-delete"
                          disabled={locked}
                          aria-label={`卸载 ${item.name}`}
                          title={`卸载并删除 ${item.name}（可在时光机回滚）`}
                          onClick={() =>
                            setPending({
                              text:
                                item.kind === 'skill'
                                  ? `确定卸载并删除 Skill「${item.name}」？将从所有客户端移除链接并删除共享真源目录（随时可在「时光机」中一键恢复）。`
                                  : `确定卸载并删除 MCP「${item.name}」？将从所有客户端配置中移除该条目（凭据库密钥保留，随时可在「时光机」中一键恢复）。`,
                              action: () =>
                                void work(
                                  '卸载 ' + item.name,
                                  async () => {
                                    await api('remove', { kind: item.kind, name: item.id });
                                    await reload();
                                  },
                                  `已卸载「${item.name}」（可在时光机恢复）`,
                                ),
                            })
                          }
                        >
                          <Trash2 size={14} />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="empty">
              <div className="empty-icon">
                <Layers size={22} />
              </div>
              <h2>{items.length ? '没有匹配的资产' : '还没有收编任何资产'}</h2>
              <p>
                {items.length
                  ? '尝试调整搜索关键词，或切换到其他分类视图。'
                  : '点击「扫描本机」自动接管现有 Skill 与 MCP，或直接粘贴导入。'}
              </p>
              {!items.length && (
                <div className="buttons">
                  <button
                    className="primary"
                    disabled={locked}
                    onClick={() =>
                      void work(
                        '扫描本机资产',
                        async () => {
                          const result = await api<{ warnings: string[] }>('scan', {});
                          setWarnings(result.warnings);
                          await reload();
                        },
                        '本机资产扫描完成',
                      )
                    }
                  >
                    <RefreshCw size={14} />
                    <span>一键扫描本机</span>
                  </button>
                  <button
                    disabled={locked}
                    onClick={() => {
                      setInput(undefined);
                      setImportTab('discover');
                      setPanel('import');
                    }}
                  >
                    <Plus size={14} />
                    <span>导入资产</span>
                  </button>
                </div>
              )}
            </div>
          )}
        </div>

        {!!warnings.length && (
          <details className="warnings" open>
            <summary>
              <AlertTriangle size={14} />
              <span>{warnings.length} 条操作提示</span>
            </summary>
            <ul>
              {warnings.map((warning, index) => (
                <li key={index}>{warning}</li>
              ))}
            </ul>
          </details>
        )}
      </main>

      {(busy || error || message) && (
        <div className="toast-wrap" role="status" aria-live="polite">
          <div className={'toast ' + (error ? 'error' : busy ? 'busy' : 'ok')}>
            {busy ? (
              <Loader2 size={15} className="spin" />
            ) : error ? (
              <AlertCircle size={15} />
            ) : (
              <CheckCircle2 size={15} />
            )}
            <span>{error || busy || message}</span>
            {!busy && (
              <button
                className="toast-close"
                aria-label="关闭提示"
                onClick={() => {
                  setError('');
                  setMessage('');
                }}
              >
                <X size={13} />
              </button>
            )}
          </div>
        </div>
      )}

      {panel && (
        <div
          className="overlay"
          onMouseDown={e => {
            overlayMouseDown.current = e.target === e.currentTarget;
          }}
          onClick={e => {
            const clickedBackdrop = overlayMouseDown.current && e.target === e.currentTarget;
            overlayMouseDown.current = false;
            if (!clickedBackdrop) return;
            // Form panels require explicit close so switching windows to copy URLs/API keys never collapses them.
            if (panel === 'ai' || panel === 'import' || panel === 'vault') return;
            setPanel(undefined);
          }}
        >
          <section className={panel === 'reader' ? 'drawer reader' : 'drawer'} role="dialog" aria-modal="true" aria-label={drawerHeader[panel].title} onClick={e => e.stopPropagation()}>
            <header>
              <div className="drawer-title">
                {drawerHeader[panel].icon}
                <h2>{drawerHeader[panel].title}</h2>
                {panel === 'ai' && isAiModified && <span className="unsaved-pill">草稿已保留</span>}
              </div>
              <button className="quiet icon-only" aria-label="关闭" onClick={() => setPanel(undefined)}>
                <X size={17} />
              </button>
            </header>
            <div className="drawer-body">
              {panel === 'reader' && reading && (
                <React.Suspense fallback={<p>正在打开阅读器…</p>}>
                  <SkillReader key={reading.id} skill={reading} />
                </React.Suspense>
              )}
              {panel === 'assistant' && (
                <>
                  <div className="ai-current-bar">
                    <div className="ai-current-info">
                      <Bot size={15} />
                      <strong>{protocolMeta[ai.active].title}</strong>
                      <span className="mono">{activeProvider.model || '本机默认'}</span>
                    </div>
                    <button type="button" className="chip-btn" disabled={locked} onClick={openAiSettings}>
                      <SlidersHorizontal size={12} />
                      <span>切换模型 / 协议</span>
                    </button>
                  </div>

                  <form
                    onSubmit={e => {
                      e.preventDefault();
                      void analyze(prompt);
                    }}
                  >
                    <textarea
                      rows={3}
                      value={prompt}
                      onChange={e => setPrompt(e.target.value)}
                      placeholder="告诉 AI 助理你想整理、去重、排查或导入什么（可直接粘贴 GitHub 链接或配置片段）…"
                      aria-label="助理指令"
                    />
                    <div className="buttons wrap">
                      {shortcuts.map(item => (
                        <button
                          key={item.label}
                          type="button"
                          className="chip-btn"
                          disabled={locked}
                          onClick={() => {
                            setPrompt(item.prompt);
                            void analyze(item.prompt);
                          }}
                        >
                          <Sparkles size={12} />
                          <span>{item.label}</span>
                        </button>
                      ))}
                    </div>
                    <div className="buttons">
                      <button className="ai-btn" disabled={locked || !prompt.trim()}>
                        {busy === 'AI 助理正在分析资产' ? <Loader2 size={14} className="spin" /> : <Sparkles size={14} />}
                        <span>开始分析</span>
                      </button>
                    </div>
                  </form>

                  {Object.keys(repairNotes).length > 1 && (
                    <details className="evidence" open>
                      <summary>本次修复未完成的原因</summary>
                      {proposals.filter(item => repairNotes[item.id]).map(item => (
                        <p key={item.id}><strong>{item.targets.join('、') || item.headline}</strong>：{repairNotes[item.id]}</p>
                      ))}
                    </details>
                  )}
                  {proposals.length > 0 && (
                    <div className="batch-bar">
                      <span>
                        {selectedProposals.length > 0
                          ? `已勾选 ${selectedProposals.length} 条待修复问题`
                          : lowRiskCount > 0
                            ? `共 ${proposals.length} 条提案（${lowRiskCount} 条低风险可一键应用）`
                            : `共 ${proposals.length} 条待审阅提案`}
                      </span>
                      <div className="buttons">
                        {selectedProposals.length > 0 && (
                          <button
                            className="ai-btn"
                            disabled={locked}
                            onClick={() => void fixWithAi(proposals.filter(p => selectedProposals.includes(p.id)))}
                          >
                            <Wrench size={13} />
                            <span>AI 修复已选 ({selectedProposals.length})</span>
                          </button>
                        )}
                        {lowRiskCount > 0 && selectedProposals.length === 0 && (
                          <button
                            className="primary"
                            disabled={locked}
                            onClick={() => void handleDecision([], 'low', '已批量应用所有低风险提案')}
                          >
                            <Check size={14} />
                            <span>采纳全部低风险提案</span>
                          </button>
                        )}
                        <button
                          disabled={locked}
                          onClick={() =>
                            void handleDecision(
                              proposals.map(p => p.id),
                              'ignore',
                              '已清空所有待处理提案',
                            )
                          }
                        >
                          清空
                        </button>
                      </div>
                    </div>
                  )}

                  {[...proposals].reverse().map(item => {
                    const checked = selectedProposals.includes(item.id);
                    return (
                      <article className={'card proposal ' + item.riskLevel} key={item.id}>
                        <div className="proposal-meta">
                          {canRepair(item) && <input
                            type="checkbox"
                            disabled={locked}
                            className="proposal-check"
                            aria-label={'勾选 ' + item.headline}
                            checked={checked}
                            onChange={e =>
                              setSelectedProposals(prev =>
                                e.target.checked ? [...new Set([...prev, item.id])] : prev.filter(x => x !== item.id),
                              )
                            }
                          />}
                          <span className={'risk-badge ' + item.riskLevel}>{riskNames[item.riskLevel]}</span>
                          <span className="action-tag">{actionNames[item.action] ?? item.action}</span>
                          {item.targets.map(target => (
                            <span className="tag-pill mono" key={target}>
                              {target}
                            </span>
                          ))}
                        </div>
                        <h3>{item.headline}</h3>
                        <p>{item.recommendedAction}</p>
                        {repairNotes[item.id] && <p className="repair-note">未修复：{repairNotes[item.id]}</p>}
                        {item.action !== 'risk_warning' && (
                          <details className="evidence" open={item.riskLevel === 'high'}>
                            <summary>查看实际变更</summary>
                            <pre className="install-config">{JSON.stringify(item.patch, null, 2)}</pre>
                          </details>
                        )}
                        {item.evidence && (
                          <details className="evidence">
                            <summary>查看诊断依据</summary>
                            <p>{item.evidence}</p>
                          </details>
                        )}
                        <div className="buttons">
                          {item.action !== 'risk_warning' && (
                            <button
                              disabled={locked}
                              className="primary"
                              onClick={() => {
                                const run = () => void handleDecision([item.id], 'apply', '已采纳提案');
                                if (item.riskLevel === 'low') run();
                                else setPending({ text: `${item.headline}。确认执行此变更？`, action: run });
                              }}
                            >
                              <Check size={14} />
                              <span>采纳</span>
                            </button>
                          )}
                          {canRepair(item) && (
                            <button
                              disabled={locked}
                              className="ai-btn"
                              onClick={() => void fixWithAi([item])}
                            >
                              <Wrench size={13} />
                              <span>{item.action === 'risk_warning' ? '让 AI 查证并修复' : '验证并修复'}</span>
                            </button>
                          )}
                          <button disabled={locked} onClick={() => void handleDecision([item.id], 'ignore', '已忽略提案')}>
                            忽略
                          </button>
                        </div>
                      </article>
                    );
                  })}

                  {!proposals.length && !trace.length && (
                    <p>暂无待处理提案。点击上方快捷按钮或输入指令，让 AI 助理在只读沙箱内为你体检整理。</p>
                  )}

                  {!!trace.length && (
                    <details className="trace-box">
                      <summary>执行轨迹（{trace.length} 条事件）</summary>
                      <pre className="trace">{trace.join('\n')}</pre>
                    </details>
                  )}
                </>
              )}

              {panel === 'ai' && (
                <form
                  onSubmit={e => {
                    e.preventDefault();
                    void work(
                      '保存 AI 配置',
                      async () => {
                        const saved = await api<AiView>('ai', {
                          active: aiDraft.active,
                          webEnabled: aiDraft.webEnabled,
                          providers: aiDraft.providers,
                          apiKey: aiKeyInput || undefined,
                        });
                        setThread(undefined);
                        setAi(saved);
                        setAiDraft(saved);
                        setAiKeyInputs(prev => ({ ...prev, [aiDraft.active]: '' }));
                        setAiDirty(false);
                        saveSessionAiDraft(undefined);
                      },
                      `已启用 ${protocolMeta[aiDraft.active].title}`,
                    );
                  }}
                >
                  <div className="protocol-grid" role="radiogroup" aria-label="AI 协议类型">
                    {allProtocols.map(proto => (
                      <button
                        key={proto}
                        type="button"
                        role="radio"
                        aria-checked={draftProto === proto}
                        className={draftProto === proto ? 'protocol-card active' : 'protocol-card'}
                        onClick={() => {
                          setAiDirty(true);
                          setAiDraft(prev => {
                            const next = { ...prev, active: proto };
                            saveSessionAiDraft(next);
                            return next;
                          });
                          setModelMenuOpen(false);
                          setModelFilterActive(false);
                          setTestResult(undefined);
                        }}
                      >
                        <strong>{protocolMeta[proto].title}</strong>
                        <small>{protocolMeta[proto].sub}</small>
                      </button>
                    ))}
                  </div>

                  {protocolPresets[draftProto] && (
                    <div className="buttons wrap">
                      {protocolPresets[draftProto]!.map(preset => (
                        <button
                          key={preset.label}
                          type="button"
                          className="chip-btn"
                          onClick={() => {
                            setTestResult(undefined);
                            setAiDirty(true);
                            setAiDraft(prev => {
                              const next = {
                                ...prev,
                                providers: {
                                  ...prev.providers,
                                  [draftProto]: { baseUrl: preset.baseUrl, model: preset.model },
                                },
                              };
                              saveSessionAiDraft(next);
                              return next;
                            });
                          }}
                        >
                          <span>{preset.label}</span>
                        </button>
                      ))}
                    </div>
                  )}

                  <div className="card">
                    <div className="field-group">
                      <label className="field-label" htmlFor="ai-base-url">
                        API 地址 (Base URL){draftProto === 'codex' ? '（可选）' : ''}
                      </label>
                      <input
                        id="ai-base-url"
                        className="mono"
                        value={draftProvider.baseUrl}
                        onChange={e => updateDraftField('baseUrl', e.target.value)}
                        placeholder={protocolMeta[draftProto].urlPlaceholder}
                      />
                      <span className="field-hint mono">
                        端点预览 → {previewEndpoint(draftProto, draftProvider.baseUrl, draftProvider.model)}
                      </span>
                    </div>

                    <div className="field-group">
                      <div className="label-row">
                        <label className="field-label" htmlFor="ai-api-key">
                          API Key{draftProto === 'codex' ? '（可选）' : ''}
                        </label>
                        {aiDraft.hasKey[draftProto] && (
                          <span className="key-saved">
                            <Check size={11} /> 已保存在 .env.local
                          </span>
                        )}
                      </div>
                      <div className="input-row">
                        <input
                          id="ai-api-key"
                          type="password"
                          autoComplete="new-password"
                          value={aiKeyInput}
                          onChange={e => {
                            const val = e.target.value;
                            setAiKeyInputs(prev => ({ ...prev, [draftProto]: val }));
                            setTestResult(undefined);
                          }}
                          placeholder={
                            aiDraft.hasKey[draftProto] ? '留空则保持现有已存密钥不变…' : protocolMeta[draftProto].keyPlaceholder
                          }
                        />
                        {aiDraft.hasKey[draftProto] && (
                          <button
                            type="button"
                            className="danger-soft"
                            disabled={locked}
                            title="清除当前协议已保存的密钥"
                            onClick={() =>
                              void work(
                                '清除密钥',
                                async () => {
                                  const saved = await api<AiView>('ai/clear-key', { protocol: draftProto });
                                  setTestResult(undefined);
                                  setAi(saved);
                                  setAiDraft(prev => ({ ...prev, hasKey: saved.hasKey }));
                                  setAiKeyInputs(prev => ({ ...prev, [draftProto]: '' }));
                                },
                                '已清除保存的 API Key',
                              )
                            }
                          >
                            <Trash2 size={14} />
                          </button>
                        )}
                      </div>
                    </div>

                    <div className="field-group">
                      <div className="label-row">
                        <label className="field-label" htmlFor="ai-model-input">
                          {draftProto === 'azure-openai' ? '部署名称 (Deployment)' : `模型名称 (Model)${draftProto === 'codex' ? '（可选）' : ''}`}
                        </label>
                        {modelOptions[draftProto].length > 0 && (
                          <span className="field-hint">已加载 {modelOptions[draftProto].length} 个远端模型</span>
                        )}
                      </div>
                      <div className="input-row">
                        <div className="combo-wrap" ref={comboRef}>
                          <div
                            className="combo-trigger"
                            onClick={() => {
                              modelInputRef.current?.focus();
                              setModelFilterActive(false);
                              setModelMenuOpen(true);
                            }}
                          >
                            <input
                              ref={modelInputRef}
                              id="ai-model-input"
                              className="mono"
                              autoComplete="off"
                              role="combobox"
                              aria-expanded={modelMenuOpen}
                              value={draftProvider.model}
                              onFocus={() => {
                                setModelFilterActive(false);
                                setModelMenuOpen(true);
                              }}
                              onChange={e => {
                                updateDraftField('model', e.target.value);
                                setModelFilterActive(true);
                                setModelMenuOpen(true);
                              }}
                              placeholder={protocolMeta[draftProto].modelPlaceholder}
                            />
                            <span className={modelMenuOpen ? 'combo-chevron open' : 'combo-chevron'} aria-hidden="true">
                              <ChevronDown size={15} />
                            </span>
                          </div>
                          {modelMenuOpen && (
                            <div className="combo-menu" role="listbox" aria-label="可选模型列表">
                              {visibleModels.length > 0 ? (
                                visibleModels.map(item => {
                                  const selected = item === draftProvider.model;
                                  return (
                                    <button
                                      key={item}
                                      type="button"
                                      role="option"
                                      aria-selected={selected}
                                      className={selected ? 'combo-option selected' : 'combo-option'}
                                      onMouseDown={e => {
                                        e.preventDefault();
                                        updateDraftField('model', item);
                                        setModelMenuOpen(false);
                                        setModelFilterActive(false);
                                      }}
                                    >
                                      <span>{item}</span>
                                      {selected && <Check size={13} />}
                                    </button>
                                  );
                                })
                              ) : (
                                <div className="combo-empty">无匹配候选，将直接使用上方输入的自定义模型名</div>
                              )}
                            </div>
                          )}
                        </div>
                        <button
                          type="button"
                          disabled={locked}
                          onClick={() =>
                            void work('拉取模型列表', async () => {
                              const res = await api<{ models: string[] }>('ai/models', {
                                protocol: draftProto,
                                baseUrl: draftProvider.baseUrl,
                                model: draftProvider.model,
                                apiKey: aiKeyInput || undefined,
                              });
                              setModelOptions(prev => ({ ...prev, [draftProto]: res.models }));
                              if (res.models.length && !draftProvider.model) {
                                updateDraftField('model', res.models[0]);
                              }
                              setModelFilterActive(false);
                              setModelMenuOpen(true);
                              setMessage(`已获取 ${res.models.length} 个可用模型`);
                            })
                          }
                        >
                          获取模型
                        </button>
                      </div>
                      <span className="field-hint">
                        自动匹配上下文预设 → {matchModelPresetLabel(draftProvider.model, draftProto)}
                      </span>
                    </div>
                  </div>

                  <div className="toggle-row">
                    <div>
                      <strong>允许 AI 联网搜索与读取文档</strong>
                      <small>开启后，AI 可搜索未知 MCP/Skill 资料、抓取 README 与 GitHub 仓库预览以自动修复问题</small>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-label="允许 AI 联网搜索"
                      aria-checked={aiDraft.webEnabled}
                      className="switch"
                      onClick={() => {
                        setAiDirty(true);
                        setAiDraft(prev => {
                          const next = { ...prev, webEnabled: !prev.webEnabled };
                          saveSessionAiDraft(next);
                          return next;
                        });
                      }}
                    >
                      <span />
                    </button>
                  </div>

                  {testResult && (
                    <div className={testResult.ok ? 'test-banner ok' : 'test-banner err'}>
                      {testResult.ok ? <CheckCircle2 size={15} /> : <AlertCircle size={15} />}
                      <span>{testResult.text}</span>
                    </div>
                  )}

                  <div className="buttons">
                    <button
                      type="button"
                      disabled={locked}
                      onClick={() =>
                        void work('测试 AI 连接', async () => {
                          setTestResult(undefined);
                          try {
                            const res = await api<{ ok: boolean; configOnly?: boolean; latencyMs: number; detail: string }>('ai/test', {
                              protocol: draftProto,
                              baseUrl: draftProvider.baseUrl,
                              model: draftProvider.model,
                              apiKey: aiKeyInput || undefined,
                            });
                            setTestResult({ ok: res.ok, text: res.configOnly ? res.detail : `连接成功 (${res.latencyMs}ms) · ${res.detail}` });
                          } catch (e) {
                            setTestResult({ ok: false, text: (e as Error).message });
                            throw e;
                          }
                        })
                      }
                    >
                      <Zap size={14} />
                      <span>{draftProto === 'codex' ? '检查配置' : '测试连接'}</span>
                    </button>
                    {isAiModified && (
                      <button type="button" disabled={locked} onClick={resetAiDraft}>
                        <RotateCcw size={13} />
                        <span>还原</span>
                      </button>
                    )}
                    <button className="primary" disabled={locked}>
                      <Check size={14} />
                      <span>保存并启用</span>
                    </button>
                  </div>
                </form>
              )}

              {panel === 'import' && (
                <div className="tabs import-tabs" role="group" aria-label="导入方式">
                  <button aria-pressed={importTab === 'discover'} disabled={locked} onClick={() => setImportTab('discover')}><Sparkles size={14} /> AI 发现与安装</button>
                  <button aria-pressed={importTab === 'paste'} disabled={locked} onClick={() => setImportTab('paste')}><Upload size={14} /> 粘贴导入</button>
                </div>
              )}
              {panel === 'import' && importTab === 'discover' && (
                <DiscoveryPanel locked={locked} work={work} onInstalled={showInbox} notify={setMessage} />
              )}
              {panel === 'import' && importTab === 'paste' && (
                <>
                  <form
                    onSubmit={e => {
                      e.preventDefault();
                      setInput(undefined);
                      void work('解析导入内容', async () => {
                        const result = await api<Preview>('preview', { content: pasted });
                        choose(result, 0);
                      });
                    }}
                  >
                    <textarea
                      rows={5}
                      value={pasted}
                      onChange={e => {
                        setPasted(e.target.value);
                        setInput(undefined);
                      }}
                      aria-label="导入内容"
                      placeholder="粘贴 GitHub Skill 仓库地址、MCP JSON/TOML 配置片段，或任意自然语言说明…"
                    />
                    <div className="buttons">
                      <button className="primary" disabled={locked || !pasted.trim()}>
                        解析预览
                      </button>
                      <button
                        className="ai-btn"
                        disabled={locked || !pasted.trim()}
                        type="button"
                        onClick={() => {
                          setPrompt(pasted);
                          void analyze(pasted);
                        }}
                      >
                        <Sparkles size={14} />
                        <span>让 AI 解析</span>
                      </button>
                    </div>
                  </form>
                  {input &&
                    (() => {
                      const options = input.kind === 'skill' ? input.skills : input.entries;
                      if (!options.length) return <p>没有找到可导入的资产。</p>;
                      return (
                        <form
                          className="card"
                          onSubmit={e => {
                            e.preventDefault();
                            const body =
                              input.kind === 'skill'
                                ? {
                                    kind: 'skill',
                                    name: importName,
                                    url: input.url,
                                    directory: input.skills[selection].directory,
                                    commit: input.commit,
                                  }
                                : { kind: 'mcp', name: importName, config: input.entries[selection].config };
                            void work(
                              '导入资产',
                              async () => {
                                await api('import', body);
                                setInput(undefined);
                                setPasted('');
                                await showInbox();
                              },
                              '资产已入库',
                            );
                          }}
                        >
                          <label>
                            选择资产
                            <select value={selection} onChange={e => choose(input, Number(e.target.value))}>
                              {options.map((item, index) => (
                                <option key={index} value={index}>
                                  {item.name}
                                </option>
                              ))}
                            </select>
                          </label>
                          {input.kind === 'skill' ? <>
                            <p>{input.skills[selection].description}</p>
                            <pre className="install-config">{input.url}{'\n'}{input.commit}{'\n'}{input.skills[selection].directory || '/'}</pre>
                          </> : <pre className="install-config">{JSON.stringify(input.entries[selection].config, null, 2)}</pre>}
                          <label>
                            资产 ID
                            <input
                              className="mono"
                              value={importName}
                              onChange={e => setImportName(e.target.value)}
                              required
                              pattern="[a-zA-Z0-9_\-]+"
                            />
                          </label>
                          <div className="buttons">
                            <button className="primary" disabled={locked}>
                              <Check size={14} />
                              <span>确认导入</span>
                            </button>
                          </div>
                        </form>
                      );
                    })()}
                </>
              )}

              {panel === 'history' &&
                (history.length ? (
                  history.map(entry => (
                    <article className="card history-row" key={entry.id}>
                      <div>
                        <strong>{entry.label}</strong>
                        <small>{new Date(entry.createdAt).toLocaleString()}</small>
                      </div>
                      <button
                        disabled={locked}
                        onClick={() =>
                          setPending({
                            text: `撤销「${entry.label}」及之后的所有变更？`,
                            action: () =>
                              void work(
                                '回滚快照',
                                async () => {
                                  await api('rollback', { id: entry.id });
                                  setThread(undefined);
                                  setWarnings([]);
                                  await reload();
                                  setHistory(await api('history'));
                                },
                                '已回滚到选定快照之前',
                              ),
                          })
                        }
                      >
                        <RotateCcw size={13} />
                        <span>回滚</span>
                      </button>
                    </article>
                  ))
                ) : (
                  <p>暂无同步快照。首次扫描或修改配置后会自动记录时光机节点。</p>
                ))}

              {panel === 'vault' && (
                <>
                  {data?.secrets.length ? (
                    data.secrets.map(name => (
                      <div className="card history-row" key={name}>
                        <code className="mono">{name}</code>
                        <span className="secret-mask">••••••••</span>
                      </div>
                    ))
                  ) : (
                    <p>当前凭据库为空。所有环境变量仅保存在本地 `.env.local`，绝不暴露给 AI。</p>
                  )}
                  <form
                    className="card"
                    onSubmit={e => {
                      e.preventDefault();
                      void work(
                        '保存凭据',
                        async () => {
                          await api('secrets', { key: secretName, value: secret });
                          setSecret('');
                          setSecretName('');
                          await reload();
                        },
                        '凭据已加密保存至 .env.local',
                      );
                    }}
                  >
                    <h3>添加或更新环境变量</h3>
                    <label>
                      变量名
                      <input
                        className="mono"
                        autoComplete="off"
                        required
                        value={secretName}
                        onChange={e => setSecretName(e.target.value)}
                        placeholder="SERVICE_API_KEY"
                      />
                    </label>
                    <label>
                      变量值
                      <input
                        autoComplete="new-password"
                        required
                        type="password"
                        value={secret}
                        onChange={e => setSecret(e.target.value)}
                        placeholder="输入密钥值…"
                      />
                    </label>
                    <div className="buttons">
                      <button className="primary" disabled={locked}>
                        <Save size={14} />
                        <span>保存凭据</span>
                      </button>
                    </div>
                  </form>
                </>
              )}

              {panel === 'check' && (
                <>
                  {!preview ? (
                    <p>{busy ? '正在检查客户端配置…' : '预览未完成，请处理错误后重试。'}</p>
                  ) : preview.changes.length ? (
                    <ul className="changes-list">
                      {preview.changes.map(change => (
                        <li className="change-item" key={change.path}>
                          <span className={'diff-tag ' + change.change}>
                            {{ add: '新增', remove: '移除', update: '更新' }[change.change]}
                          </span>
                          <span className="mono">{change.path}</span>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p>所有客户端配置均已与真源保持一致，没有待同步的差异。</p>
                  )}
                  <div className="buttons">
                    <button
                      className="primary"
                      disabled={locked || !preview?.changes.length}
                      onClick={() =>
                        void work(
                          '同步资产',
                          async () => {
                            if (!preview) throw Error('请重新预览');
                            setPreview(undefined);
                            await api('sync', { planId: preview.planId });
                            await reload();
                            setPanel(undefined);
                          },
                          '同步已完成',
                        )
                      }
                    >
                      <Check size={14} />
                      <span>应用同步</span>
                    </button>
                  </div>
                </>
              )}
            </div>
          </section>
        </div>
      )}

      {classification && (
        <div className="overlay confirm">
          <section className="card classification-review" role="dialog" aria-modal="true" aria-label="归入正式分类">
            <h2>归入正式分类</h2>
            <form onSubmit={event => { event.preventDefault(); applyClassification(); }}>
              {classification.map((entry, index) => <label key={entry.kind + ':' + entry.id}>
                {items.find(item => item.kind === entry.kind && item.id === entry.id)?.name ?? entry.id}
                <input required maxLength={80} list="formal-categories" placeholder="输入或选择分类" value={entry.category}
                  onChange={event => setClassification(classification.map((item, i) => index === i ? { ...item, category: event.target.value } : item))} />
              </label>)}
              <datalist id="formal-categories">{categories.map(name => <option key={name} value={name} />)}</datalist>
              <div className="buttons"><button type="button" disabled={locked} onClick={() => setClassification(undefined)}>取消</button>
                <button className="primary" disabled={locked}>应用分类</button></div>
            </form>
          </section>
        </div>
      )}
      {repairs && <RepairDialog results={repairs} proposals={proposals} cancel={() => setRepairs(undefined)} apply={plans => void applyRepairs(plans)} />}
      {pending && (
        <div
          className="overlay confirm"
          onMouseDown={e => {
            confirmMouseDown.current = e.target === e.currentTarget;
          }}
          onClick={e => {
            if (confirmMouseDown.current && e.target === e.currentTarget) setPending(undefined);
            confirmMouseDown.current = false;
          }}
        >
          <section role="alertdialog" aria-modal="true" aria-label="确认变更" className="card" onClick={e => e.stopPropagation()}>
            <div className="confirm-head">
              <div className="confirm-icon">
                <ShieldAlert size={18} />
              </div>
              <h2>确认变更</h2>
            </div>
            <p>{pending.text}</p>
            <div className="buttons">
              <button autoFocus onClick={() => setPending(undefined)}>
                取消
              </button>
              <button
                className="primary"
                onClick={() => {
                  pending.action();
                  setPending(undefined);
                }}
              >
                确认执行
              </button>
            </div>
          </section>
        </div>
      )}
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
