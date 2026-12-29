// Stateless Streamable HTTP MCP server. A fresh transport per request: the SDK rejects a reused
// stateless transport, and nothing about a query needs to be remembered.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { z } from 'zod';
import { MAX_QUERY_TOKENS } from '../app/search-core';
import { queryTokens } from '../app/sources';
import { getCmdlet, listModules, searchCmdlets, type ToolResult } from './catalog';

const MAX_LIMIT = 25;
const DEFAULT_LIMIT = 10;
const DEFAULT_RATE_LIMIT = 120;
const DEFAULT_RATE_WINDOW_MS = 60_000;
const MAX_RATE_BUCKETS = 2000;
const MAX_BODY_BYTES = 32_768;

function envPositiveInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

export interface RateLimiter {
  check(key: string, now?: number): { allowed: boolean; retryAfterSec: number };
  reset(): void;
}

/**
 * Lightweight per-isolate rate limiter. Each serverless isolate keeps its own Map, so this bounds
 * single-isolate burst abuse (complementing edge/WAF limits) while capping Map size so spoofed IPs
 * cannot exhaust memory.
 */
export function createRateLimiter(
  limit = envPositiveInt('PSINDEX_MCP_RATE_LIMIT', DEFAULT_RATE_LIMIT),
  windowMs = envPositiveInt('PSINDEX_MCP_RATE_WINDOW_MS', DEFAULT_RATE_WINDOW_MS),
  maxBuckets = MAX_RATE_BUCKETS,
): RateLimiter {
  const buckets = new Map<string, { count: number; resetAt: number }>();
  return {
    check(key: string, now = Date.now()) {
      const entry = buckets.get(key);
      if (entry && now < entry.resetAt) {
        if (entry.count >= limit) {
          return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)) };
        }
        entry.count++;
        return { allowed: true, retryAfterSec: 0 };
      }
      if (entry) buckets.delete(key);
      if (buckets.size >= maxBuckets) {
        for (const [k, v] of buckets) {
          if (now >= v.resetAt) buckets.delete(k);
          if (buckets.size < maxBuckets) break;
        }
        if (buckets.size >= maxBuckets) {
          const oldest = buckets.keys().next().value;
          if (oldest !== undefined) buckets.delete(oldest);
        }
      }
      buckets.set(key, { count: 1, resetAt: now + windowMs });
      return { allowed: true, retryAfterSec: 0 };
    },
    reset() {
      buckets.clear();
    },
  };
}

const defaultRateLimiter = createRateLimiter();

function clientKey(request: Request): string {
  const forwarded = request.headers.get('x-vercel-forwarded-for')
    ?? request.headers.get('x-forwarded-for')
    ?? request.headers.get('x-real-ip')
    ?? '';
  const first = forwarded.split(',')[0]?.trim();
  return first || 'unknown';
}

const readOnly = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
  'access-control-allow-headers': 'content-type, accept, mcp-protocol-version, mcp-session-id, last-event-id',
  'cache-control': 'no-store',
};

function jsonResult(data: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
}

function errorResult(message: string) {
  return { isError: true as const, content: [{ type: 'text' as const, text: message }] };
}

function from<T>(result: ToolResult<T>) {
  return result.ok ? jsonResult(result.data) : errorResult(result.message);
}

