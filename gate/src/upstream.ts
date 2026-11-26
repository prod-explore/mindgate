import { Agent, fetch } from 'undici';
import { HubError } from './errors.js';
import { nextDayStart } from './time.js';
import type { ProviderRecord } from './types.js';
import { isPlainObject } from './util.js';

/**
 * Everything that talks HTTP to an upstream goes through here, so timeouts, abort handling and error mapping are
 * written once.
 *
 * undici's own header/body timeouts are switched off (they default to 5 minutes, which is shorter than a cold 32B
 * model needs to load); the hub enforces its own: a deadline for the first byte, then a limit on silence between
 * chunks of a stream.
 */
const dispatcher = new Agent({ headersTimeout: 0, bodyTimeout: 0, connect: { timeout: 15_000 }, keepAliveTimeout: 30_000 });

/** The client went away or the hub is shutting down. Not a failure of the upstream, so nothing falls back from it. */
export class ClientAbort extends Error {
  constructor() {
    super('request aborted by the client');
    this.name = 'ClientAbort';
  }
}

export interface ProviderRuntime {
  record: ProviderRecord;
  secret: string | null;
  firstByteTimeoutMs: number;
  idleTimeoutMs: number;
}

export interface FetchOptions {
  method?: 'GET' | 'POST' | 'DELETE';
  headers: Record<string, string>;
  body?: string;
  signal: AbortSignal;
  /** Deadline for the response headers. */
  timeoutMs: number;
}

function causeCode(e: unknown): string {
  const err = e as { code?: string; cause?: { code?: string; errors?: Array<{ code?: string }> } } | undefined;
  return err?.cause?.code ?? err?.cause?.errors?.[0]?.code ?? err?.code ?? '';
}

export function unreachable(provider: string, e: unknown): HubError {
  const code = causeCode(e);
  return new HubError({
    status: 502,
    code: 'upstream_unreachable',
    message: `Provider "${provider}" is not reachable${code ? ` (${code})` : ''}`,
    extra: { provider },
    fallback: true,
  });
}

export function timedOut(provider: string, what: string): HubError {
  return new HubError({ status: 504, code: 'upstream_timeout', message: `Provider "${provider}" ${what}`, extra: { provider }, fallback: true });
}

/**
 * Runs `fn` with a deadline for the owner's own checks (connectivity test, model sync, CLI). A deadline that passes is a
 * timeout of the provider, not "the client went away", and is reported as such.
 */
export async function withDeadline<T>(ms: number, provider: string, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const signal = AbortSignal.timeout(ms);
  try {
    return await fn(signal);
  } catch (e) {
    if (e instanceof ClientAbort && signal.aborted) throw timedOut(provider, `did not answer within ${Math.round(ms / 1000)}s`);
    throw e;
  }
}

/** Sends the request and resolves once the response headers are in. The body is still unread. */
export async function send(provider: ProviderRecord, url: string, opts: FetchOptions): Promise<Awaited<ReturnType<typeof fetch>>> {
  if (opts.signal.aborted) throw new ClientAbort();
  const ac = new AbortController();
  let timedOutFlag = false;
  const onAbort = () => ac.abort();
  opts.signal.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => {
    timedOutFlag = true;
    ac.abort();
  }, opts.timeoutMs);
  try {
    return await fetch(url, {
      method: opts.method ?? 'POST',
      headers: opts.headers,
      ...(opts.body !== undefined ? { body: opts.body } : {}),
      signal: ac.signal,
      dispatcher,
    });
  } catch (e) {
    if (opts.signal.aborted) throw new ClientAbort();
    if (timedOutFlag) throw timedOut(provider.id, `did not answer within ${Math.round(opts.timeoutMs / 1000)}s`);
    throw unreachable(provider.id, e);
  } finally {
    clearTimeout(timer);
    opts.signal.removeEventListener('abort', onAbort);
  }
}

type Res = Awaited<ReturnType<typeof fetch>>;

/** Reads a small body (errors, model lists) with a size cap so a misbehaving upstream cannot fill memory. */
export async function readText(res: Res, maxBytes = 1_000_000): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      chunks.push(value);
      if (size > maxBytes) {
        await reader.cancel();
        break;
      }
    }
  } catch {
    /* a body that breaks halfway is reported by the caller as an empty or partial text */
  }
  return Buffer.concat(chunks).toString('utf8');
}

