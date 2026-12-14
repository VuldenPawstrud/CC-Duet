const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { JSDOM } = require('jsdom');

const DIR = process.argv[2] || '/home/user/duo';
const duo = require(path.join(DIR, 'app.js'));
let passed = 0;
const tests = [];
const test = (name, fn) => tests.push([name, fn]);
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ---------- a fake Anthropic + OpenAI ---------- */
function sse(events, { delay = 5, split = true } = {}) {
  // events: array of [event, dataObj]; splits text into awkward chunks to test the parser
  const text = events.map(([ev, d]) => (ev ? `event: ${ev}\r\n` : '') + `data: ${typeof d === 'string' ? d : JSON.stringify(d)}\r\n\r\n`).join('');
  const enc = new TextEncoder();
  const chunks = [];
  if (split === 'event') for (const part of text.split(/(?<=\r\n\r\n)/)) chunks.push(part);
  else if (split) for (let i = 0; i < text.length; i += 7) chunks.push(text.slice(i, i + 7)); else chunks.push(text);
  return chunks.map(c => enc.encode(c));
}
function makeFetch(handler) {
  const calls = [];
  const f = async (url, opts = {}) => {
    calls.push({ url, opts, body: opts.body ? JSON.parse(opts.body) : null });
    const out = await handler(url, opts, calls.length);
    if (out.json !== undefined) {
      return new Response(JSON.stringify(out.json), { status: out.status || 200, headers: Object.assign({ 'content-type': 'application/json' }, out.headers || {}) });
    }
    if (out.networkError) throw new TypeError('Failed to fetch');
    const chunks = out.chunks;
    const signal = opts.signal;
    const stream = new ReadableStream({
      async start(ctrl) {
        for (const c of chunks) {
          if (signal && signal.aborted) { ctrl.error(new DOMException('Aborted', 'AbortError')); return; }
          await sleep(out.delay || 2);
          ctrl.enqueue(c);
        }
        ctrl.close();
      }
    });
    if (signal) signal.addEventListener('abort', () => { /* reader sees it on next chunk */ });
    return new Response(stream, { status: 200, headers: Object.assign({ 'content-type': 'text/event-stream' }, out.headers || {}) });
  };
  f.calls = calls;
  return f;
}
const claudeEvents = (text, usage) => [
  ['message_start', { type: 'message_start', message: Object.assign({ id: 'm', content: [] }, usage ? { model: usage.model, usage: { input_tokens: usage.input, cache_read_input_tokens: usage.cacheRead || 0, cache_creation_input_tokens: usage.cacheWrite || 0, output_tokens: 1 } } : {}) }],
  ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }],
  ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '' } }],
  ['content_block_stop', { type: 'content_block_stop', index: 0 }],
  ['ping', { type: 'ping' }],
  ...text.match(/.{1,5}/gs).map(t => ['content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: t } }]),
  ['message_delta', Object.assign({ type: 'message_delta', delta: { stop_reason: 'end_turn' } }, usage ? { usage: { output_tokens: usage.output } } : {})],
  ['message_stop', { type: 'message_stop' }]
];
const openaiEvents = (text, usage) => [
  [null, { type: 'response.created', response: { id: 'r' } }],
  [null, { type: 'response.reasoning_summary_text.delta', delta: 'hmm' }],
  ...text.match(/.{1,4}/gs).map(t => [null, { type: 'response.output_text.delta', delta: t }]),
  [null, { type: 'response.completed', response: Object.assign({ status: 'completed' }, usage ? { model: usage.model, usage: { input_tokens: usage.input, input_tokens_details: { cached_tokens: usage.cached || 0 }, output_tokens: usage.output } } : {}) }]
];
const collect = () => { let s = ''; const f = t => { s += t; }; f.get = () => s; return f; };

/* ---------- unit: markdown ---------- */
test('markdown basics and safety', () => {
  const h = duo.md('# Title\n\nSome **bold** and *it* and `x<y`\n\n- a\n- b\n  - nested\n\n1. one\n2. two\n\n```js\nif (a < b) alert("<hi>")\n```\n\n> quote\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n---\n[ok](https://example.com) https://a.com/x?y=1&z=2. <img src=x onerror=alert(1)> [bad](javascript:alert(1))');
  assert(h.includes('<h1>Title</h1>'));
  assert(h.includes('<strong>bold</strong>') && h.includes('<em>it</em>'));
  assert(h.includes('<code>x&lt;y</code>'));
  assert(/<ul><li>a<\/li><li>b<ul><li>nested<\/li><\/ul><\/li><\/ul>/.test(h), h);
  assert(h.includes('<ol><li>one</li><li>two</li></ol>'));
  assert(h.includes('if (a &lt; b) alert(&quot;&lt;hi&gt;&quot;)'));
  assert(h.includes('<blockquote><p>quote</p></blockquote>'));
  assert(h.includes('<table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>'));
  assert(h.includes('<hr>'));
  assert(h.includes('<a href="https://example.com" target="_blank" rel="noopener noreferrer">ok</a>'));
  assert(h.includes('href="https://a.com/x?y=1&amp;z=2"') && h.includes('</a>.'), h);
  assert(!/<img/i.test(h) && !h.includes('href="javascript'), 'no raw html or js links');
  // the DOM agrees there is no element with an event handler
  const dom = new JSDOM(`<div>${h}</div>`);
  assert(!dom.window.document.querySelector('[onerror],img,script'));
});
test('markdown: unfinished code fence while streaming, ordered start, plain lines', () => {
  assert(duo.md('```py\nprint(1)').includes('<pre><code>print(1)</code></pre>'));
  assert(duo.md('3. c\n4. d').startsWith('<ol start="3">'));
  assert.strictEqual(duo.md('a\nb'), '<p>a<br>b</p>');
  assert.strictEqual(duo.md(''), '');
  assert(duo.md('snake_case_name and 2*3*4').includes('snake_case_name') && !duo.md('snake_case_name').includes('<em>'));
});

/* ---------- unit: turns ---------- */
test('history sent to the API skips errors and joins same-speaker turns', () => {
  const out = duo.apiMessages([
    { role: 'assistant', content: 'orphan' },
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: '', error: { title: 'x' } },
    { role: 'user', content: 'again' },
    { role: 'assistant', content: 'hello' }
  ]);
  assert.deepStrictEqual(out, [{ role: 'user', content: 'hi\n\nagain' }, { role: 'assistant', content: 'hello' }]);
});