function createServer(origin: string) {
  const server = new McpServer({
    name: 'psindex',
    version: '1.0.0',
  }, {
    instructions: 'Search and read Graph, Az, Entra, Exchange, and MECM PowerShell cmdlets from PSIndex. Use search_cmdlets to find a name, then get_cmdlet for its syntax and parameters. Read-only.',
  });
  server.registerTool('search_cmdlets', {
    title: 'Search cmdlets',
    description: 'Search the PSIndex catalog of Microsoft Graph, Azure (Az), Entra, Exchange/Teams/SharePoint, and Configuration Manager PowerShell cmdlets. Matches names (hyphens optional, so getmguser finds Get-MgUser) and short descriptions, using the same ranking as the website. Returns name, module, source, a short description, and the PSIndex page URL. namesOnly lists sources whose descriptions could not be read: there only names were searched and descriptions are empty, so few or no results do not mean nothing matches.',
    inputSchema: {
      query: z.string().trim().min(1).max(200)
        .refine((q) => /[a-z0-9]/i.test(q), 'Query needs an ASCII letter or digit; cmdlet names are ASCII.')
        .refine((q) => queryTokens(q).length <= MAX_QUERY_TOKENS, `Query may contain at most ${MAX_QUERY_TOKENS} words.`)
        .describe('Name, noun, or words to search for. Must contain an ASCII letter or digit, since cmdlet names are ASCII. Hyphens are optional.'),
      module: z.string().trim().min(1).max(200).optional().describe('Limit results to this PowerShell module, for example Microsoft.Graph.Users. Case-insensitive.'),
      limit: z.number().int().min(1).max(MAX_LIMIT).optional().describe(`Maximum results to return. Default ${DEFAULT_LIMIT}, maximum ${MAX_LIMIT}.`),
    },
    annotations: readOnly,
  }, async ({ query, module, limit }) => {
    try {
      return from(await searchCmdlets(origin, query, module, limit ?? DEFAULT_LIMIT));
    } catch (e) {
      console.error('[psindex] search_cmdlets', e);
      return errorResult('The cmdlet index could not be read.');
    }
  });
  server.registerTool('get_cmdlet', {
    title: 'Get cmdlet',
    description: 'Look up a PowerShell cmdlet by name and return the details PSIndex shows: syntax, parameters, description, examples, permissions, module, source, and page URL. The name is case-insensitive. When several cmdlets share it, pass module to select one; otherwise every match is returned. Unknown names return an error.',
    inputSchema: {
      name: z.string().trim().min(1).max(200).describe('Cmdlet name, for example Get-MgUser.'),
      module: z.string().trim().min(1).max(200).optional().describe('PowerShell module, when the name is shared by more than one cmdlet.'),
    },
    annotations: readOnly,
  }, async ({ name, module }) => {
    try {
      return from(await getCmdlet(origin, name, module));
    } catch (e) {
      console.error('[psindex] get_cmdlet', e);
      return errorResult('The cmdlet index could not be read.');
    }
  });
  server.registerTool('list_modules', {
    title: 'List modules',
    description: 'List PowerShell modules in the PSIndex catalog and how many cmdlets each contains. Optionally limit to one source: graph, az, entra, exchange, or mecm.',
    inputSchema: {
      source: z.string().trim().min(1).max(40).optional().describe('Source id (graph, az, entra, exchange, mecm) or its short name. Omit for every source.'),
    },
    annotations: readOnly,
  }, async ({ source }) => {
    try {
      return from(await listModules(source));
    } catch (e) {
      console.error('[psindex] list_modules', e);
      return errorResult('The cmdlet index could not be read.');
    }
  });
  return server;
}

function withCors(res: Response): Response {
  const headers = new Headers(res.headers);
  for (const [key, value] of Object.entries(CORS)) headers.set(key, value);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

function payloadTooLarge(): Response {
  return withCors(new Response(JSON.stringify({
    jsonrpc: '2.0',
    error: { code: -32600, message: 'Request body too large.' },
    id: null,
  }), { status: 413, headers: { 'content-type': 'application/json' } }));
}

/**
 * Reads a request body up to `maxBytes` bytes without trusting `Content-Length` (which can be
 * omitted, chunked, or non-numeric). Returns `null` as soon as the actual byte count exceeds
 * `maxBytes`, cancelling the stream before parsing.
 */
async function readBoundedRequest(request: Request, maxBytes: number): Promise<Request | null> {
  if (!request.body || request.method === 'GET' || request.method === 'HEAD') return request;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const headers = new Headers(request.headers);
  headers.delete('transfer-encoding');
  headers.set('content-length', String(total));
  return new Request(request.url, { method: request.method, headers, body });
}

/** `origin` is the one the client called, which result urls point at. */
export function handleMcp(request: Request, origin: string, limiter: RateLimiter = defaultRateLimiter): Promise<Response> | Response {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  const rate = limiter.check(clientKey(request));
  if (!rate.allowed) {
    return withCors(new Response(JSON.stringify({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Rate limit exceeded. Try again later.' },
      id: null,
    }), {
      status: 429,
      headers: {
        'content-type': 'application/json',
        'retry-after': String(rate.retryAfterSec),
      },
    }));
  }
  const contentLength = Number(request.headers.get('content-length') ?? 0);
  if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) return payloadTooLarge();
  return dispatch(request, origin);
}

async function dispatch(request: Request, origin: string): Promise<Response> {
  let bounded: Request | null;
  try {
    bounded = await readBoundedRequest(request, MAX_BODY_BYTES);
  } catch (e) {
    console.error('[psindex] mcp', e);
    return withCors(new Response(JSON.stringify({
      jsonrpc: '2.0',
      error: { code: -32603, message: 'Internal server error' },
      id: null,
    }), { status: 500, headers: { 'content-type': 'application/json' } }));
  }
  if (!bounded) return payloadTooLarge();
  const server = createServer(origin);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  try {
    await server.connect(transport);
    return withCors(await transport.handleRequest(bounded));
  } catch (e) {
    console.error('[psindex] mcp', e);
    return withCors(new Response(JSON.stringify({
      jsonrpc: '2.0',
      error: { code: -32603, message: 'Internal server error' },
      id: null,
    }), { status: 500, headers: { 'content-type': 'application/json', ...CORS } }));
  } finally {
    await Promise.allSettled([transport.close(), server.close()]);
  }
}