function retryAfterSeconds(res: Res): string | undefined {
  const raw = res.headers.get('retry-after');
  if (!raw) return undefined;
  if (/^\d+$/.test(raw)) return raw;
  const at = Date.parse(raw);
  return Number.isNaN(at) ? undefined : String(Math.max(1, Math.ceil((at - Date.now()) / 1000)));
}

/**
 * The time zone in which Google resets its per-day quotas (midnight Pacific). Used for any upstream whose error body
 * reports a per-day quota in Google's format; the body decides, never the provider's name or URL.
 */
const DAILY_QUOTA_TZ = 'America/Los_Angeles';

/** A `retryDelay` longer than this cannot be a per-minute window: the quota is used up for the day. */
const DAILY_RETRY_DELAY_S = 600;

/** What Google's error format (google.rpc.Status) says about a 429 beyond the message. */
export interface QuotaDetails {
  /** `google.rpc.RetryInfo.retryDelay`, in seconds. */
  retryDelayS?: number;
  /** `quotaId` and `quotaMetric` of every `google.rpc.QuotaFailure` violation. */
  quotaNames: string[];
}

/** A protobuf Duration as JSON: "37s", "1.402s", a plain number of seconds, or `{ seconds, nanos }`. */
function durationSeconds(v: unknown): number | undefined {
  if (typeof v === 'number') return Number.isFinite(v) && v >= 0 ? v : undefined;
  if (typeof v === 'string') {
    const m = /^\s*(\d+(?:\.\d+)?)\s*s?\s*$/i.exec(v);
    return m ? Number(m[1]) : undefined;
  }
  if (typeof v === 'object' && v !== null) {
    const d = v as { seconds?: unknown; nanos?: unknown };
    const seconds = durationSeconds(typeof d.seconds === 'string' ? Number(d.seconds) : d.seconds);
    if (seconds === undefined) return undefined;
    const nanos = typeof d.nanos === 'number' && Number.isFinite(d.nanos) ? d.nanos : 0;
    return seconds + nanos / 1e9;
  }
  return undefined;
}

/**
 * Reads `error.details[]` of a Google-style error (the body may be wrapped in an array, as the OpenAI compatibility
 * endpoint of Gemini does it). Everything missing or malformed is simply left out.
 */
export function quotaDetails(text: string): QuotaDetails {
  const out: QuotaDetails = { quotaNames: [] };
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    return out;
  }
  const o = (Array.isArray(j) ? j[0] : j) as { error?: { details?: unknown } } | undefined;
  const details = o?.error?.details;
  if (!Array.isArray(details)) return out;
  for (const d of details as Array<Record<string, unknown> | null>) {
    const type = typeof d?.['@type'] === 'string' ? d['@type'] : '';
    if (type.endsWith('google.rpc.RetryInfo')) {
      const s = durationSeconds(d?.['retryDelay']);
      if (s !== undefined) out.retryDelayS = out.retryDelayS === undefined ? s : Math.max(out.retryDelayS, s);
    } else if (type.endsWith('google.rpc.QuotaFailure') && Array.isArray(d?.['violations'])) {
      for (const v of d['violations'] as Array<Record<string, unknown> | null>) {
        for (const k of ['quotaId', 'quotaMetric']) if (typeof v?.[k] === 'string') out.quotaNames.push(v[k]);
      }
    }
  }
  return out;
}

/** Pulls a human-readable message and the upstream's own error code out of whatever JSON an upstream returns. */
export function describeError(text: string): { message: string; code: string | undefined } {
  try {
    const j = JSON.parse(text) as unknown;
    const o = (Array.isArray(j) ? j[0] : j) as Record<string, unknown> | undefined;
    const err = (o?.['error'] ?? o) as Record<string, unknown> | string | undefined;
    if (typeof err === 'string') return { message: err, code: undefined };
    const message = typeof err?.['message'] === 'string' ? err['message'] : '';
    const code = typeof err?.['code'] === 'string' ? err['code'] : typeof err?.['type'] === 'string' ? err['type'] : undefined;
    if (message) return { message, code };
  } catch {
    /* not JSON */
  }
  return { message: text.trim().slice(0, 300) || 'no details', code: undefined };
}

