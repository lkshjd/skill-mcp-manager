import React, { Component, useEffect, useState, type ReactNode } from 'react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { api } from './api';

class PreviewBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    return this.state.failed ? <p role="alert">正文排版失败，请切换到原文查看。</p> : this.props.children;
  }
}

export default function SkillReader({ skill }: { skill: { id: string; name: string; description: string } }) {
  const [markdown, setMarkdown] = useState<string>();
  const [error, setError] = useState('');
  const [attempt, retry] = useState(0);
  const [raw, setRaw] = useState(false);

  useEffect(() => {
    let active = true;
    setError('');
    api<{ markdown: string }>(`skills/${encodeURIComponent(skill.id)}/content`).then(
      result => { if (active) setMarkdown(result.markdown); },
      reason => { if (active) setError(reason.message); },
    );
    return () => { active = false; };
  }, [skill.id, attempt]);

  // Keep the original intact even when the local frontmatter is malformed.
  const body = markdown?.replace(/^\uFEFF?---\r?\n(?:[\s\S]*?\n)?---[ \t]*(?:\r?\n|$)/, '');
  const large = markdown !== undefined && markdown.length > 150_000;
  return (
    <>
      <div className="reader-meta">
        <h2>{skill.name}</h2>
        <small>{skill.id}/SKILL.md · 只读</small>
      </div>
      {error ? <div role="alert">{error} <button onClick={() => retry(attempt + 1)}>重试</button></div>
        : markdown === undefined ? <p role="status">正在读取 SKILL.md…</p>
        : !markdown.trim() ? <p>SKILL.md 是空文件。</p>
        : <>
          {large ? <p>文件较长，已展示完整原文。</p> : (
            <div className="reader-modes" role="group" aria-label="阅读方式">
              <button aria-pressed={!raw} onClick={() => setRaw(false)}>阅读</button>
              <button aria-pressed={raw} onClick={() => setRaw(true)}>原文</button>
            </div>
          )}
          <article className="reader-page" key={String(raw)} tabIndex={0} autoFocus aria-label="SKILL.md">
            {raw || large ? <pre>{markdown}</pre> : (
              <PreviewBoundary>
                {body !== markdown && skill.description && <blockquote>资产描述：{skill.description}</blockquote>}
                {body?.trim() ? <Markdown remarkPlugins={[remarkGfm]} components={{
                  a: ({ children, href }) => <span>{children}{href && children !== href && ` (${href})`}</span>,
                  img: ({ alt }) => <span>[图片：{alt || '未加载'}]</span>,
                }}>{body}</Markdown> : <p>文件中没有正文，请切换到原文查看文件头。</p>}
              </PreviewBoundary>
            )}
          </article>
        </>}
    </>
  );
}
