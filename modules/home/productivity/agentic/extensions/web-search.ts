import { Type } from "@earendil-works/pi-ai";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

const FETCH_TIMEOUT_MS = 20_000;
const MAX_FETCH_BYTES = 512 * 1024;

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

function stripHtml(html: string): string {
  return decodeHtmlEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/\s+/g, " ")
    .trim();
}

function withTimeout(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function validateFetchUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported URL protocol: ${parsed.protocol}`);
  }
  const host = parsed.hostname.toLowerCase();
  if (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host === "[::1]" ||
    host === "0.0.0.0" ||
    host.endsWith(".local") ||
    /^169\.254\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host)
  ) {
    throw new Error(`Refusing to fetch private or loopback host: ${host}`);
  }
  return parsed;
}

async function readTextLimited(
  res: Response,
  maxBytes: number,
): Promise<string> {
  if (!res.body) return (await res.text()).slice(0, maxBytes);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let out = "";
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      const remaining = maxBytes - total;
      const chunk =
        value.byteLength > remaining ? value.subarray(0, remaining) : value;
      out += decoder.decode(chunk, { stream: true });
      total += chunk.byteLength;
      if (total >= maxBytes) {
        await reader.cancel();
        break;
      }
    }
    out += decoder.decode();
  } finally {
    reader.releaseLock();
  }
  return out;
}

interface SearchResult {
  title: string;
  url: string;
  snippet: string;
}

async function searchBrave(
  query: string,
  limit: number,
  apiKey: string,
  signal?: AbortSignal,
): Promise<SearchResult[]> {
  const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${limit}`;
  const res = await fetch(url, {
    headers: { Accept: "application/json", "X-Subscription-Token": apiKey },
    signal: withTimeout(signal),
  });
  if (!res.ok) throw new Error(`Brave search failed: HTTP ${res.status}`);
  const data = (await res.json()) as {
    web?: {
      results?: Array<{ title?: string; url?: string; description?: string }>;
    };
  };
  return (data.web?.results ?? []).slice(0, limit).map((r) => ({
    title: r.title ?? "",
    url: r.url ?? "",
    snippet: r.description ?? "",
  }));
}

async function searchDuckDuckGo(
  query: string,
  limit: number,
  signal?: AbortSignal,
): Promise<SearchResult[]> {
  const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
  const res = await fetch(url, {
    headers: {
      "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36",
    },
    signal: withTimeout(signal),
  });
  if (!res.ok) throw new Error(`DuckDuckGo search failed: HTTP ${res.status}`);
  const html = await readTextLimited(res, MAX_FETCH_BYTES);

  const results: SearchResult[] = [];
  const blocks = html.split(/<div[^>]*class="[^"]*\bresult\b[^"]*"[^>]*>/i);
  for (let i = 1; i < blocks.length && results.length < limit; i++) {
    const block = blocks[i];
    const anchorMatch = block.match(
      /<a\b([^>]*\bclass="[^"]*\bresult__a\b[^"]*"[^>]*)>([\s\S]*?)<\/a>/i,
    );
    if (!anchorMatch) continue;
    const hrefMatch = anchorMatch[1].match(/\bhref="([^"]+)"/i);
    if (!hrefMatch) continue;

    let href = decodeHtmlEntities(hrefMatch[1]);
    const uddg = href.match(/[?&]uddg=([^&]+)/);
    if (uddg) {
      try {
        href = decodeURIComponent(uddg[1]);
      } catch {
        // Keep raw URL if percent-encoding is malformed
      }
    }

    const snippetMatch = block.match(
      /<(?:a|div)\b[^>]*class="[^"]*\bresult__snippet\b[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div)>/i,
    );
    results.push({
      title: stripHtml(anchorMatch[2]),
      url: href,
      snippet: snippetMatch ? stripHtml(snippetMatch[1]) : "",
    });
  }
  return results;
}

const webSearchTool = defineTool({
  name: "web_search",
  label: "Web Search",
  description:
    "Search the web for documentation, issues, or recent information. Returns titles, URLs, and snippets.",
  parameters: Type.Object({
    query: Type.String({ description: "Search query" }),
    limit: Type.Optional(
      Type.Number({ description: "Max results (default 5, max 10)" }),
    ),
  }),
  async execute(_toolCallId, params, signal) {
    const limit = Math.min(Math.max(params.limit ?? 5, 1), 10);
    const braveKey = process.env.BRAVE_API_KEY;
    const results = braveKey
      ? await searchBrave(params.query, limit, braveKey, signal)
      : await searchDuckDuckGo(params.query, limit, signal);

    if (results.length === 0) {
      return {
        content: [{ type: "text", text: "No results found." }],
        details: { count: 0 },
      };
    }
    const formatted = results
      .map((r, i) => `${i + 1}. **${r.title}**\n   ${r.url}\n   ${r.snippet}`)
      .join("\n\n");
    return {
      content: [{ type: "text", text: formatted }],
      details: { count: results.length },
    };
  },
});

const webFetchTool = defineTool({
  name: "web_fetch",
  label: "Web Fetch",
  description: "Fetch a URL and extract readable plain text content.",
  parameters: Type.Object({
    url: Type.String({ description: "URL to fetch" }),
    maxChars: Type.Optional(
      Type.Number({ description: "Max characters to return (default 16000)" }),
    ),
  }),
  async execute(_toolCallId, params, signal) {
    const target = validateFetchUrl(params.url);
    const maxChars = Math.min(Math.max(params.maxChars ?? 16000, 500), 60000);
    const res = await fetch(target, {
      headers: {
        "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36",
      },
      signal: withTimeout(signal),
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} fetching ${target.href}`);
    }
    const contentType = res.headers.get("content-type") ?? "";
    const byteBudget = Math.min(maxChars * 4, MAX_FETCH_BYTES);
    const raw = await readTextLimited(res, byteBudget);
    const text = contentType.includes("html") ? stripHtml(raw) : raw;
    const clipped =
      text.length > maxChars
        ? `${text.slice(0, maxChars)}\n\n[Truncated at ${maxChars} chars]`
        : text;
    return {
      content: [{ type: "text", text: clipped }],
      details: { length: text.length },
    };
  },
});

export default function webSearchExtension(pi: ExtensionAPI) {
  pi.registerTool(webSearchTool);
  pi.registerTool(webFetchTool);
}