/**
 * Upstream codes that mean the quota or credit is used up, as opposed to "too fast": `budget_exhausted` (another
 * MindGate, or a wrapper that answers in its format) and OpenAI's `insufficient_quota`.
 */
const QUOTA_CODES = new Set(['budget_exhausted', 'insufficient_quota']);

/** The moment an upstream says its quota comes back (`error.reset_at`, ISO 8601), when it says so. */
export function upstreamResetAt(text: string): string | undefined {
  try {
    const j = JSON.parse(text) as { error?: { reset_at?: unknown } } | undefined;
    const at = j?.error?.reset_at;
    return typeof at === 'string' && !Number.isNaN(Date.parse(at)) ? new Date(at).toISOString() : undefined;
  } catch {
    return undefined;
  }
}

/** Ollama / llama.cpp messages for a generated tool call that is not valid JSON. */
const TOOL_PARSE_ERROR = /looks like object|can'?t find closing|error parsing tool call|invalid tool call|failed to parse.*tool/i;

/** A 5xx whose body says the real problem was a 4xx of the model server's own (or an unparseable tool call). */
export function embeddedClientStatus(body: string): number | null {
  const m = /\b(?:error|status)\W{0,3}(4\d\d)\b/i.exec(body) ?? /\b(4\d\d)\s+(?:bad request|unprocessable)/i.exec(body);
  if (m) {
    const status = Number(m[1]);
    return status === 408 || status === 429 ? null : status; // those two are worth retrying
  }
  return TOOL_PARSE_ERROR.test(body) ? 400 : null;
}

/** Machine-readable size and context limits an upstream may attach to a rejected request. */
const LIMIT_FIELDS = ['limit_tokens', 'limit_bytes', 'received_bytes'] as const;

export function extractLimitFields(raw: unknown): Record<string, number> {
  const top = Array.isArray(raw) ? raw[0] : raw;
  if (!isPlainObject(top)) return {};
  const o = isPlainObject(top['error']) ? top['error'] : top;
  const out: Record<string, number> = {};
  for (const k of LIMIT_FIELDS) {
    const v = o[k];
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) out[k] = v;
  }
  return out;
}

/**
 * Turns a non-2xx upstream answer into the hub's error.
 *
 * Credentials the upstream rejects are the hub's problem, not the client's, so 401/403 become 502 — a 401 here would
 * look like the *client's* key was wrong. Failures that retrying elsewhere could fix allow a fallback; a request the
 * upstream rejected as invalid does not, because every target would reject it the same way.
 */
