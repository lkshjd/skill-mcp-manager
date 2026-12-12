export function stripHtml(html: string) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

export async function runWebSearch(query: string, signal: AbortSignal, githubFallback = true): Promise<string> {
  const q = query.trim();
  if (!q) return JSON.stringify({ results: [] });
  const results: { title: string; url: string; snippet: string }[] = [];

  // 1. DuckDuckGo HTML search (no API key required)
  try {
    const res = await fetch('https://html.duckduckgo.com/html/?q=' + encodeURIComponent(q), {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; SkillMcpManager/0.2)' },
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    });
    if (res.ok) {
      const html = await res.text();
      const blocks = html.matchAll(/<a[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?(?:<a[^>]*class="result__snippet"[^>]*>([\s\S]*?)<\/a>|<div[^>]*class="result__snippet"[^>]*>([\s\S]*?)<\/div>)?/gi);
      for (const m of blocks) {
        let href = m[1];
        const uddg = href.match(/[?&]uddg=([^&]+)/);
        if (uddg?.[1]) {
          try { href = decodeURIComponent(uddg[1]); } catch { /* keep */ }
        }
        const title = stripHtml(m[2] ?? '').slice(0, 140);
        const snippet = stripHtml(m[3] ?? m[4] ?? '').slice(0, 260);
        if (title && /^https?:\/\//i.test(href)) {
          results.push({ title, url: href, snippet });
        }
        if (results.length >= 6) break;
      }
    }
  } catch { /* fallback to GitHub search */ }

  // 2. GitHub repositories search fallback/supplement (great for MCP & Skill lookups)
  if (githubFallback && results.length < 3) {
    try {
      const gh = await fetch('https://api.github.com/search/repositories?per_page=5&q=' + encodeURIComponent(q), {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'skill-mcp-manager' },
        signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      });
      if (gh.ok) {
        const data = await gh.json() as { items?: { full_name: string; html_url: string; description?: string; stargazers_count?: number }[] };
        for (const repo of data.items ?? []) {
          results.push({
            title: `${repo.full_name} (★${repo.stargazers_count ?? 0})`,
            url: repo.html_url,
            snippet: (repo.description ?? '').slice(0, 240),
          });
        }
      }
    } catch { /* ignore */ }
  }

  return JSON.stringify({ query: q, results: results.slice(0, 8) });
}

