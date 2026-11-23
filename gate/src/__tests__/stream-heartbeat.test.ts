import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { ServerResponse } from 'node:http';
import { isPreamble } from '../chat.js';
import { streamError } from '../upstream.js';
import { addProvider, chunk, openaiUpstream, parseSse, sleep, startHub, textStream, type Json, type TestHub, type Upstream } from './helpers.js';

/**
 * A model that thinks for a long time answers like the agy bridge does: the stream opens, heartbeat comments keep it alive, an
 * opening chunk without content may come first, and the answer (or an error event) arrives much later.
 */
let h: TestHub | null = null;
let up: Upstream | null = null;
afterEach(async () => {
  await h?.close();
  await up?.close();
  h = up = null;
});

const sse = (res: ServerResponse): void => void res.writeHead(200, { 'Content-Type': 'text/event-stream' });
const comment = (res: ServerResponse, text = 'keep-alive'): boolean => res.write(`: ${text}\n\n`);
const data = (res: ServerResponse, payload: unknown): boolean => res.write(`data: ${typeof payload === 'string' ? payload : JSON.stringify(payload)}\n\n`);
const ROLE = chunk({ role: 'assistant', content: '' });
const errorEvent = (error: Json): Json => ({ error });

interface Boot {
  calls: () => number;
}

async function boot(handler: (n: number, res: ServerResponse) => void | Promise<void>, env: Record<string, string> = {}, providerExtra: Record<string, unknown> = {}): Promise<Boot> {
  let n = 0;
  up = await openaiUpstream({
    chat: async (_req, res) => {
      n++;
      await handler(n, res);
    },
  });
  h = await startHub({ env, setup: hub => addProvider(hub, 'fake', up!, providerExtra) });
  return { calls: () => n };
}

const ask = async (): Promise<{ status: number; text: string; events: Array<Json | string>; headers: Headers }> => {
  const res = await h!.raw('POST', '/v1/chat/completions', { model: 'fake/fake-model', stream: true, messages: [{ role: 'user', content: 'think hard' }] });
  const text = await res.text();
  return { status: res.status, text, events: parseSse(text), headers: res.headers };
};
const errors = (events: Array<Json | string>): Json[] => events.filter((e): e is Json => typeof e !== 'string' && 'error' in e);
/** The error of a failed stream: an event inside it once the hub has started it, a plain HTTP error before that. */
const failure = (r: { status: number; text: string; events: Array<Json | string> }): Json => (r.status === 200 ? errors(r.events)[0]! : (JSON.parse(r.text) as Json));
const answer = (events: Array<Json | string>): string =>
  events
    .filter((e): e is Json => typeof e !== 'string' && Array.isArray(e['choices']))
    .map(c => c.choices[0]?.delta?.content ?? '')
    .join('');

describe('isPreamble', () => {
  it('is an opening chunk that carries nothing', () => {
    assert.ok(isPreamble(chunk({ role: 'assistant', content: '' })));
    assert.ok(isPreamble(chunk({ role: 'assistant' })));
    assert.ok(isPreamble(chunk({ content: null, tool_calls: [] })));
  });
  it('is not a chunk with text, reasoning, a tool call, a finish reason or usage', () => {
    assert.ok(!isPreamble(chunk({ content: 'a' })));
    assert.ok(!isPreamble(chunk({ reasoning_content: 'hm' })));
    assert.ok(!isPreamble(chunk({ tool_calls: [{ index: 0, function: { name: 'f' } }] })));
    assert.ok(!isPreamble(chunk({}, 'stop')));
    assert.ok(!isPreamble({ ...chunk({ role: 'assistant' }), usage: { prompt_tokens: 1 } }));
    assert.ok(!isPreamble({ id: 'x', choices: [], usage: { prompt_tokens: 1 } }));
    assert.ok(!isPreamble({ id: 'x' }));
  });
});