export async function upstreamError(res: Res, provider: string, model: string, now: Date = new Date()): Promise<HubError> {
  const text = await readText(res, 64_000);
  const { message, code } = describeError(text);
  const detail = `${provider}: ${message}`;
  const extra = { provider, model, upstream_status: res.status };
  const s = res.status;
  if (s === 429) {
    const header = retryAfterSeconds(res);
    const quota = quotaDetails(text);
    // The Retry-After header wins; Google puts the same information in the body (`RetryInfo.retryDelay`) and sends no header.
    const bodyDelay = quota.retryDelayS === undefined ? undefined : String(Math.max(1, Math.ceil(quota.retryDelayS)));
    const wait = header ?? bodyDelay;
    const headers = wait ? { headers: { 'Retry-After': wait } } : {};
    // A used-up subscription or credit is not "slow down": waiting seconds will not help, and the client can show when it comes back.
    if (code && QUOTA_CODES.has(code)) {
      const resetAt = upstreamResetAt(text);
      return new HubError({ status: 429, code: 'upstream_quota_exhausted', message: detail, extra: { ...extra, ...(resetAt ? { reset_at: resetAt } : {}) }, fallback: true, ...headers });
    }
    // Google's free tier says "per day" in the quota name, or asks to wait longer than any per-minute window lasts.
    const daily = quota.quotaNames.some(n => /PerDay/i.test(n)) || (quota.retryDelayS !== undefined && quota.retryDelayS > DAILY_RETRY_DELAY_S);
    if (daily) {
      const resetAt = nextDayStart(now, DAILY_QUOTA_TZ);
      const untilReset = String(Math.max(1, Math.ceil((resetAt.getTime() - now.getTime()) / 1000)));
      return new HubError({ status: 429, code: 'upstream_quota_exhausted', message: detail, extra: { ...extra, reset_at: resetAt.toISOString() }, fallback: true, headers: { 'Retry-After': untilReset } });
    }
    return new HubError({
      status: 429,
      code: 'upstream_rate_limited',
      message: detail,
      extra: header === undefined && bodyDelay !== undefined ? { ...extra, retry_after_s: Number(bodyDelay) } : extra,
      fallback: true,
      ...headers,
    });
  }
  if (s === 401 || s === 403) return new HubError({ status: 502, code: 'upstream_auth_failed', message: `${provider} rejected the credentials stored for it (${message})`, extra, fallback: true });
  if (s === 404) return new HubError({ status: 404, code: 'model_not_found', message: `${provider} does not know the model "${model}" (${message})`, extra, fallback: true });
  if (s === 408 || s === 504) return new HubError({ status: 504, code: 'upstream_timeout', message: detail, extra, fallback: true });
  if (s === 503 || s === 529) {
    // An overloaded upstream sometimes says how long to hold off; the hub's own retry honours it.
    const wait = retryAfterSeconds(res);
    return new HubError({ status: 503, code: 'upstream_overloaded', message: detail, extra, fallback: true, ...(wait ? { headers: { 'Retry-After': wait } } : {}) });
  }
  if (s >= 500) {
    // Ollama and llama.cpp answer 500 for a request that can never succeed (a generated tool call that is not valid JSON).
    // Retrying or failing over would only repeat it, so it is reported as the client error it is.
    const real = embeddedClientStatus(text);
    if (real) return new HubError({ status: 400, code: 'upstream_bad_request', message: detail, extra });
    return new HubError({ status: 502, code: 'upstream_error', message: detail, extra, fallback: true });
  }
  if (s === 400 || s === 413 || s === 422) {
    // Keep the upstream's code when it has a recognisable one (context_length_exceeded, invalid_api_key...) so
    // clients can react to it as they would against the provider directly.
    const safe = code && /^[a-z0-9_.-]{3,64}$/.test(code) ? code : 'upstream_bad_request';
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      /* not JSON */
    }
    return new HubError({ status: s === 413 ? 413 : 400, code: safe, message: detail, extra: { ...extra, ...extractLimitFields(parsed) } });
  }
  return new HubError({ status: 502, code: 'upstream_error', message: detail, extra, fallback: true });
}

/**
 * The hub's error for an `{ "error": {...} }` event that arrives inside an event stream. Once an upstream has started its
 * stream (a keep-alive is enough) it can no longer use an HTTP status, so a wrapper that answers 429 `budget_exhausted`
 * before the first heartbeat answers the same failure as an event after it. The code decides, exactly as the status does in
 * upstreamError: a used-up quota is not retried, "not now" and a timeout are, a rejected request is not passed on to another model.
 */
