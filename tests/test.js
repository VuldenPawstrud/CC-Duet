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
      return new Response(JSON.stringify(out.json), { status: out.status || 200, headers: { 'content-type': 'application/json' } });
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
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  f.calls = calls;
  return f;
}
const claudeEvents = text => [
  ['message_start', { type: 'message_start', message: { id: 'm', content: [] } }],
  ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }],
  ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '' } }],
  ['content_block_stop', { type: 'content_block_stop', index: 0 }],
  ['ping', { type: 'ping' }],
  ...text.match(/.{1,5}/gs).map(t => ['content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: t } }]),
  ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' } }],
  ['message_stop', { type: 'message_stop' }]
];
const openaiEvents = text => [
  [null, { type: 'response.created', response: { id: 'r' } }],
  [null, { type: 'response.reasoning_summary_text.delta', delta: 'hmm' }],
  ...text.match(/.{1,4}/gs).map(t => [null, { type: 'response.output_text.delta', delta: t }]),
  [null, { type: 'response.completed', response: { status: 'completed' } }]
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
  assert.deepStrictEqual(duetHistory(msgs, 'claude', 'answer'), [
    { role: 'user', content: '[User] Plan a trip' },
    { role: 'assistant', content: 'Day 1: museum.\n[TO CHATGPT]' },
    { role: 'user', content: '[ChatGPT] Day 2: beach.\n[DONE]' }
  ]);
  const g = duetHistory(msgs.slice(0, 2), 'openai', 'reply');
  assert.strictEqual(g.length, 1);
  assert(g[0].content.startsWith('[User] Plan a trip\n\n[Claude] Day 1: museum.\n[TO CHATGPT]\n\n[App] Claude handed this to you'));
  assert(duetHistory(msgs.slice(0, 1), 'openai', 'answer').length === 1);
  const chk = duetHistory(msgs.slice(0, 2), 'openai', 'check');
  assert(/\[App\] Claude answered above.*\[PASS\]/.test(chk[chk.length - 1].content));
  assert.strictEqual(pickLead('ask chatgpt about it', 'openai'), 'openai');
  assert.strictEqual(pickLead('Claude, what do you think?', 'claude'), 'claude');
  assert.strictEqual(pickLead('what do you both think', 'claude'), 'openai', 'otherwise they take turns');
  assert.strictEqual(pickLead('hello', undefined), 'claude');
  assert(duetSystem('claude').includes('[TO CHATGPT]') && duetSystem('openai').includes('[TO CLAUDE]'));
  assert(duetSystem('openai').includes('Never repeat'));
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
  assert.deepStrictEqual(f.calls[0].body.messages, [{ role: 'user', content: '[User] Write a short essay plan' }]);
  assert(f.calls[1].body.input[0].content.includes('[Claude] I will do the outline.\n[TO CHATGPT]'));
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
  assert(/\[App\] ChatGPT answered above/.test(f.calls[3].body.messages[f.calls[3].body.messages.length - 1].content));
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