describe('streamError', () => {
  it('reads an error event the way upstreamError reads the HTTP status', () => {
    const rate = streamError({ code: 'rate_limited', type: 'rate_limit_error', message: 'slow', retry_after_s: 29.2 }, 'p', 'm');
    assert.equal(rate.code, 'upstream_rate_limited');
    assert.equal(rate.status, 429);
    assert.equal(rate.headers['Retry-After'], '30');
    const quota = streamError({ code: 'budget_exhausted', message: 'used up', retry_after_s: 5369, reset_at: '2030-01-01T10:00:00Z' }, 'p', 'm');
    assert.equal(quota.code, 'upstream_quota_exhausted');
    assert.equal(quota.extra['reset_at'], '2030-01-01T10:00:00.000Z');
    assert.equal(quota.fallback, true);
    assert.equal(streamError({ code: 'upstream_timeout', message: 'x' }, 'p', 'm').code, 'upstream_timeout');
    assert.equal(streamError({ code: 'upstream_unavailable', message: 'x' }, 'p', 'm').status, 503);
    assert.equal(streamError({ code: 'upstream_unauthenticated', message: 'x' }, 'p', 'm').code, 'upstream_auth_failed');
    const bad = streamError({ code: 'context_length_exceeded', message: 'too long' }, 'p', 'm');
    assert.equal(bad.code, 'context_length_exceeded');
    assert.equal(bad.status, 400);
    assert.equal(bad.fallback, false, 'a request every model would reject is not handed to another');
  });
  it('keeps unknown or empty errors as a generic upstream error', () => {
    for (const raw of [{ message: 'boom' }, 'boom', null, { code: 'weird', message: 'x' }]) {
      const e = streamError(raw, 'p', 'm');
      assert.equal(e.code, 'upstream_error');
      assert.equal(e.fallback, true);
    }
  });
});

