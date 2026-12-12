import React, { useState } from 'react';
import { ExternalLink, Flame, Search } from 'lucide-react';
import type { DiscoveryCandidate } from '../src/catalog';
import type { InstallReview } from '../src/discovery';
import { api, streamApi } from './api';

type Candidate = DiscoveryCandidate & { ticket: string; requiredEnv: string[] };
type Review = InstallReview & { ticket: string };
const examples = [
  { text: 'Postgres 数据库', query: '查找用于 PostgreSQL 数据库查询的 MCP', kind: 'mcp' },
  { text: '前端性能优化', query: '找用于 React 前端性能优化的 Skill', kind: 'skill' },
  { text: '单元测试', query: '找可以帮助编写单元测试的 Skill', kind: 'skill' },
] as const;

export function DiscoveryPanel({ locked, work, onInstalled, notify }: {
  locked: boolean;
  work: (label: string, action: () => Promise<unknown>, success?: string) => Promise<void>;
  onInstalled: () => Promise<void>;
  notify: (message: string) => void;
}) {
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState<'all' | 'skill' | 'mcp'>('all');
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const [status, setStatus] = useState('');
  const [unavailable, setUnavailable] = useState<string[]>([]);
  const [review, setReview] = useState<Review>();
  const [directory, setDirectory] = useState('');
  const [name, setName] = useState('');
  const [credentials, setCredentials] = useState<Record<string, string>>({});
  const [probe, setProbe] = useState(false);

  function search() {
    setCandidates([]);
    setUnavailable([]);
    setStatus('');
    void work('正在发现资产', async () => {
      await streamApi('discover', { query, kind }, (event, value) => {
        if (event === 'trace') setStatus(value);
        if (event === 'candidate') setCandidates(items => [...items, value]);
        if (event === 'result') {
          setStatus(value.count ? `找到 ${value.count} 项推荐` : '没有找到匹配的资产');
          setUnavailable(value.unavailable);
        }
      });
    });
  }

  function trending() {
    setCandidates([]);
    setUnavailable([]);
    setStatus('');
    void work('读取热门精选', async () => {
      const result = await api<{ candidates: Candidate[]; unavailable: string[] }>('trending');
      setCandidates(result.candidates);
      setUnavailable(result.unavailable);
      setStatus(result.candidates.length ? 'skills.sh 热门榜单与官方 MCP Registry 精选' : '暂时无法读取热门精选');
    });
  }

  function confirm() {
    if (!review) return;
    void work('安装 ' + review.candidate.name, async () => {
      const result = await api<{ health?: { status: string; tools?: string[]; message?: string } }>('discover/install', {
        ticket: review.ticket, credentials, directory, probe, name,
      });
      setCredentials({});
      await onInstalled();
      const health = result.health;
      notify(health?.status === 'healthy' ? `已安装，探测发现 ${health.tools?.length ?? 0} 个工具`
        : health ? `已安装，探测失败 · ${health.message || '握手未完成'}` : '已安装至「新添加」');
    });
  }

  if (review) {
    const { candidate } = review;
    return <section className="card discovery-review" aria-label="确认安装">
      <h3>确认安装 {candidate.name}</h3>
      <form onSubmit={event => { event.preventDefault(); confirm(); }}>
        <label>资产 ID<input value={name} required pattern="[a-zA-Z0-9_\-]+" maxLength={100} onChange={event => setName(event.target.value)} /></label>
        {candidate.kind === 'skill' ? <>
          <pre className="install-config">{candidate.installSpec.url}{'\n'}{candidate.installSpec.commit}</pre>
          <label>Skill 目录<select value={directory} onChange={event => setDirectory(event.target.value)}>
            {review.directories.map(path => <option key={path} value={path}>{path || '仓库根目录'}</option>)}
          </select></label>
        </> : <pre className="install-config">{JSON.stringify(candidate.installSpec, null, 2)}</pre>}
        {review.requiredEnv.length > 0 && <p>所需环境变量 · {review.requiredEnv.join('、')}</p>}
        {review.missingEnv.map(name => <label key={name}>{name}
          <input name={name} type="password" autoComplete="off" required maxLength={8000} disabled={locked} value={credentials[name] ?? ''}
            onChange={event => setCredentials(values => ({ ...values, [name]: event.target.value }))} />
        </label>)}
        {candidate.kind === 'mcp' && <label className="probe-choice"><input type="checkbox" checked={probe} disabled={locked} onChange={event => setProbe(event.target.checked)} />
          安装后探测连通性{candidate.installSpec.transport === 'stdio' ? '（会启动显示的命令）' : ''}</label>}
        <p>安装后进入「新添加」，各客户端开关默认关闭。</p>
        <div className="buttons">
          <button type="button" disabled={locked} onClick={() => { setCredentials({}); setReview(undefined); }}>返回推荐</button>
          <button className="primary" disabled={locked}>确认安装</button>
        </div>
      </form>
    </section>;
  }

  return <div className="discovery-pane">
    <form onSubmit={event => { event.preventDefault(); search(); }}>
      <label>想找什么？
        <textarea rows={3} required maxLength={500} value={query} onChange={event => setQuery(event.target.value)} placeholder="例如：找可以查询 PostgreSQL 的 MCP" />
      </label>
      <div className="buttons discovery-examples">
        {examples.map(item => <button type="button" key={item.text} disabled={locked} onClick={() => { setQuery(item.query); setKind(item.kind); }}>{item.text}</button>)}
      </div>
      <div className="buttons">
        <select aria-label="要发现的资产类型" value={kind} disabled={locked} onChange={event => setKind(event.target.value as typeof kind)}>
          <option value="all">全部类型</option><option value="skill">Skills</option><option value="mcp">MCP</option>
        </select>
        <button className="primary" disabled={locked || !query.trim()}><Search size={14} /> 搜索推荐</button>
      </div>
    </form>
    <button disabled={locked} onClick={trending}><Flame size={14} /> 热门精选速览</button>
    {status && <p role="status">{status}</p>}
    {unavailable.length > 0 && <p>暂时无法读取 · {unavailable.join('、')}</p>}
    {candidates.map(item => <article className="card discovery-card" key={item.ticket}>
      <div className="discovery-card-head">
        <h3>{item.name}</h3><span className="tag-pill">{item.kind === 'skill' ? 'Skill' : 'MCP'}</span>
      </div>
      {item.reason && <p>{item.reason}</p>}
      {item.tradeoff && <small>{item.tradeoff}</small>}
      {item.requiredEnv.length > 0 && <small>所需环境变量 · {item.requiredEnv.join('、')}</small>}
      <div className="buttons">
        <a href={item.sourceUrl} target="_blank" rel="noreferrer">{item.popularity || '查看来源'} <ExternalLink size={12} /></a>
        <button disabled={locked} onClick={() => void work('核验安装信息', async () => {
          const next = await api<Review>('discover/review', { ticket: item.ticket });
          setDirectory(next.directories[0] ?? '');
          setName(next.candidate.id);
          setProbe(false);
          setCredentials({});
          setReview(next);
        })}>选择并安装</button>
      </div>
    </article>)}
  </div>;
}