export function streamError(raw: unknown, provider: string, model: string): HubError {
  const o = (typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const message = typeof o['message'] === 'string' && o['message'] ? o['message'] : 'the upstream reported an error mid-answer';
  const type = typeof o['type'] === 'string' ? o['type'] : '';
  const code = (typeof o['code'] === 'string' ? o['code'] : type).toLowerCase();
  const detail = `${provider}: ${message}`;
  const extra = { provider, model };
  const wait = typeof o['retry_after_s'] === 'number' && Number.isFinite(o['retry_after_s']) && o['retry_after_s'] > 0 ? String(Math.ceil(o['retry_after_s'])) : undefined;
  const headers = wait ? { headers: { 'Retry-After': wait } } : {};
  if (QUOTA_CODES.has(code) || code === 'upstream_quota_exhausted') {
    const at = typeof o['reset_at'] === 'string' && !Number.isNaN(Date.parse(o['reset_at'])) ? new Date(o['reset_at']).toISOString() : undefined;
    return new HubError({ status: 429, code: 'upstream_quota_exhausted', message: detail, extra: { ...extra, ...(at ? { reset_at: at } : {}) }, fallback: true, ...headers });
  }
  if (/^(upstream_)?rate_?limit/.test(code) || type === 'rate_limit_error') {
    return new HubError({ status: 429, code: 'upstream_rate_limited', message: detail, extra, fallback: true, ...headers });
  }
  if (/timeout|timed_out/.test(code)) return new HubError({ status: 504, code: 'upstream_timeout', message: detail, extra, fallback: true });
  if (/overload|unavailable/.test(code)) return new HubError({ status: 503, code: 'upstream_overloaded', message: detail, extra, fallback: true, ...headers });
  if (/authentication|unauthenticated|auth_failed|invalid_api_key/.test(code)) {
    return new HubError({ status: 502, code: 'upstream_auth_failed', message: `${provider} rejected the credentials stored for it (${message})`, extra, fallback: true });
  }
  if (/context_length|invalid_|unsupported_|bad_request/.test(code)) {
    const safe = /^[a-z0-9_.-]{3,64}$/.test(code) ? code : 'upstream_bad_request';
    return new HubError({ status: 400, code: safe, message: detail, extra: { ...extra, ...extractLimitFields(o) } });
  }
  return new HubError({ status: 502, code: 'upstream_error', message: detail, extra, fallback: true });
}

/** A request/response round trip with a JSON body, under one deadline for the whole exchange. */
export async function fetchJson(provider: ProviderRecord, url: string, opts: FetchOptions, model: string): Promise<{ json: unknown; res: Res }> {
  const res = await send(provider, url, opts);
  if (!res.ok) throw await upstreamError(res, provider.id, model);
  const text = await readText(res, 64_000_000);
  try {
    return { json: JSON.parse(text), res };
  } catch {
    throw new HubError({
      status: 502,
      code: 'upstream_invalid_response',
      message: `Provider "${provider.id}" answered with something that is not JSON`,
      extra: { provider: provider.id, model },
      fallback: true,
    });
  }
}

/** One server-sent event: a `data` event, or a comment line (an upstream's keep-alive). */
export type SseEvent = { kind: 'data'; event?: string; data: string } | { kind: 'comment'; text: string };

function parseBlock(block: string): SseEvent | null {
  let event: string | undefined;
  const data: string[] = [];
  const comments: string[] = [];
  for (const line of block.split(/\r?\n/)) {
    if (line.startsWith(':')) comments.push(line.slice(1).trim());
    else if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) data.push(line.slice(line[5] === ' ' ? 6 : 5));
  }
  if (data.length) return { kind: 'data', ...(event ? { event } : {}), data: data.join('\n') };
  if (comments.length) return { kind: 'comment', text: comments.join(' ') };
  return null;
}

/** Splits a byte stream into SSE events. Gives up with `upstream_timeout` when the stream goes silent for `idleMs`. */
export async function* readSse(body: ReadableStream<Uint8Array> | null, opts: { idleMs: number; signal: AbortSignal; provider: string }): AsyncGenerator<SseEvent, void, void> {
  if (!body) return;
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  const onAbort = () => void reader.cancel().catch(() => undefined);
  opts.signal.addEventListener('abort', onAbort, { once: true });
  try {
    for (;;) {
      let timer: NodeJS.Timeout | undefined;
      const stalled = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(timedOut(opts.provider, `went silent for ${Math.round(opts.idleMs / 1000)}s mid-answer`)), opts.idleMs);
      });
      let chunk: Awaited<ReturnType<typeof reader.read>>;
      try {
        chunk = await Promise.race([reader.read(), stalled]);
      } catch (e) {
        if (opts.signal.aborted) throw new ClientAbort();
        if (e instanceof HubError) throw e;
        throw new HubError({ status: 502, code: 'upstream_stream_interrupted', message: `The connection to "${opts.provider}" broke mid-answer`, extra: { provider: opts.provider }, fallback: true });
      } finally {
        clearTimeout(timer);
      }
      if (chunk.done) break;
      buf += decoder.decode(chunk.value, { stream: true });
      for (;;) {
        const m = /\r?\n\r?\n/.exec(buf);
        if (!m) break;
        const block = buf.slice(0, m.index);
        buf = buf.slice(m.index + m[0].length);
        const ev = parseBlock(block);
        if (ev) yield ev;
      }
    }
    buf += decoder.decode();
    if (buf.trim()) {
      const ev = parseBlock(buf);
      if (ev) yield ev;
    }
  } finally {
    opts.signal.removeEventListener('abort', onAbort);
    void reader.cancel().catch(() => undefined);
  }
}