/* ---------- unit: errors ---------- */
test('error messages say what went wrong', () => {
  const E = (p, o) => duo.explain(p, o).title;
  assert.strictEqual(E('claude', { status: 401, type: 'authentication_error' }), "Your Claude API key didn't work");
  assert.strictEqual(E('openai', { status: 429, code: 'insufficient_quota', message: 'You exceeded your current quota' }), 'Your OpenAI account is out of credit');
  assert.strictEqual(E('claude', { status: 400, type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API.' }), 'Your Anthropic account is out of credit');
  assert.strictEqual(E('claude', { status: 402, type: 'billing_error' }), 'Your Anthropic account is out of credit');
  assert.strictEqual(E('openai', { status: 404, code: 'model_not_found', model: 'gpt-x' }), 'The model "gpt-x" isn\'t available');
  assert.strictEqual(E('claude', { status: 429, type: 'rate_limit_error' }), 'Too many messages too fast');
  assert.strictEqual(E('claude', { status: 529, type: 'overloaded_error' }), 'Claude is busy right now');
  assert.strictEqual(E('openai', { status: 0 }), "Couldn't reach OpenAI");
  assert.strictEqual(E('openai', { status: 0, offline: true }), "You're offline");
  assert.strictEqual(E('claude', { status: 400, message: 'prompt is too long: 2000000 tokens > 1000000 maximum' }), 'This chat is too long now');
});

/* ---------- unit: API calls ---------- */
test('Claude call: right headers, body and streamed text', async () => {
  const f = makeFetch(() => ({ chunks: sse(claudeEvents('Hello there, friend!')) }));
  global.fetch = f;
  const out = collect();
  const r = await duo.callClaude({ key: 'sk-ant-1', model: 'claude-opus-5-5', messages: [{ role: 'user', content: 'hi' }], onText: out });
  assert.strictEqual(out.get(), 'Hello there, friend!');
  assert.strictEqual(r.note, null);
  const c = f.calls[0];
  assert.strictEqual(c.url, 'https://api.anthropic.com/v1/messages');
  assert.strictEqual(c.opts.headers['x-api-key'], 'sk-ant-1');
  assert.strictEqual(c.opts.headers['anthropic-version'], '2026-10-21');
  assert.strictEqual(c.opts.headers['anthropic-dangerous-direct-browser-access'], 'true');
  assert.strictEqual(c.opts.headers['anthropic-beta'], 'server-side-fallback-2026-07-01');
  assert.strictEqual(c.body.fallbacks, 'default');
  assert.strictEqual(c.body.stream, true);
  assert.strictEqual(c.body.model, 'claude-opus-5-5');
  assert(!('temperature' in c.body) && !('thinking' in c.body));
  assert.deepStrictEqual(c.body.messages, [{ role: 'user', content: 'hi' }]);
  assert.deepStrictEqual(c.body.cache_control, { type: 'ephemeral' }, 'caching is on');
});
test('Claude call: reports tokens used and rate limits; a turn with its own cache mark gets no second one', async () => {
  const f = makeFetch(() => ({
    chunks: sse(claudeEvents('Cached answer', { model: 'claude-opus-5-5', input: 12, cacheRead: 4000, cacheWrite: 300, output: 55 })),
    headers: {
      'anthropic-ratelimit-requests-limit': '50', 'anthropic-ratelimit-requests-remaining': '49', 'anthropic-ratelimit-requests-reset': '2026-12-14T20:01:00Z',
      'anthropic-ratelimit-input-tokens-limit': '40000', 'anthropic-ratelimit-input-tokens-remaining': '35000', 'anthropic-ratelimit-input-tokens-reset': '2026-12-14T20:00:30Z',
      'anthropic-ratelimit-output-tokens-limit': '8000', 'anthropic-ratelimit-output-tokens-remaining': '7900'
    }
  }));
  global.fetch = f;
  let used = null, lim = null;
  const msgs = [{ role: 'user', content: [{ type: 'text', text: 'a', cache_control: { type: 'ephemeral' } }, { type: 'text', text: '[App] note' }] }];
  await duo.callClaude({ key: 'k', model: 'claude-opus-5-5', messages: msgs, onText: () => {}, onUsage: u => { used = u; }, onLimits: l => { lim = l; } });
  assert.deepStrictEqual(used, { model: 'claude-opus-5-5', input: 12, output: 55, cacheRead: 4000, cacheWrite: 300 });
  assert(!('cache_control' in f.calls[0].body));
  assert.deepStrictEqual(lim.rows.map(r => [r.kind, r.limit, r.remaining]), [['requests', 50, 49], ['input-tokens', 40000, 35000], ['output-tokens', 8000, 7900]]);
  assert.strictEqual(lim.rows[0].reset, Date.parse('2026-12-14T20:01:00Z'));
  // tokens are still counted when a reply fails half-way
  used = null;
  global.fetch = makeFetch(() => ({ chunks: sse([claudeEvents('x', { model: 'claude-sonnet-5-5', input: 9, output: 0 })[0], ['error', { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }]]) }));
  await assert.rejects(duo.callClaude({ key: 'k', model: 'claude-sonnet-5-5', messages: [], onText: () => {}, onUsage: u => { used = u; } }));
  assert.strictEqual(used.input, 9);
});
test('Claude call: Haiku gets no fallback option; a refused fallback option is retried without it', async () => {
  let f = makeFetch(() => ({ chunks: sse(claudeEvents('ok')) }));
  global.fetch = f;
  await duo.callClaude({ key: 'k', model: 'claude-haiku-5-5', messages: [{ role: 'user', content: 'hi' }], onText: () => {} });
  assert(!f.calls[0].opts.headers['anthropic-beta'] && !('fallbacks' in f.calls[0].body));
  f = makeFetch((u, o, n) => n === 1 ? { status: 400, json: { type: 'error', error: { type: 'invalid_request_error', message: 'Unexpected value(s) `server-side-fallback-2026-07-01` for the `anthropic-beta` header.' } } } : { chunks: sse(claudeEvents('second try')) });
  global.fetch = f;
  const out = collect();
  await duo.callClaude({ key: 'k', model: 'claude-opus-5-5', messages: [{ role: 'user', content: 'hi' }], onText: out });
  assert.strictEqual(f.calls.length, 2);
  assert(!f.calls[1].opts.headers['anthropic-beta']);
  assert.strictEqual(out.get(), 'second try');
});
test('Claude call: error in the middle of a stream, cut-off note', async () => {
  global.fetch = makeFetch(() => ({ chunks: sse([['content_block_delta', { type: 'content_block_delta', delta: { type: 'text_delta', text: 'par' } }], ['error', { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }]]) }));
  await assert.rejects(duo.callClaude({ key: 'k', model: 'claude-sonnet-5-5', messages: [], onText: () => {} }), e => e.info.title === 'Claude is busy right now');
  global.fetch = makeFetch(() => ({ chunks: sse([['content_block_delta', { type: 'content_block_delta', delta: { type: 'text_delta', text: 'x' } }], ['message_delta', { type: 'message_delta', delta: { stop_reason: 'max_tokens' } }]]) }));
  const r = await duo.callClaude({ key: 'k', model: 'claude-sonnet-5-5', messages: [], onText: () => {} });
  assert(/length limit/.test(r.note));
});
test('ChatGPT call: right headers, body and streamed text', async () => {
  const f = makeFetch(() => ({ chunks: sse(openaiEvents('Hi! How can I help?')) }));
  global.fetch = f;
  const out = collect();
  await duo.callOpenAI({ key: 'sk-o', model: 'gpt-6.2-sol', messages: [{ role: 'user', content: 'yo' }], onText: out });
  assert.strictEqual(out.get(), 'Hi! How can I help?');
  const c = f.calls[0];
  assert.strictEqual(c.url, 'https://api.openai.com/v1/responses');
  assert.strictEqual(c.opts.headers.authorization, 'Bearer sk-o');
  assert.strictEqual(c.body.stream, true);
  assert.strictEqual(c.body.store, false);
  assert.deepStrictEqual(c.body.input, [{ role: 'user', content: 'yo' }]);
  assert(typeof c.body.instructions === 'string');
  assert(!('prompt_cache_key' in c.body));
});
test('ChatGPT call: cache key, tokens used (cached part split out) and rate limits', async () => {
  const f = makeFetch(() => ({
    chunks: sse(openaiEvents('ok', { model: 'gpt-6.2-sol-2026-11-20', input: 5000, cached: 4096, output: 80 })),
    headers: { 'x-ratelimit-limit-requests': '500', 'x-ratelimit-remaining-requests': '499', 'x-ratelimit-reset-requests': '120ms', 'x-ratelimit-limit-tokens': '30000', 'x-ratelimit-remaining-tokens': '25000', 'x-ratelimit-reset-tokens': '6m0s' }
  }));
  global.fetch = f;
  let used = null, lim = null;
  const t0 = Date.now();
  await duo.callOpenAI({ key: 'k', model: 'gpt-6.2-sol', messages: [{ role: 'user', content: 'yo' }], cacheKey: 'ccduet-abc', onText: () => {}, onUsage: u => { used = u; }, onLimits: l => { lim = l; } });
  assert.strictEqual(f.calls[0].body.prompt_cache_key, 'ccduet-abc');
  assert.deepStrictEqual(used, { model: 'gpt-6.2-sol-2026-11-20', input: 904, output: 80, cacheRead: 4096, cacheWrite: 0 });
  assert.deepStrictEqual(lim.rows.map(r => [r.kind, r.limit, r.remaining]), [['requests', 500, 499], ['tokens', 30000, 25000]]);
  assert(Math.abs(lim.rows[1].reset - t0 - 360000) < 2000);
  // a 429 still records the wait
  global.fetch = makeFetch(() => ({ status: 429, json: { error: { code: 'rate_limit_exceeded', message: 'slow down' } }, headers: { 'retry-after': '20' } }));
  lim = null;
  await assert.rejects(duo.callOpenAI({ key: 'k', model: 'gpt-6.2-sol', messages: [], onText: () => {}, onLimits: l => { lim = l; } }), e => /Too many/.test(e.info.title));
  assert.strictEqual(lim.retryAfter, 20);
});
test('rate-limit headers: reset times', () => {
  const { parseDuration } = duo;
  assert.strictEqual(parseDuration('6m0s'), 360000);
  assert.strictEqual(parseDuration('1h2m3.5s'), 3723500);
  assert.strictEqual(parseDuration('20ms'), 20);
  assert.strictEqual(parseDuration('2'), 2000);
  assert.strictEqual(parseDuration(''), null);
  assert.strictEqual(duo.readLimits('claude', new Headers({})), null);
});
test('task board: lines are read, hidden and applied once', () => {
  const { parseTaskOps, applyTaskOps, boardNote, streamView } = duo;
  const r = parseTaskOps('I\'ll take the outline.\n[TASK NEW @claude] Write the outline\n[TASK NEW @chatgpt] Find 3 sources\n[TASK NEW] \n[TASK 1 DOING]\n[TO CHATGPT]');
  assert.strictEqual(r.text, "I'll take the outline.\n[TO CHATGPT]");
  assert.deepStrictEqual(r.ops, [{ op: 'new', owner: 'claude', text: 'Write the outline' }, { op: 'new', owner: 'openai', text: 'Find 3 sources' }, { op: 'status', n: 1, status: 'doing' }]);
  assert(r.opsText.split('\n').length === 4);
  const board = { items: [], next: {} };
  const done = applyTaskOps(board, 'c1', r.ops, 'claude');
  assert.deepStrictEqual(done.map(d => d.op + d.n), ['new1', 'new2', 'status1']);
  assert.strictEqual(board.items[0].status, 'doing');
  // the same task again isn't added twice; a number that doesn't exist does nothing; other chats count from 1
  assert.strictEqual(applyTaskOps(board, 'c1', [{ op: 'new', owner: 'anyone', text: 'write the OUTLINE' }, { op: 'status', n: 9, status: 'done' }], 'openai').length, 0);
  applyTaskOps(board, 'c2', [{ op: 'new', owner: 'user', text: 'Pick a date' }], 'claude');
  assert.strictEqual(board.items.find(t => t.chat === 'c2').n, 1);
  assert.deepStrictEqual(applyTaskOps(board, 'c1', parseTaskOps('[TASK 2 @claude DONE]').ops, 'openai').map(d => d.op), ['owner', 'status']);
  assert.strictEqual(boardNote(board.items.filter(t => t.chat === 'c1')), '[App] Task board for this chat:\n#1 [doing] @claude Write the outline\n#2 [done] @claude Find 3 sources');
  assert.strictEqual(boardNote([]), '[App] Task board for this chat: empty.');
  assert.strictEqual(streamView('Sure.\n[TASK NEW @claude] Wri'), 'Sure.');
  assert.strictEqual(streamView('Sure.\n[TA'), 'Sure.');
  assert.strictEqual(parseTaskOps('No tasks [1] here').text, 'No tasks [1] here');
});
test('ChatGPT call: failures', async () => {
  global.fetch = makeFetch(() => ({ chunks: sse([[null, { type: 'response.output_text.delta', delta: 'a' }], [null, { type: 'response.failed', response: { error: { code: 'server_error', message: 'The model failed to generate a response.' } } }]]) }));
  await assert.rejects(duo.callOpenAI({ key: 'k', model: 'm', messages: [], onText: () => {} }), e => e.info.title === 'ChatGPT is busy right now');
  global.fetch = makeFetch(() => ({ chunks: sse([['error', { type: 'error', code: 'insufficient_quota', message: 'You exceeded your current quota.' }]]) }));
  await assert.rejects(duo.callOpenAI({ key: 'k', model: 'm', messages: [], onText: () => {} }), e => e.info.title === 'Your OpenAI account is out of credit');
  global.fetch = makeFetch(() => ({ status: 401, json: { error: { message: 'Incorrect API key provided', type: 'invalid_request_error', code: 'invalid_api_key' } } }));
  await assert.rejects(duo.callOpenAI({ key: 'k', model: 'm', messages: [], onText: () => {} }), e => e.info.title === "Your ChatGPT API key didn't work" && e.info.detail === 'Incorrect API key provided');
  global.fetch = makeFetch(() => ({ chunks: sse([[null, { type: 'response.output_text.delta', delta: 'a' }], [null, { type: 'response.incomplete', response: { incomplete_details: { reason: 'max_output_tokens' } } }]]) }));
  const r = await duo.callOpenAI({ key: 'k', model: 'm', messages: [], onText: () => {} });
  assert(/length limit/.test(r.note));
});
test('model lists', async () => {
  global.fetch = makeFetch(() => ({ json: { data: [{ id: 'gpt-6.2-sol' }, { id: 'text-embedding-3-large' }, { id: 'gpt-6-audio' }, { id: 'o9' }, { id: 'dall-e-3' }] } }));
  assert.deepStrictEqual(await duo.listModels('openai', 'k'), ['o9', 'gpt-6.2-sol']);
  global.fetch = makeFetch(() => ({ json: { data: [{ id: 'claude-opus-5-5' }, { id: 'claude-haiku-5-5' }] } }));
  assert.deepStrictEqual(await duo.listModels('claude', 'k'), ['claude-opus-5-5', 'claude-haiku-5-5']);
});

/* ---------- the whole app in a browser-like page ---------- */
function boot(fetchImpl, storage) {
  const html = fs.readFileSync(path.join(DIR, 'index.html'), 'utf8').replace('<script src="app.js"></script>', '');
  const dom = new JSDOM(html, { url: 'https://duo.test/', pretendToBeVisual: true, runScripts: 'outside-only' });
  const w = dom.window;
  w.matchMedia = () => ({ matches: true, addEventListener() {} });
  w.fetch = fetchImpl;
  if (process.env.NATIVE) {
    // Android app mode: requests must go through window.DuetNative, never fetch.
    const live = {};
    w.DuetNative = {
      start(id, url, method, headers, body) {
        const ac = new AbortController(); live[id] = ac;
        (async () => {
          try {
            const res = await fetchImpl(url, { method, headers: JSON.parse(headers), body: body || undefined, signal: ac.signal });
            if (ac.signal.aborted) return;
            const h = {}; res.headers.forEach((v, k) => { h[k] = v; });
            await sleep(1);
            w.__duetNet.head(id, res.status, JSON.stringify(h));
            const r = res.body.getReader(); const dec = new TextDecoder();
            for (;;) { const { done, value } = await r.read(); if (ac.signal.aborted) return; if (done) break; const t = dec.decode(value, { stream: true }); if (t) w.__duetNet.data(id, t); }
            w.__duetNet.end(id);
          } catch (e) { if (!ac.signal.aborted) w.__duetNet.fail(id, String((e && e.message) || e)); }
        })();
      },
      abort(id) { if (live[id]) live[id].abort(); },
      copy(t) { w.__copied = t; },
      bars(a, b) { w.__bars = [a, b]; w.__barsN = (w.__barsN || 0) + 1; }
    };
    w.fetch = () => { throw new Error('fetch used in Android mode'); };
  }
  w.TextDecoder = TextDecoder; w.TextEncoder = TextEncoder; w.ReadableStream = ReadableStream; w.Response = Response;
  w.navigator.clipboard = { writeText: async t => { w.__copied = t; } };
  if (storage) for (const [k, v] of Object.entries(storage)) w.localStorage.setItem(k, v);
  const errors = [];
  w.addEventListener('error', e => errors.push(e.error || e.message));
  w.eval(fs.readFileSync(path.join(DIR, 'app.js'), 'utf8'));
  return { w, d: w.document, errors, $: s => w.document.querySelector(s), dump: () => Object.fromEntries(Object.keys(w.localStorage).map(k => [k, w.localStorage.getItem(k)])) };
}
const type = (app, text) => { const i = app.$('#input'); i.value = text; i.dispatchEvent(new app.w.Event('input', { bubbles: true })); };
const submit = app => app.$('#composer').dispatchEvent(new app.w.Event('submit', { bubbles: true, cancelable: true }));
const click = (app, el) => el.dispatchEvent(new app.w.MouseEvent('click', { bubbles: true }));
async function waitFor(fn, ms = 3000) { const t = Date.now(); while (Date.now() - t < ms) { if (fn()) return; await sleep(10); } throw new Error('timed out waiting'); }

test('app: first open asks for a key, Settings saves it, chats stream and stay in their own tab', async () => {
  const f = makeFetch(url => url.includes('anthropic') ? { chunks: sse(claudeEvents('**Hi**, I am Claude.')) } : { chunks: sse(openaiEvents('Hey, ChatGPT here.')) });
  const app = boot(f);
  assert.strictEqual(app.d.body.dataset.tab, 'claude');
  assert(app.$('.empty').textContent.includes('Add your Anthropic API key'));
  // sending with no key opens Settings and sends nothing
  type(app, 'hello'); submit(app);
  assert.strictEqual(f.calls.length, 0);
  assert(!app.$('#settings').hidden);
  assert.strictEqual(app.$('#input').value, 'hello', 'typed text is kept');
  // enter keys
  for (const [p, k] of [['claude', 'sk-ant-test'], ['openai', 'sk-test']]) {
    const el = app.$('#key-' + p); el.value = k; el.dispatchEvent(new app.w.Event('input', { bubbles: true }));
  }
  click(app, app.$('#settings [data-close]'));
  assert(app.$('#settings').hidden && app.$('#scrim').hidden);
  // Claude
  submit(app);
  assert.strictEqual(f.calls.length, 1);
  assert(f.calls[0].url.includes('api.anthropic.com'));
  assert(app.$('#send').classList.contains('stop'), 'send turns into stop while replying');
  await waitFor(() => !app.$('#send').classList.contains('stop'));
  const bot = app.$('.msg.bot .bubble');
  assert.strictEqual(bot.innerHTML, '<p><strong>Hi</strong>, I am Claude.</p>');
  assert.strictEqual(app.$('.msg.user .bubble').textContent, 'hello');
  // ChatGPT tab is empty and separate
  click(app, app.$('#tab-openai'));
  assert.strictEqual(app.d.body.dataset.tab, 'openai');
  assert.strictEqual(app.$('#who-name').textContent, 'ChatGPT');
  assert.strictEqual(app.$('#input').placeholder, 'Message ChatGPT');
  assert(app.$('.empty') && !app.$('.msg'));
  type(app, 'second'); submit(app);
  assert(f.calls[1].url.includes('api.openai.com'));
  assert.deepStrictEqual(f.calls[1].body.input, [{ role: 'user', content: 'second' }], 'Claude chat never leaks into ChatGPT');
  await waitFor(() => !app.$('#send').classList.contains('stop'));
  assert(app.$('.msg.bot .bubble').textContent.includes('ChatGPT here'));
  // back to Claude: its chat is still there, follow-up carries Claude history only
  click(app, app.$('#tab-claude'));
  assert(app.$('.msg.bot .bubble').textContent.includes('I am Claude'));
  type(app, 'more'); submit(app);
  await waitFor(() => !app.$('#send').classList.contains('stop'));
  assert.deepStrictEqual(f.calls[2].body.messages.map(m => m.content), ['hello', '**Hi**, I am Claude.', 'more']);
  // storage is per tab
  const s = app.dump();
  const cc = JSON.parse(s['duo.v1.chats.claude']), oc = JSON.parse(s['duo.v1.chats.openai']);
  assert.strictEqual(cc.chats.length, 1); assert.strictEqual(cc.chats[0].messages.length, 4);
  assert.strictEqual(oc.chats.length, 1); assert.strictEqual(oc.chats[0].messages.length, 2);
  assert(!JSON.stringify(oc).includes('Claude.'));
  // reload: everything comes back, on the tab you left
  const again = boot(makeFetch(() => ({ chunks: [] })), s);
  assert.strictEqual(again.d.body.dataset.tab, 'claude');
  assert.strictEqual(again.d.querySelectorAll('.msg').length, 4);
  assert.deepStrictEqual(app.errors, []);
});

test('app: replies in both tabs at once, stop button, errors with Try again, new chat, history drawer, delete', async () => {
  let mode = 'slow';
  const f = makeFetch((url, o, n) => {
    if (mode === 'slow') return { chunks: sse(url.includes('anthropic') ? claudeEvents('C'.repeat(200)) : openaiEvents('O'.repeat(200)), { split: 'event' }), delay: 8 };
    if (mode === '401') return { status: 401, json: { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } } };
    if (mode === 'net') return { networkError: true };
    return { chunks: sse(claudeEvents('Recovered.')) };
  });
  const storage = { 'duo.v1.settings': JSON.stringify({ tab: 'claude', claude: { key: 'a', model: 'claude-opus-5-5' }, openai: { key: 'b', model: 'gpt-6.2-sol' } }) };
  const app = boot(f, storage);
  type(app, 'long one'); submit(app);
  click(app, app.$('#tab-openai'));
  type(app, 'long two'); submit(app);
  assert.strictEqual(f.calls.length, 2);
  await sleep(40);
  assert(!app.$('#tab-claude .dot').hidden, 'busy dot shows on the other tab');
  // stop ChatGPT
  submit(app);
  await waitFor(() => !app.$('#send').classList.contains('stop'));
  assert(app.$('.note').textContent.includes('You stopped this reply'));
  await waitFor(() => app.$('#tab-claude .dot').hidden, 4000);
  click(app, app.$('#tab-claude'));
  { const t = app.$('.msg.bot .bubble').textContent; assert.strictEqual(t, 'C'.repeat(200), 'len ' + t.length + ' html ' + app.$('.msg.bot .bubble').innerHTML.slice(0,80)); }
  // a bad key
  mode = '401';
  type(app, 'x'); submit(app);
  await waitFor(() => app.$('.err'));
  assert(app.$('.err').textContent.includes("Your Claude API key didn't work"));
  assert(app.$('.err [data-act=settings]'));
  // network failure
  mode = 'net';
  click(app, app.$('.err [data-act=retry]'));
  await waitFor(() => app.$('.err') && app.$('.err').textContent.includes("Couldn't reach Anthropic"));
  // fixed
  mode = 'ok';
  click(app, app.$('.err [data-act=retry]'));
  await waitFor(() => !app.$('.err') && app.$$ !== null && [...app.d.querySelectorAll('.msg.bot .bubble')].pop().textContent === 'Recovered.');
  assert.deepStrictEqual(f.calls[f.calls.length - 1].body.messages.map(m => m.content), ['long one', 'C'.repeat(200), 'x']);
  // copy
  await waitFor(() => !app.$('#send').classList.contains('stop')); click(app, [...app.d.querySelectorAll('.msg.bot [data-act=copy]')].pop());
  await sleep(5);
  assert.strictEqual(app.w.__copied, 'Recovered.');
  // new chat, then the drawer lists both and switches
  click(app, app.$('#btn-new'));
  assert(app.$('.empty'));
  type(app, 'fresh'); submit(app);
  await waitFor(() => !app.$('#send').classList.contains('stop'));
  click(app, app.$('#btn-chats'));
  const items = app.d.querySelectorAll('#chat-list li[data-id]');
  assert.strictEqual(items.length, 2);
  assert.strictEqual(items[0].querySelector('.t').textContent, 'fresh');
  assert.strictEqual(app.$('#drawer-title').textContent, 'Claude chats');
  click(app, items[1].querySelector('.open'));
  assert(app.$('#drawer').hidden);
  assert.strictEqual(app.$('.msg.user .bubble').textContent, 'long one');
  // delete with confirm
  click(app, app.$('#btn-chats'));
  click(app, app.d.querySelector('#chat-list li[data-id] .del'));
  assert(!app.$('#confirm').hidden);
  click(app, app.$('#confirm-yes'));
  await sleep(5);
  assert.strictEqual(app.d.querySelectorAll('#chat-list li[data-id]').length, 1);
  assert.strictEqual(JSON.parse(app.dump()['duo.v1.chats.claude']).chats.length, 1);
  // ChatGPT history untouched
  assert.strictEqual(JSON.parse(app.dump()['duo.v1.chats.openai']).chats.length, 1);
  assert.deepStrictEqual(app.errors, []);
});

test('app: model picker, check key, drafts per tab, closed mid-reply', async () => {
  const f = makeFetch(url => url.endsWith('/v1/models') || url.includes('/v1/models?') ? { json: { data: [{ id: 'gpt-6.3-astra' }, { id: 'gpt-7-preview' }] } } : { chunks: sse(openaiEvents('fine')) });
  const storage = {
    'duo.v1.settings': JSON.stringify({ tab: 'openai', claude: { key: 'a' }, openai: { key: 'b' } }),
    'duo.v1.chats.openai': JSON.stringify({ current: 'c1', chats: [{ id: 'c1', title: 't', updated: 1, messages: [{ role: 'user', content: 'q' }, { role: 'assistant', content: 'half', pending: true }] }] })
  };
  const app = boot(f, storage);
  assert(app.$('.note').textContent.includes('interrupted'));
  assert.strictEqual(app.$('#who-model').textContent, 'gpt-6.2-sol');
  click(app, app.$('#btn-settings'));
  click(app, app.$('.group[data-p=openai] [data-act=check]'));
  await waitFor(() => app.$('#status-openai').textContent.includes('Key works'));
  const sel = app.$('#model-openai');
  assert([...sel.options].some(o => o.value === 'gpt-7-preview'));
  sel.value = 'gpt-7-preview'; sel.dispatchEvent(new app.w.Event('change', { bubbles: true }));
  assert.strictEqual(app.$('#who-model').textContent, 'gpt-7-preview');
  sel.value = '__other'; sel.dispatchEvent(new app.w.Event('change', { bubbles: true }));
  const other = app.$('#other-openai');
  assert(!other.hidden);
  other.value = 'my-custom-model'; other.dispatchEvent(new app.w.Event('input', { bubbles: true }));
  assert.strictEqual(app.$('#who-model').textContent, 'my-custom-model');
  click(app, app.$('#settings [data-close]'));
  type(app, 'ask'); submit(app);
  await waitFor(() => !app.$('#send').classList.contains('stop'));
  assert.strictEqual(f.calls[f.calls.length - 1].body.model, 'my-custom-model');
  // drafts stay with their tab
  type(app, 'draft for chatgpt');
  click(app, app.$('#tab-claude'));
  assert.strictEqual(app.$('#input').value, '');
  type(app, 'draft for claude');
  click(app, app.$('#tab-openai'));
  assert.strictEqual(app.$('#input').value, 'draft for chatgpt');
  click(app, app.$('#tab-claude'));
  assert.strictEqual(app.$('#input').value, 'draft for claude');
  // send button is off when the box is empty
  type(app, '   ');
  assert(app.$('#send').disabled);
  assert.deepStrictEqual(app.errors, []);
});

if (process.env.NATIVE) test('android: back button closes sheets, bars follow the tab, self-check logs both', async () => {
  const f = makeFetch(url => url.includes('anthropic') ? { status: 401, json: { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } } } : { status: 401, json: { error: { code: 'invalid_api_key', message: 'Incorrect API key provided' } } });
  const app = boot(f);
  assert.strictEqual(app.w.__duetBack(), false, 'nothing open: back leaves the app');
  click(app, app.$('#btn-settings'));
  assert(!app.$('#settings').hidden);
  assert.strictEqual(app.w.__duetBack(), true); assert(app.$('#settings').hidden);
  assert(app.w.__bars && app.w.__bars.length === 2);
  const n = app.w.__barsN;
  click(app, app.$('#tab-openai')); await sleep(20);
  assert(app.w.__barsN > n, 'bars repainted when the tab changes');
  const logs = []; app.w.console.log = m => logs.push(m);
  await app.w.__duetSelfTest();
  assert(logs.some(l => /SELFTEST claude result=Your Claude API key didn't work/.test(l)), logs.join('\n'));
  assert(logs.some(l => /SELFTEST openai result=Your ChatGPT API key didn't work/.test(l)), logs.join('\n'));
  assert(!Object.keys(app.dump()).some(k => /key/.test(app.dump()[k] || '')) || !JSON.stringify(app.dump()).includes('selftest'), 'self-check saves nothing');
});

test('both: tags are read and hidden, history is labelled, the right one goes first', () => {
  const { parseTag, hideTag, duetHistory, pickLead, duetSystem } = duo;
  assert.deepStrictEqual(parseTag('Here you go.\n[DONE]', 'claude'), { text: 'Here you go.', tag: 'done' });
  assert.deepStrictEqual(parseTag('Which city?\n[ASK USER]', 'openai'), { text: 'Which city?', tag: 'ask' });
  assert.deepStrictEqual(parseTag('Can you check this?\n[TO CHATGPT]', 'claude'), { text: 'Can you check this?', tag: 'openai' });
  assert.deepStrictEqual(parseTag('[PASS]', 'openai'), { text: '', tag: 'pass' });
  assert.deepStrictEqual(parseTag('  ', 'openai'), { text: '', tag: 'pass' });
  assert.deepStrictEqual(parseTag('[Claude]: Hi there', 'claude'), { text: 'Hi there', tag: 'done' }, 'no tag means done, label removed');
  assert.deepStrictEqual(parseTag('Me again [TO CLAUDE]', 'claude'), { text: 'Me again', tag: 'done' }, "can't hand a turn to itself");
  assert.strictEqual(parseTag('See [1] and [2]', 'claude').text, 'See [1] and [2]');
  assert.strictEqual(hideTag('All set.\n[DO'), 'All set.');
  assert.strictEqual(hideTag('All set.\n[TO CHAT'), 'All set.');
  assert.strictEqual(hideTag('Look at [1]'), 'Look at [1]');
  assert.strictEqual(hideTag('Look at [note'), 'Look at [note');
  const msgs = [
    { role: 'user', content: 'Plan a trip' },
    { role: 'assistant', who: 'claude', content: 'Day 1: museum.', tag: 'openai' },
    { role: 'assistant', who: 'openai', content: 'Day 2: beach.', tag: 'done' },
    { role: 'assistant', who: 'claude', content: '', pass: true, tag: 'done' },
    { role: 'assistant', who: 'openai', content: 'x', error: { title: 'e' } }
  ];
  const h = duetHistory(msgs, 'claude', 'answer', '[App] Task board for this chat: empty.');
  assert.deepStrictEqual(h, [
    { role: 'user', blocks: [{ text: '[User] Plan a trip' }] },
    { role: 'assistant', blocks: [{ text: 'Day 1: museum.\n[TO CHATGPT]' }] },
    { role: 'user', blocks: [{ text: '[ChatGPT] Day 2: beach.\n[DONE]' }, { text: '[App] Task board for this chat: empty.', app: true }] }
  ]);
  // Claude: the cache mark sits on the last real turn, not on the note that changes every time
  const cm = duo.toClaudeMessages(h);
  assert.deepStrictEqual(cm[2].content, [{ type: 'text', text: '[ChatGPT] Day 2: beach.\n[DONE]', cache_control: { type: 'ephemeral' } }, { type: 'text', text: '[App] Task board for this chat: empty.' }]);
  assert(!cm[0].content[0].cache_control && !cm[1].content[0].cache_control);
  assert.deepStrictEqual(duo.toOpenAIInput(h).map(x => x.role), ['user', 'assistant', 'user', 'user']);
  const g = duetHistory(msgs.slice(0, 2), 'openai', 'reply');
  assert.strictEqual(g.length, 1);
  assert.deepStrictEqual(g[0].blocks.map(b => b.text.slice(0, 20)), ['[User] Plan a trip', '[Claude] Day 1: muse', '[App] Claude handed ']);
  assert(duetHistory(msgs.slice(0, 1), 'openai', 'answer').length === 1);
  const chk = duetHistory(msgs.slice(0, 2), 'openai', 'check');
  const lastB = chk[chk.length - 1].blocks;
  assert(/\[App\] Claude answered above.*\[PASS\]/.test(lastB[lastB.length - 1].text));
  // a reply's task lines go back to the AIs with it
  assert(duetHistory([msgs[0], { role: 'assistant', who: 'openai', content: 'On it.', opsText: '[TASK NEW @chatgpt] Book hotel', tag: 'done' }], 'claude', 'answer')[0].blocks[1].text === '[ChatGPT] On it.\n[TASK NEW @chatgpt] Book hotel\n[DONE]');
  assert.strictEqual(pickLead('ask chatgpt about it', 'openai'), 'openai');
  assert.strictEqual(pickLead('Claude, what do you think?', 'claude'), 'claude');
  assert.strictEqual(pickLead('what do you both think', 'claude'), 'openai', 'otherwise they take turns');
  assert.strictEqual(pickLead('hello', undefined), 'claude');
  assert(duetSystem('claude').includes('[TO CHATGPT]') && duetSystem('openai').includes('[TO CLAUDE]'));
  assert(duetSystem('openai').includes('Never repeat'));
  assert(duetSystem('claude').includes('[TASK NEW @claude]') && duetSystem('claude').includes('[TASK 3 @chatgpt]'));
});

test('both: one answers and hands off, the other replies, checks pass quietly, stop when they need you', async () => {
  const replies = { claude: [], openai: [] };
  const f = makeFetch(url => {
    const who = url.includes('anthropic') ? 'claude' : 'openai';
    const text = replies[who].shift() || '[PASS]';
    return { chunks: sse(who === 'claude' ? claudeEvents(text) : openaiEvents(text)) };
  });
  const app = boot(f, { 'duo.v1.settings': JSON.stringify({ claude: { key: 'sk-ant-a' }, openai: { key: 'sk-b' } }) });
  click(app, app.$('#tab-duet'));
  assert.strictEqual(app.d.body.dataset.tab, 'duet');
  assert.strictEqual(app.$('#who-name').textContent, 'Claude + ChatGPT');
  assert.strictEqual(app.$('#input').placeholder, 'Message both');
  assert(app.$('.empty').textContent.includes('Both answer here'));
  // 1: Claude answers and hands a part to ChatGPT, ChatGPT does it and is done. No third turn.
  replies.claude.push('I will do the outline.\n[TO CHATGPT]');
  replies.openai.push('Here is the intro you asked for.\n[DONE]');
  type(app, 'Write a short essay plan'); submit(app);
  await waitFor(() => !app.$('#send').classList.contains('stop'));
  assert.strictEqual(f.calls.length, 2);
  assert(f.calls[0].url.includes('anthropic') && f.calls[1].url.includes('openai'));
  assert(f.calls[0].body.system.includes('group chat'), 'shared-chat instructions are sent');
  assert(f.calls[1].body.instructions.includes('group chat'));
  assert.deepStrictEqual(f.calls[0].body.messages, [{ role: 'user', content: [{ type: 'text', text: '[User] Write a short essay plan', cache_control: { type: 'ephemeral' } }, { type: 'text', text: '[App] Task board for this chat: empty.' }] }]);
  assert(!('cache_control' in f.calls[0].body));
  assert(f.calls[1].body.input.some(x => x.content === '[Claude] I will do the outline.\n[TO CHATGPT]'));
  assert(/^ccduet-.+-openai$/.test(f.calls[1].body.prompt_cache_key));
  let bots = [...app.d.querySelectorAll('.msg.bot')];
  assert.deepStrictEqual(bots.map(b => b.dataset.who), ['claude', 'openai']);
  assert.strictEqual(bots[0].querySelector('.bubble').textContent, 'I will do the outline.', 'tag is not shown');
  assert.strictEqual(bots[0].querySelector('.tag').textContent, 'Asked ChatGPT');
  assert(!app.d.body.textContent.includes('[DONE]'));
  // 2: ChatGPT goes first this time (they take turns); Claude checks and has nothing to add.
  replies.openai.push('Sure, here are 3 ideas.\n[DONE]');
  replies.claude.push('[PASS]');
  type(app, 'Any title ideas?'); submit(app);
  await waitFor(() => !app.$('#send').classList.contains('stop'));
  assert.strictEqual(f.calls.length, 4);
  assert(f.calls[2].url.includes('openai') && f.calls[3].url.includes('anthropic'));
  const lastMsg = f.calls[3].body.messages[f.calls[3].body.messages.length - 1];
  assert(lastMsg.content.some(b => /\[App\] ChatGPT answered above/.test(b.text)));
  assert.strictEqual(f.calls[3].body.messages[f.calls[3].body.messages.length - 1].role, 'user', 'Claude is never sent a prefilled last turn');
  bots = [...app.d.querySelectorAll('.msg.bot')];
  assert(bots[3].classList.contains('pass') && bots[3].textContent.includes('Claude had nothing to add'));
  // 3: asked by name, Claude goes first and needs the user: nobody else speaks.
  replies.claude.push('Do you want it formal or casual?\n[ASK USER]');
  type(app, 'Claude, write the first line'); submit(app);
  await waitFor(() => !app.$('#send').classList.contains('stop'));
  assert.strictEqual(f.calls.length, 5);
  bots = [...app.d.querySelectorAll('.msg.bot')];
  assert.strictEqual(bots[bots.length - 1].querySelector('.tag.ask').textContent, 'Waiting for you');
  // 4: they keep handing off: it stops after 6 turns with a note.
  for (let i = 0; i < 4; i++) { replies.claude.push('Over to you.\n[TO CHATGPT]'); replies.openai.push('Back to you.\n[TO CLAUDE]'); }
  type(app, 'casual'); submit(app);
  await waitFor(() => !app.$('#send').classList.contains('stop'));
  assert.strictEqual(f.calls.length, 11);
  const notes = [...app.d.querySelectorAll('.note')].map(n => n.textContent);
  assert(notes.some(t => t.includes("They paused here")));
  // other tabs stay empty and the shared chat is saved on its own
  const s = app.dump();
  assert.strictEqual(JSON.parse(s['duo.v1.chats.duet']).chats[0].messages.filter(m => m.role === 'user').length, 4);
  assert(!s['duo.v1.chats.claude'] || JSON.parse(s['duo.v1.chats.claude']).chats.length === 0);
  // reload keeps it
  const again = boot(makeFetch(() => ({ chunks: [] })), s);
  assert.strictEqual(again.d.body.dataset.tab, 'duet');
  assert(again.d.querySelectorAll('.msg.bot').length >= 10);
  assert.deepStrictEqual(app.errors, []);
});

test('both: reply to one message, and only the AI who wrote it answers', async () => {
  const replies = { claude: [], openai: [] };
  const f = makeFetch(url => {
    const who = url.includes('anthropic') ? 'claude' : 'openai';
    const text = replies[who].shift() || '[PASS]';
    return { chunks: sse(who === 'claude' ? claudeEvents(text) : openaiEvents(text)) };
  });
  const app = boot(f, { 'duo.v1.settings': JSON.stringify({ tab: 'duet', claude: { key: 'sk-ant-a' }, openai: { key: 'sk-b' } }) });
  assert(app.$('.empty').textContent.includes('press and hold their message and tap Reply'));
  replies.claude.push('Plan A: **short** intro.\n[TO CHATGPT]');
  replies.openai.push('Plan B: a list.\n[DONE]');
  type(app, 'Two plans please'); submit(app);
  await waitFor(() => !app.$('#send').classList.contains('stop'));
  assert.strictEqual(f.calls.length, 2);
  assert(app.$('#replybar').hidden && app.$('#msgmenu').hidden);
  // press and hold Claude's message: Reply and Copy
  let bots = [...app.d.querySelectorAll('.msg.bot')];
  const down = (el, x) => el.dispatchEvent(new app.w.MouseEvent('pointerdown', { bubbles: true, clientX: x, clientY: 10, button: 0 }));
  down(bots[0].querySelector('.bubble'), 10); await sleep(200);
  bots[0].querySelector('.bubble').dispatchEvent(new app.w.MouseEvent('pointerup', { bubbles: true }));
  await sleep(400); assert(app.$('#msgmenu').hidden, 'a tap is not a hold');
  down(bots[0].querySelector('.bubble'), 10);
  bots[0].querySelector('.bubble').dispatchEvent(new app.w.MouseEvent('pointermove', { bubbles: true, clientX: 60, clientY: 10 }));
  await sleep(550); assert(app.$('#msgmenu').hidden, 'scrolling is not a hold');
  down(bots[0].querySelector('.bubble'), 10); await sleep(550);
  assert(!app.$('#msgmenu').hidden, 'holding opens the menu');
  click(app, app.$('#msgmenu [data-mact=copy]'));
  assert(app.$('#msgmenu').hidden);
  assert.strictEqual(app.w.__copied, 'Plan A: **short** intro.');
  bots[0].querySelector('.bubble').dispatchEvent(new app.w.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
  assert(!app.$('#msgmenu').hidden, 'menu opens');
  assert(bots[0].classList.contains('held'));
  click(app, app.$('#msgmenu [data-mact=reply]'));
  assert(app.$('#msgmenu').hidden);
  assert(!app.$('#replybar').hidden);
  assert.strictEqual(app.$('#reply-who').textContent, 'Replying to Claude');
  assert.strictEqual(app.$('#reply-text').textContent, 'Plan A: short intro.');
  assert.strictEqual(app.$('#reply-only').textContent, 'Only Claude will answer.');
  assert.strictEqual(app.$('#input').placeholder, 'Reply to Claude');
  // Claude tries to hand off anyway: ChatGPT stays quiet
  replies.claude.push('Longer A, with an example.\n[TO CHATGPT]');
  type(app, 'more on that'); submit(app);
  await waitFor(() => !app.$('#send').classList.contains('stop'));
  assert.strictEqual(f.calls.length, 3, 'only Claude answered');
  assert(f.calls[2].url.includes('anthropic'));
  const cm = f.calls[2].body.messages, lastC = cm[cm.length - 1].content;
  assert(lastC.some(b => b.text === '[User] (Replying to your message: "Plan A: short intro.")\nmore on that'), JSON.stringify(lastC));
  assert(lastC.some(b => /\[App\] The user replied to your message, so only you answer/.test(b.text)));
  assert(app.$('#replybar').hidden, 'reply bar clears after sending');
  assert.strictEqual(app.$('#input').placeholder, 'Message both');
  let users = [...app.d.querySelectorAll('.msg.user')];
  const q = users[1].querySelector('.quote');
  assert(q && q.classList.contains('q-claude') && q.textContent === 'ClaudePlan A: short intro.', q && q.textContent);
  assert.strictEqual(users[1].querySelector('.bubble').textContent, 'ClaudePlan A: short intro.more on that');
  bots = [...app.d.querySelectorAll('.msg.bot')];
  const lastBot = bots[bots.length - 1];
  assert(!lastBot.querySelector('.tag'), 'no "Asked ChatGPT"');
  assert(lastBot.querySelector('.note').textContent.includes("ChatGPT didn't answer, because you replied to Claude only"));
  // reply to ChatGPT with the Reply button; ChatGPT sees which message, and Claude's message is labelled for it
  click(app, bots[1].querySelector('[data-act=reply]'));
  assert.strictEqual(app.$('#reply-who').textContent, 'Replying to ChatGPT');
  replies.openai.push('Plan B, with 5 items.\n[DONE]');
  type(app, 'expand'); submit(app);
  await waitFor(() => !app.$('#send').classList.contains('stop'));
  assert.strictEqual(f.calls.length, 4);
  assert(f.calls[3].url.includes('openai'));
  const inp = f.calls[3].body.input;
  assert(inp.some(x => x.content === '[User] (Replying to your message: "Plan B: a list.")\nexpand'));
  assert(inp.some(x => x.content === '[User] (Replying to Claude\'s message: "Plan A: short intro.")\nmore on that'));
  // Try again still goes to ChatGPT alone
  replies.openai.push('Plan B, take two.\n[DONE]');
  bots = [...app.d.querySelectorAll('.msg.bot')];
  click(app, bots[bots.length - 1].querySelector('[data-act=redo]'));
  await waitFor(() => !app.$('#send').classList.contains('stop'));
  assert.strictEqual(f.calls.length, 5);
  assert(f.calls[4].url.includes('openai'));
  // reply to your own message: both answer as usual
  users = [...app.d.querySelectorAll('.msg.user')];
  click(app, users[0].querySelector('[data-act=reply]'));
  assert.strictEqual(app.$('#reply-who').textContent, 'Replying to yourself');
  assert.strictEqual(app.$('#reply-only').textContent, 'Both will answer.');
  assert.strictEqual(app.$('#input').placeholder, 'Message both');
  replies.claude.push('Both plans, merged.\n[DONE]');
  replies.openai.push('Both plans, merged.\n[DONE]');
  type(app, 'merge them'); submit(app);
  await waitFor(() => !app.$('#send').classList.contains('stop'));
  assert.strictEqual(f.calls.length, 7, 'one answers, the other checks');
  const own = f.calls[5].url.includes('anthropic') ? f.calls[5].body.messages.flatMap(m => m.content.map(b => b.text)) : f.calls[5].body.input.map(x => x.content);
  assert(own.includes('[User] (Replying to their own earlier message: "Two plans please")\nmerge them'), JSON.stringify(own));
  // cancel a reply; Back and Escape close the menu first
  bots = [...app.d.querySelectorAll('.msg.bot')];
  click(app, bots[0].querySelector('[data-act=reply]'));
  click(app, app.$('#reply-x'));
  assert(app.$('#replybar').hidden);
  bots[0].querySelector('.bubble').dispatchEvent(new app.w.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
  app.d.dispatchEvent(new app.w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert(app.$('#msgmenu').hidden && !app.d.querySelector('.held'));
  const firstBot = () => app.d.querySelector('.msg.bot');
  click(app, firstBot().querySelector('[data-act=reply]'));
  assert(!app.$('#replybar').hidden);
  click(app, app.$('#tab-tasks'));
  assert(app.$('#replybar').hidden, 'no reply bar on Tasks');
  click(app, app.$('#tab-duet'));
  assert(!app.$('#replybar').hidden, 'the reply waits in Both');
  click(app, app.$('#reply-x'));
  // a reply waits for its own chat: a new chat doesn't carry it
  click(app, firstBot().querySelector('[data-act=reply]'));
  assert(!app.$('#replybar').hidden);
  click(app, app.$('#btn-new'));
  assert(app.$('#replybar').hidden);
  // the one-on-one tabs have no Reply and no menu
  click(app, app.$('#tab-claude'));
  assert(!app.d.querySelector('[data-act=reply]'));
  // reload keeps the quotes
  const again = boot(makeFetch(() => ({ chunks: [] })), Object.assign(app.dump(), { 'duo.v1.settings': JSON.stringify(Object.assign(JSON.parse(app.dump()['duo.v1.settings']), { tab: 'duet' })) }));
  click(again, again.$('#btn-chats'));
  click(again, again.$('#chat-list li[data-id]'));
  assert.strictEqual(again.d.querySelectorAll('.msg.user .quote').length, 3);
  assert.deepStrictEqual(app.errors, []);
  assert.deepStrictEqual(again.errors, []);
});

test('both: needs both keys, stop ends the whole exchange, errors offer Try again, dark mode setting', async () => {
  let slow = true, fail = false;
  const f = makeFetch(url => {
    if (fail) return { status: 401, json: { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } } };
    return { chunks: sse(url.includes('anthropic') ? claudeEvents(slow ? 'C'.repeat(300) : 'Fine.\n[DONE]') : openaiEvents('[PASS]'), { split: 'event' }), delay: slow ? 8 : 1 };
  });
  const app = boot(f, { 'duo.v1.settings': JSON.stringify({ tab: 'duet', claude: { key: 'sk-ant-a' } }) });
  assert.strictEqual(app.d.documentElement.dataset.theme, 'dark', 'dark by default');
  assert(app.$('.empty').textContent.includes('Add your OpenAI key'));
  type(app, 'hi'); submit(app);
  assert.strictEqual(f.calls.length, 0);
  assert(!app.$('#settings').hidden);
  // theme buttons
  const light = app.$('#settings .seg [data-theme=light]');
  click(app, light);
  assert.strictEqual(app.d.documentElement.dataset.theme, 'light');
  assert.strictEqual(JSON.parse(app.dump()['duo.v1.settings']).theme, 'light');
  assert.strictEqual(light.getAttribute('aria-checked'), 'true');
  click(app, app.$('#settings .seg [data-theme=dark]'));
  const k = app.$('#key-openai'); k.value = 'sk-b'; k.dispatchEvent(new app.w.Event('input', { bubbles: true }));
  click(app, app.$('#settings [data-close]'));
  // stop mid-way: no second AI is called
  submit(app);
  await waitFor(() => f.calls.length === 1);
  await sleep(30);
  submit(app); // the send button is the stop button now
  await waitFor(() => !app.$('#send').classList.contains('stop'));
  await sleep(30);
  assert.strictEqual(f.calls.length, 1);
  assert(app.$('.note').textContent.includes('You stopped'));
  // an error stops the exchange and Try again reruns from the user's message
  fail = true;
  type(app, 'again'); submit(app);
  await waitFor(() => !app.$('#send').classList.contains('stop'));
  assert.strictEqual(f.calls.length, 2);
  assert(app.$('.err').textContent.includes('key'));
  fail = false; slow = false;
  click(app, app.$('.err [data-act=retry]'));
  await waitFor(() => !app.$('#send').classList.contains('stop'));
  await sleep(20);
  const bots = [...app.d.querySelectorAll('.msg.bot')];
  assert(!app.$('.err'), 'the failed reply is replaced');
  assert(bots.some(b => b.textContent.includes('Fine.')));
  // the drawer lists shared chats
  click(app, app.$('#btn-chats'));
  assert.strictEqual(app.$('#drawer-title').textContent, 'Chats with both');
  assert.deepStrictEqual(app.errors, []);
});

test('tasks tab: AIs fill the board, you change it, they see it; the usage screen is gone', async () => {
  const replies = { claude: [], openai: [] };
  const f = makeFetch(url => {
    const who = url.includes('anthropic') ? 'claude' : 'openai';
    const text = replies[who].shift() || '[PASS]';
    return who === 'claude'
      ? { chunks: sse(claudeEvents(text, { model: 'claude-opus-5-5', input: 100, cacheRead: 2000, cacheWrite: 50, output: 40 })), headers: { 'anthropic-ratelimit-requests-limit': '50', 'anthropic-ratelimit-requests-remaining': '49' } }
      : { chunks: sse(openaiEvents(text, { model: 'gpt-6.3-astra', input: 300, cached: 0, output: 20 })) };
  });
  const app = boot(f, { 'duo.v1.settings': JSON.stringify({ tab: 'duet', claude: { key: 'sk-ant-a' }, openai: { key: 'sk-b' } }), 'duo.v1.usage': '{"days":{}}', 'duo.v1.limits': '{}' });
  assert(!app.$('#btn-usage') && !app.$('#usage') && !app.d.body.textContent.includes('Usage'), 'no usage screen');
  assert(!('duo.v1.usage' in app.dump()) && !('duo.v1.limits' in app.dump()), 'old usage count cleared');
  assert.deepStrictEqual([...app.d.querySelectorAll('#tabs [role=tab]')].map(b => b.children[1].textContent), ['Claude', 'Both', 'ChatGPT', 'Tasks']);
  assert(app.$('#tab-tasks .count').hidden);
  replies.claude.push('Plan below.\n[TASK NEW @claude] Draft the schedule\n[TASK NEW @chatgpt] Make a thumbnail idea\n[TASK 1 DOING]\n[TO CHATGPT]');
  replies.openai.push('Thumbnail: bold title on a dark background.\n[TASK 2 DONE]\n[DONE]');
  type(app, 'Plan my stream'); submit(app);
  await waitFor(() => !app.$('#send').classList.contains('stop'));
  assert.strictEqual(f.calls.length, 2);
  const bots = [...app.d.querySelectorAll('.msg.bot')];
  assert.strictEqual(bots[0].querySelector('.bubble').textContent, 'Plan below.', 'task lines are hidden');
  assert.deepStrictEqual([...bots[0].querySelectorAll('.op')].map(o => o.textContent), ['+ Task 1: Draft the schedule · Claude', '+ Task 2: Make a thumbnail idea · ChatGPT', 'Task 1: working on it']);
  assert.deepStrictEqual([...bots[1].querySelectorAll('.op')].map(o => o.textContent), ['✓ Task 2 done']);
  const second = f.calls[1].body.input;
  assert(second[second.length - 1].content.includes('#1 [doing] @claude Draft the schedule'), 'ChatGPT sees the board');
  assert.strictEqual(app.$('#tab-tasks .count').textContent, '1');
  // open the Tasks tab from a note
  click(app, bots[0].querySelector('.op'));
  assert.strictEqual(app.d.body.dataset.tab, 'tasks');
  assert.strictEqual(app.$('#who-name').textContent, 'Tasks');
  assert(app.$('#btn-new').hidden && app.$('#btn-chats').hidden);
  assert.strictEqual(app.$('.tgroup .t').textContent, 'Plan my stream');
  let rows = [...app.d.querySelectorAll('.task')];
  assert.deepStrictEqual(rows.map(r => r.className), ['task s-doing', 'task s-done']);
  // you add one; it goes into that chat
  type(app, 'Test the mic'); submit(app);
  rows = [...app.d.querySelectorAll('.task')];
  assert.strictEqual(rows.length, 3);
  assert.strictEqual(app.$('#tab-tasks .count').textContent, '2');
  // tick task 1 done, hand task 3 to Claude
  click(app, rows[0].querySelector('[data-act=status]'));
  const t3 = [...app.d.querySelectorAll('.task')].find(r => r.textContent.includes('Test the mic'));
  click(app, t3.querySelector('[data-act=owner]'));
  const saved = JSON.parse(app.dump()['duo.v1.tasks']).items;
  assert.deepStrictEqual(saved.map(t => [t.n, t.status, t.owner, t.by]), [[1, 'done', 'claude', 'claude'], [2, 'done', 'openai', 'claude'], [3, 'todo', 'claude', 'user']]);
  // next time in the Both tab, Claude is sent the new board, after its cache mark
  click(app, app.$('[data-act=open-chat]'));
  assert.strictEqual(app.d.body.dataset.tab, 'duet');
  replies.claude.push('Mic test: done.\n[TASK 3 DONE]\n[DONE]');
  type(app, 'Claude, anything left?'); submit(app);
  await waitFor(() => !app.$('#send').classList.contains('stop'));
  const cm = f.calls[2].body.messages, last = cm[cm.length - 1].content;
  assert(last[last.length - 1].text.includes('#3 [todo] @claude Test the mic'));
  assert(!last[last.length - 1].cache_control && last[last.length - 2].cache_control);
  assert.strictEqual(app.$('#tab-tasks .count').hidden, true, 'nothing open');
  // deleting the chat removes its tasks
  click(app, app.$('#btn-chats'));
  click(app, app.$('#chat-list .del')); click(app, app.$('#confirm-yes')); await sleep(5);
  assert.strictEqual(JSON.parse(app.dump()['duo.v1.tasks']).items.length, 0);
  click(app, app.$('#tab-tasks'));
  assert(app.$('.empty').textContent.includes('When Claude and ChatGPT split up work'));
  assert.deepStrictEqual(app.errors, []);
});

test('app: delete everything clears keys and chats', async () => {
  const app = boot(makeFetch(() => ({ chunks: sse(claudeEvents('x')) })), { 'duo.v1.settings': JSON.stringify({ claude: { key: 'a' }, openai: { key: 'b' } }) });
  type(app, 'hi'); submit(app);
  await waitFor(() => !app.$('#send').classList.contains('stop'));
  click(app, app.$('#btn-settings'));
  click(app, app.$('#reset-all'));
  click(app, app.$('#confirm-yes'));
  await sleep(5);
  const s = app.dump();
  assert.strictEqual(JSON.parse(s['duo.v1.settings']).claude.key, '');
  assert.strictEqual(JSON.parse(s['duo.v1.settings']).openai.key, '');
  assert.strictEqual(JSON.parse(s['duo.v1.chats.claude']).chats.length, 0);
  assert(app.$('.empty').textContent.includes('Add your Anthropic API key'));
});

(async () => {
  for (const [name, fn] of tests) {
    try { await fn(); passed++; console.log('ok  -', name); }
    catch (e) { console.log('FAIL-', name, '\n   ', e && e.stack ? e.stack.split("\n").filter(l => l.includes("test.js") || l.length < 300).slice(0, 12).join("\n    ") : e); }
  }
  console.log(`\n${passed}/${tests.length} passed`);
  process.exit(passed === tests.length ? 0 : 1);
})();