describe('a long-thinking upstream', () => {
  it('stays alive on heartbeats longer than its idle timeout, and the answer is relayed once it comes', async () => {
    await boot(async (_n, res) => {
      sse(res);
      data(res, ROLE);
      for (let i = 0; i < 8; i++) {
        comment(res);
        await sleep(100);
      }
      for (const e of textStream(['done ', 'thinking'], true).slice(1)) data(res, e);
      res.end();
    }, {}, { options: { idleTimeoutMs: 1000 } });
    const r = await ask();
    assert.equal(r.status, 200);
    assert.equal(answer(r.events), 'done thinking');
    assert.deepEqual(errors(r.events), []);
    assert.equal(r.events.at(-1), '[DONE]');
    const roles = r.events.filter((e): e is Json => typeof e !== 'string' && e['choices']?.[0]?.delta?.role === 'assistant');
    assert.equal(roles.length, 1, 'the opening chunk was held and sent once, in front of the answer');
    const firstData = r.events.findIndex(e => typeof e !== 'string' && !(e as Json)['error']);
    assert.ok(r.events.slice(0, firstData).every(e => typeof e === 'string' && e.startsWith(':')), 'only comments before the first data event');
  });

  it('is a silence that lasts, not a heartbeat, that trips the idle timeout', async () => {
    const b = await boot(async (_n, res) => {
      sse(res);
      data(res, ROLE);
      comment(res);
      // and then nothing
    }, {}, { options: { idleTimeoutMs: 1000 } });
    const t = Date.now();
    const r = await ask();
    assert.equal(errors(r.events)[0]?.error.code, 'upstream_timeout');
    assert.ok(Date.now() - t < 2500);
    assert.equal(b.calls(), 1);
  });

  it('does not count the opening chunk or a heartbeat as the first byte: a failure after them is retried, once, invisibly', async () => {
    const b = await boot(
      async (n, res) => {
        sse(res);
        data(res, ROLE);
        comment(res);
        await sleep(50);
        if (n === 1) {
          data(res, errorEvent({ message: 'slow down', type: 'rate_limit_error', code: 'rate_limited', retry_after_s: 1 }));
          data(res, '[DONE]');
          return void res.end();
        }
        for (const e of textStream(['second ', 'try'], false).slice(1)) data(res, e);
        res.end();
      },
      { MINDGATE_UPSTREAM_RETRY_MS: '45000' },
    );
    const r = await ask();
    assert.equal(r.status, 200);
    assert.equal(b.calls(), 2);
    assert.equal(answer(r.events), 'second try');
    assert.deepEqual(errors(r.events), []);
    assert.deepEqual(h!.hub.usage.recentLog({ limit: 1 })[0]!.attempts.map(a => a.outcome), ['upstream_rate_limited', 'ok']);
  });

  it('retries an upstream that timed out behind its heartbeats (the same failure it reports as a 504 before them)', async () => {
    const b = await boot(
      async (n, res) => {
        sse(res);
        comment(res);
        await sleep(30);
        if (n === 1) {
          data(res, errorEvent({ message: 'agy did not answer in time', type: 'api_error', code: 'upstream_timeout' }));
          return void res.end();
        }
        for (const e of textStream(['ok'], false).slice(1)) data(res, e);
        res.end();
      },
      { MINDGATE_UPSTREAM_RETRY_MS: '45000' },
    );
    const r = await ask();
    assert.equal(answer(r.events), 'ok');
    assert.equal(b.calls(), 2);
  });

  it('reports a used-up quota that arrives as an event with its reset time, marked as one another model may serve', async () => {
    const b = await boot(
      async (_n, res) => {
        sse(res);
        data(res, ROLE);
        await sleep(300); // past the hub's own keep-alive: the status line is out
        data(res, errorEvent({ message: 'Subscription quota exhausted', type: 'rate_limit_error', code: 'budget_exhausted', retry_after_s: 5369, reset_at: '2031-05-05T10:00:00.000Z' }));
        data(res, '[DONE]');
        res.end();
      },
      { MINDGATE_UPSTREAM_RETRY_MS: '45000' },
    );
    const r = await ask();
    assert.equal(r.status, 200);
    const e = failure(r);
    assert.equal(e['error'].code, 'upstream_quota_exhausted');
    assert.equal(e['error'].reset_at, '2031-05-05T10:00:00.000Z');
    assert.equal(e['error'].fallback, true, 'no answer had gone out');
    assert.equal(b.calls(), 1, 'a used-up quota is not retried');
    assert.equal(r.events.at(-1), '[DONE]');
  });

  it('answers the same quota failure as a plain 429 when it comes before the hub has said anything', async () => {
    await boot(async (_n, res) => {
      sse(res);
      data(res, ROLE);
      data(res, errorEvent({ message: 'Subscription quota exhausted', type: 'rate_limit_error', code: 'budget_exhausted', retry_after_s: 5369 }));
      data(res, '[DONE]');
      res.end();
    });
    const r = await ask();
    assert.equal(r.status, 429);
    assert.equal(r.headers.get('retry-after'), '5369');
    assert.equal(failure(r)['error'].code, 'upstream_quota_exhausted');
  });

  it('answers an upstream whose stream ends after the opening chunk alone as an empty response', async () => {
    await boot(async (_n, res) => {
      sse(res);
      data(res, ROLE);
      data(res, '[DONE]');
      res.end();
    });
    const r = await ask();
    assert.equal(failure(r)['error'].code, 'upstream_empty_response');
    assert.equal(failure(r)['error'].fallback, true);
  });

  it('keeps its own heartbeat going toward the client while it waits for the upstream', async () => {
    await boot(
      async (_n, res) => {
        sse(res);
        await sleep(600); // silent: the upstream sends no comment of its own
        for (const e of textStream(['late'], false).slice(1)) data(res, e);
        res.end();
      },
      {},
      { options: { idleTimeoutMs: 2000 } },
    );
    const r = await ask();
    assert.ok(r.events.filter(e => typeof e === 'string' && e.startsWith(': waiting')).length >= 2, r.text);
    assert.equal(answer(r.events), 'late');
  });
});

