export async function requestError(name: string, response: Response) {
  const detail = await response.json().catch(() => null);
  if (detail?.error) return Error(detail.error);
  if (response.status === 404 && name.startsWith('skills/')) {
    return Error('当前后台没有 Skill 阅读接口，请重启管理器服务后刷新页面。');
  }
  if (response.status === 404 && (name === 'repair' || name === 'repair/apply')) {
    return Error('当前后台没有 AI 修复接口（404）。请重启 Skill & MCP 管理器服务，再刷新页面。');
  }
  return Error(`请求失败：/api/${name}（HTTP ${response.status}）`);
}

export async function api<T = any>(name: string, body?: unknown): Promise<T> {
  const response = await fetch(
    '/api/' + name,
    body === undefined
      ? undefined
      : {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
  );
  if (!response.ok) throw await requestError(name, response);
  return response.json();
}

export async function streamApi(name: string, body: unknown, receive: (event: string, result: any) => void | Promise<void>) {
  const response = await fetch('/api/' + name, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!response.ok) throw await requestError(name, response);
  if (!response.body) throw Error('服务未返回数据，请重试');
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let remaining = '';
  let finished = false;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      remaining = (remaining + value).replace(/\r\n/g, '\n');
      const frames = remaining.split('\n\n');
      remaining = frames.pop() ?? '';
      for (const frame of frames) {
        const event = frame.match(/^event: (.+)$/m)?.[1];
        const raw = frame.match(/^data: (.*)$/m)?.[1];
        if (!raw || !event) continue;
        const result = JSON.parse(raw);
        if (event === 'failure') throw Error(result);
        if (event === 'result') finished = true;
        await receive(event, result);
      }
    }
    if (!finished) throw Error('连接中断，请重试');
  } finally { await reader.cancel().catch(() => undefined); }
}

export function repairMessage(completed: number, total: number, unchanged: string[] = [], firstError = '') {
  const failed = total - completed - unchanged.length;
  if (!failed && !unchanged.length) return `修复完成，已处理 ${completed} 条问题`;
  if (total === 1 && unchanged.length) return `${unchanged[0]} 已停用，无需修改。已关闭该提案`;
  const parts = [];
  if (completed) parts.push(`已修复 ${completed} 条`);
  if (unchanged.length) parts.push(`${unchanged.length} 条已停用，已关闭对应提案`);
  if (failed) parts.push(`${failed} 条未修复，原问题已保留`);
  return parts.join('，') + (firstError ? `。${firstError}` : '');
}
