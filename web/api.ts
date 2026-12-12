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
  const result = await response.json();
  if (!response.ok) throw Error(result.error ?? '请求失败');
  return result;
}

export async function streamApi(name: string, body: unknown, receive: (event: string, result: any) => void | Promise<void>) {
  const response = await fetch('/api/' + name, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!response.ok || !response.body) throw Error((await response.json().catch(() => null))?.error ?? '请求失败');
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
