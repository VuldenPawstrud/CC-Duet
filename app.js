/* CC Duet: one app, two separate chats. Claude talks to Anthropic, ChatGPT talks to OpenAI. Nothing is shared between the tabs. */
(function () {
  'use strict';

  /* ---------- providers ---------- */
  const BASES = Object.assign(
    { claude: 'https://api.anthropic.com', openai: 'https://api.openai.com' },
    (typeof window !== 'undefined' && window.__DUO_BASES) || {}
  );

  /* ---------- network ----------
     In the Android app, requests go out through the app itself (window.DuetNative), so phone-browser
     rules don't get in the way. On the web, the normal fetch is used. Both hand back a standard Response. */
  const NATIVE = (typeof window !== 'undefined' && window.DuetNative) || null;
  const netPending = {};
  let netSeq = 0;
  if (NATIVE) {
    window.__duetNet = {
      head(id, status, headers) { const p = netPending[id]; if (p) p.head(status, headers); },
      data(id, text) { const p = netPending[id]; if (p) p.data(text); },
      end(id) { const p = netPending[id]; if (p) p.end(); },
      fail(id, msg) { const p = netPending[id]; if (p) p.fail(msg); }
    };
  }
  function netFetch(url, opts) {
    if (!NATIVE) return fetch(url, opts);
    opts = opts || {};
    const signal = opts.signal;
    const abortErr = () => { try { return new DOMException('The operation was aborted.', 'AbortError'); } catch (e) { const x = new Error('aborted'); x.name = 'AbortError'; return x; } };
    return new Promise((resolve, reject) => {
      if (signal && signal.aborted) { reject(abortErr()); return; }
      const id = 'r' + (++netSeq);
      const enc = new TextEncoder();
      let ctrl = null, started = false, finished = false;
      const cleanup = () => { finished = true; delete netPending[id]; if (signal) signal.removeEventListener('abort', onAbort); };
      const onAbort = () => {
        if (finished) return;
        try { NATIVE.abort(id); } catch (e) { /* already gone */ }
        const err = abortErr();
        if (!started) reject(err); else { try { ctrl.error(err); } catch (e) { /* closed */ } }
        cleanup();
      };
      netPending[id] = {
        head(status, headers) {
          if (started || finished) return;
          started = true;
          let h = {};
          try { h = typeof headers === 'string' ? JSON.parse(headers) : (headers || {}); } catch (e) { h = {}; }
          const body = new ReadableStream({
            start(c) { ctrl = c; },
            cancel() { if (!finished) { try { NATIVE.abort(id); } catch (e) { /* gone */ } cleanup(); } }
          });
          const st = status >= 200 && status <= 599 ? status : 502;
          resolve(new Response(body, { status: st, headers: h }));
        },
        data(text) { if (started && !finished && text) { try { ctrl.enqueue(enc.encode(text)); } catch (e) { /* reader gone */ } } },
        end() { if (finished) return; if (!started) { reject(new TypeError('Failed to fetch')); cleanup(); return; } try { ctrl.close(); } catch (e) { /* closed */ } cleanup(); },
        fail(msg) {
          if (finished) return;
          const err = new TypeError('Failed to fetch' + (msg ? ': ' + msg : ''));
          if (!started) reject(err); else { try { ctrl.error(err); } catch (e) { /* closed */ } }
          cleanup();
        }
      };
      if (signal) signal.addEventListener('abort', onAbort);
      try {
        NATIVE.start(id, String(url), opts.method || 'GET', JSON.stringify(opts.headers || {}), typeof opts.body === 'string' ? opts.body : '');
      } catch (e) { delete netPending[id]; reject(new TypeError('Failed to fetch')); }
    });
  }

  const PROVIDERS = {
    claude: {
      id: 'claude', name: 'Claude', company: 'Anthropic',
      models: [
        ['claude-opus-5-5', 'Claude Opus 5.5 (smartest everyday)'],
        ['claude-sonnet-5-5', 'Claude Sonnet 5.5 (fast, cheaper)'],
        ['claude-haiku-5-5', 'Claude Haiku 5.5 (fastest, cheapest)'],
        ['claude-fable-5-2', 'Claude Fable 5.2 (most capable, pricey)']
      ],
      defaultModel: 'claude-opus-5-5',
      keyStart: 'sk-ant-',
      keyHelp: 'https://platform.claude.com/docs/en/get-api-key',
      keyHelpText: 'Get a Claude API key',
      billingPlace: 'the Claude Console (platform.claude.com)'
    },
    openai: {
      id: 'openai', name: 'ChatGPT', company: 'OpenAI',
      models: [
        ['gpt-6.2-sol', 'GPT-6.2 Sol (balanced)'],
        ['gpt-6.3-astra', 'GPT-6.3 Astra (smartest, pricier)'],
        ['gpt-6.1-terra', 'GPT-6.1 Terra (fast)'],
        ['gpt-6-luna', 'GPT-6 Luna (cheapest)']
      ],
      defaultModel: 'gpt-6.2-sol',
      keyStart: 'sk-',
      keyHelp: 'https://platform.openai.com/api-keys',
      keyHelpText: 'Get an OpenAI API key',
      billingPlace: 'the OpenAI platform (platform.openai.com)'
    }
  };
  const IDS = ['claude', 'openai'];
  // Tabs in the order they sit on screen. "duet" is the shared chat where both answer.
  const TABS = ['claude', 'duet', 'openai'];
  const TAB_NAME = { claude: 'Claude', openai: 'ChatGPT', duet: 'Both' };
  const other = who => (who === 'claude' ? 'openai' : 'claude');

  // Claude models that accept server-side refusal fallbacks.
  const FALLBACK_MODELS = /^claude-(opus-5-5|opus-5|fable-5-2|fable-5-1|sonnet-5-5)$/;

  function systemPrompt(p) {
    const d = new Date();
    const date = d.toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
    const who = p === 'claude' ? 'Claude, made by Anthropic' : 'ChatGPT, made by OpenAI';
    return `You are ${who}, chatting with the user in a phone app. Today is ${date}. Use Markdown when it helps, and keep answers easy to read on a small screen.`;
  }

  /* ---------- the shared "Both" chat ---------- */
  const TAG_WORDS = ['DONE', 'PASS', 'ASK USER', 'TO CLAUDE', 'TO CHATGPT'];
  const TAG_TEXT = { done: '[DONE]', pass: '[PASS]', ask: '[ASK USER]', claude: '[TO CLAUDE]', openai: '[TO CHATGPT]' };

  function duetSystem(who) {
    const d = new Date();
    const date = d.toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
    const me = who === 'claude' ? 'Claude, made by Anthropic' : 'ChatGPT, made by OpenAI';
    const them = who === 'claude' ? 'ChatGPT' : 'Claude';
    const THEM = them.toUpperCase();
    return `You are ${me}. You're in a group chat inside a phone app with the user and ${them} (the other AI). Today is ${date}.
Messages from the others reach you labelled [User] or [${them}]. Notes labelled [App] come from the app, not from a person.
How to work together:
- Never repeat, summarise or re-explain what ${them} already said. Build on it, fix it if it's wrong, or take a different part of the job.
- If the request has several parts, do the parts that suit you and leave the rest to ${them} by name.
- You may talk to ${them} directly when that helps, for example to ask for a check, a second opinion or a part of the work.
- Keep replies short and easy to read on a phone. Use Markdown when it helps. Don't start your reply with a label like [${who === 'claude' ? 'Claude' : 'ChatGPT'}].
End every reply with exactly one of these tags on its own last line:
[DONE] when nothing more is needed from you for now.
[ASK USER] when you need the user's answer or choice before anyone goes on. Put your question just above the tag.
[TO ${THEM}] when you want ${them} to answer you or take a part next.
When the app asks you to check ${them}'s answer and you have nothing important to add, reply with only [PASS].`;
  }

  // Reads the tag at the end of a reply in the shared chat. Returns the reply without it.
  function parseTag(text, who) {
    let t = String(text || '').replace(/^\s*\[(claude|chatgpt)\]\s*:?\s*/i, '');
    let tag = null;
    const re = /\[\s*(DONE|PASS|ASK[ _]USER|TO[ _]CLAUDE|TO[ _]CHATGPT)\s*\]\s*$/i;
    let m;
    while ((m = t.match(re))) {
      const w = m[1].toUpperCase().replace('_', ' ');
      if (!tag) tag = w === 'DONE' ? 'done' : w === 'PASS' ? 'pass' : w === 'ASK USER' ? 'ask' : w === 'TO CLAUDE' ? 'claude' : 'openai';
      t = t.slice(0, m.index).replace(/\s+$/, '');
    }
    if (tag === who) tag = 'done'; // can't hand a turn to itself
    if (!t.trim()) return { text: '', tag: 'pass' };
    if (tag === 'pass') tag = 'done';
    return { text: t.trim(), tag: tag || 'done' };
  }

  // While a reply streams, hide a tag that is still being typed at the end.
  function hideTag(text) {
    const t = String(text || '');
    const m = t.match(/\[[A-Za-z _]*\]?\s*$/);
    if (!m) return t;
    const inside = m[0].replace(/[\[\]\s]+$/, '').slice(1).replace('_', ' ').toUpperCase();
    return TAG_WORDS.some(w => w.startsWith(inside.trim())) ? t.slice(0, m.index).replace(/\s+$/, '') : t;
  }

  // The shared chat as one AI sees it: its own replies as its turns, everyone else's as labelled user turns.
  function duetHistory(messages, who, mode) {
    const name = { claude: 'Claude', openai: 'ChatGPT' };
    const out = [];
    const add = (role, text) => {
      const last = out[out.length - 1];
      if (last && last.role === role) last.content += '\n\n' + text; else out.push({ role, content: text });
    };
    for (const m of messages) {
      if (m.pending) continue;
      if (m.role === 'user') { const t = (m.content || '').trim(); if (t) add('user', '[User] ' + t); continue; }
      if (m.role !== 'assistant' || m.error || m.pass || !(m.content || '').trim()) continue;
      const tag = m.tag && TAG_TEXT[m.tag] ? '\n' + TAG_TEXT[m.tag] : '';
      if (m.who === who) add('assistant', m.content.trim() + tag);
      else add('user', `[${name[m.who] || 'AI'}] ` + m.content.trim() + tag);
    }
    while (out.length && out[0].role !== 'user') out.shift();
    const them = name[other(who)];
    if (mode === 'check') add('user', `[App] ${them} answered above. Only add what's missing or fix what's wrong. If there's nothing important to add, reply with only [PASS].`);
    else if (mode === 'reply') add('user', `[App] ${them} handed this to you. Reply to them and the user.`);
    else if (out.length && out[out.length - 1].role !== 'user') add('user', '[App] Please go on.');
    return out;
  }

  // Who answers first: the one the user names, or else they take turns.
  function pickLead(text, last) {
    const c = /\bclaude\b/i.test(text), g = /\b(chat\s?gpt|gpt|openai)\b/i.test(text);
    if (c && !g) return 'claude';
    if (g && !c) return 'openai';
    return last === 'claude' ? 'openai' : 'claude';
  }

  /* ---------- storage (falls back to memory if the browser refuses) ---------- */
  const mem = {};
  const store = {
    get(k, fb) {
      try { const v = localStorage.getItem(k); return v == null ? fb : JSON.parse(v); }
      catch (e) { return k in mem ? mem[k] : fb; }
    },
    set(k, v) {
      try { localStorage.setItem(k, JSON.stringify(v)); }
      catch (e) { mem[k] = v; if (typeof toast === 'function') toast('Could not save. Your phone may be out of space.'); }
    }
  };
  const K = { settings: 'duo.v1.settings', chats: p => 'duo.v1.chats.' + p, draft: p => 'duo.v1.draft.' + p };

  /* ---------- pure helpers (also used by the tests) ---------- */
  function esc(s) {
    return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function linkify(t) {
    // t is already escaped. Markdown links first, then bare web addresses.
    return t.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<]+)/g, (m, label, url, bare) => {
      if (url) return `<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`;
      let tail = '';
      const cut = bare.match(/((?:&quot;|&#39;|&gt;|[.,:;!?)\]])+)$/);
      if (cut) { tail = cut[1]; bare = bare.slice(0, -tail.length); }
      return `<a href="${bare}" target="_blank" rel="noopener noreferrer">${bare}</a>${tail}`;
    });
  }

  function inline(s) {
    return s.split(/(`[^`\n]+`)/).map(part => {
      if (/^`[^`\n]+`$/.test(part)) return '<code>' + esc(part.slice(1, -1)) + '</code>';
      let t = esc(part);
      t = t.replace(/\*\*(?=\S)([^*]+?)\*\*/g, '<strong>$1</strong>').replace(/__(?=\S)([^_]+?)__/g, '<strong>$1</strong>');
      t = t.replace(/(^|[^*\w])\*(?=\S)([^*\n]+?)\*(?![*\w])/g, '$1<em>$2</em>');
      t = t.replace(/(^|[^_\w])_(?=\S)([^_\n]+?)_(?![_\w])/g, '$1<em>$2</em>');
      t = t.replace(/~~(?=\S)([^~]+?)~~/g, '<del>$1</del>');
      return linkify(t);
    }).join('');
  }

  function codeBlock(code, lang) {
    return `<div class="pre"><div class="pre-head"><span>${esc(lang || 'code')}</span><button type="button" data-copy-code>Copy</button></div><pre><code>${esc(code)}</code></pre></div>`;
  }

  const LIST_RE = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
  const TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

  function cells(row) {
    let r = row.trim();
    if (r.startsWith('|')) r = r.slice(1);
    if (r.endsWith('|')) r = r.slice(0, -1);
    return r.split('|').map(c => c.trim());
  }

  function renderList(lines) {
    const base = lines[0].match(LIST_RE);
    const ordered = /\d/.test(base[2]);
    const indent = base[1].length;
    const items = [];
    for (const line of lines) {
      const m = line.match(LIST_RE);
      if (m && m[1].length <= indent + 1 && /\d/.test(m[2]) === ordered) items.push({ text: [m[3]], sub: [] });
      else if (items.length) {
        const cur = items[items.length - 1];
        if (cur.sub.length || (m && m[1].length > indent + 1)) cur.sub.push(line.slice(Math.min(indent + 2, line.search(/\S|$/))));
        else if (line.trim()) cur.text.push(line.trim());
        else cur.sub.push('');
      }
    }
    const start = ordered ? parseInt(base[2], 10) : 1;
    const tag = ordered ? 'ol' : 'ul';
    const open = ordered && start !== 1 ? `<ol start="${start}">` : `<${tag}>`;
    return open + items.map(it => {
      const sub = it.sub.join('\n').trim();
      return '<li>' + it.text.map(inline).join('<br>') + (sub ? md(sub) : '') + '</li>';
    }).join('') + `</${tag}>`;
  }

  function md(src) {
    const lines = String(src || '').replace(/\r\n?/g, '\n').split('\n');
    let html = '', para = [], i = 0;
    const flush = () => { if (para.length) { html += '<p>' + para.map(inline).join('<br>') + '</p>'; para = []; } };
    while (i < lines.length) {
      const line = lines[i];
      let m;
      if ((m = line.match(/^\s*(`{3,}|~{3,})\s*([^\s`]*)/))) {
        flush();
        const fence = m[1], buf = [];
        i++;
        while (i < lines.length && !lines[i].trim().startsWith(fence)) { buf.push(lines[i]); i++; }
        i++;
        html += codeBlock(buf.join('\n'), m[2]);
        continue;
      }
      if (!line.trim()) { flush(); i++; continue; }
      if ((m = line.match(/^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/))) {
        flush();
        const lv = Math.min(m[1].length, 4);
        html += `<h${lv}>${inline(m[2])}</h${lv}>`;
        i++; continue;
      }
      if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) { flush(); html += '<hr>'; i++; continue; }
      if (/^\s{0,3}>/.test(line)) {
        flush();
        const buf = [];
        while (i < lines.length && /^\s{0,3}>/.test(lines[i])) { buf.push(lines[i].replace(/^\s{0,3}>\s?/, '')); i++; }
        html += '<blockquote>' + md(buf.join('\n')) + '</blockquote>';
        continue;
      }
      if (line.includes('|') && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1]) && lines[i + 1].includes('-')) {
        flush();
        const head = cells(line);
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].includes('|') && lines[i].trim()) { rows.push(cells(lines[i])); i++; }
        html += '<table><thead><tr>' + head.map(c => `<th>${inline(c)}</th>`).join('') + '</tr></thead><tbody>' +
          rows.map(r => '<tr>' + head.map((_, k) => `<td>${inline(r[k] || '')}</td>`).join('') + '</tr>').join('') + '</tbody></table>';
        continue;
      }
      if (LIST_RE.test(line)) {
        flush();
        const first = line.match(LIST_RE);
        const indent = first[1].length, ordered = /\d/.test(first[2]);
        const sameTop = l => { const m = l.match(LIST_RE); return !m || m[1].length > indent + 1 || /\d/.test(m[2]) === ordered; };
        const buf = [line];
        i++;
        while (i < lines.length) {
          const l = lines[i];
          if (!l.trim()) {
            const next = lines[i + 1];
            if (next !== undefined && (LIST_RE.test(next) || /^\s{2,}\S/.test(next)) && next.search(/\S/) >= indent && sameTop(next)) { buf.push(l); i++; continue; }
            break;
          }
          if (!sameTop(l)) break;
          if (LIST_RE.test(l) || /^\s+\S/.test(l)) { buf.push(l); i++; continue; }
          if (/^\s{0,3}(#{1,6}\s|>|```|~~~)/.test(l)) break;
          buf.push(l); i++; // lazy continuation
        }
        html += renderList(buf);
        continue;
      }
      para.push(line);
      i++;
    }
    flush();
    return html;
  }

  // Turns a chat into the list of turns an API expects: only real turns, no errors, same-speaker turns joined.
  function apiMessages(messages) {
    const out = [];
    for (const m of messages) {
      if (m.role !== 'user' && m.role !== 'assistant') continue;
      const text = (m.content || '').trim();
      if (!text) continue;
      const last = out[out.length - 1];
      if (last && last.role === m.role) last.content += '\n\n' + text;
      else out.push({ role: m.role, content: text });
    }
    while (out.length && out[0].role !== 'user') out.shift();
    return out;
  }

  async function readSSE(res, onEvent) {
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '', ev = '', data = [];
    const dispatch = () => { if (data.length) onEvent(ev || 'message', data.join('\n')); ev = ''; data = []; };
    const take = line => {
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (line === '') return dispatch();
      if (line[0] === ':') return;
      const c = line.indexOf(':');
      const field = c < 0 ? line : line.slice(0, c);
      let val = c < 0 ? '' : line.slice(c + 1);
      if (val[0] === ' ') val = val.slice(1);
      if (field === 'event') ev = val;
      else if (field === 'data') data.push(val);
    };
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) { take(buf.slice(0, nl)); buf = buf.slice(nl + 1); }
    }
    buf += dec.decode();
    if (buf) take(buf);
    dispatch();
  }

  class ApiError extends Error {
    constructor(info) { super(info.title); this.info = info; }
  }

  function explain(p, { status = 0, type = '', code = '', message = '', model = '', offline = false } = {}) {
    const P = PROVIDERS[p];
    const msg = String(message || '').toLowerCase();
    const detail = message ? String(message) : (status ? `Error ${status}` : '');
    const r = (title, body, action) => ({ title, body, detail, action: action || null });
    if (!status) {
      if (offline) return r("You're offline", 'Connect to the internet, then try again.');
      return r(`Couldn't reach ${P.company}`, 'Check your internet connection and try again.');
    }
    if (status === 401 || type === 'authentication_error' || code === 'invalid_api_key')
      return r(`Your ${P.name} API key didn't work`, 'Open Settings and check the key. It may have a typo, or it may have been deleted.', 'settings');
    if (status === 402 || type === 'billing_error' || code === 'insufficient_quota' || /credit balance|insufficient.?quota|billing|exceeded your current quota/.test(msg))
      return r(`Your ${P.company} account is out of credit`, `API use is paid for separately from a Claude or ChatGPT subscription. Add credit in ${P.billingPlace}, then try again.`);
    if (status === 404 || type === 'not_found_error' || code === 'model_not_found' || (status === 400 && /model/.test(msg) && /not (be )?found|does not exist|invalid model|not supported|unknown/.test(msg)))
      return r(`The model "${model}" isn't available`, 'Pick another model in Settings.', 'settings');
    if (status === 403 || type === 'permission_error')
      return r(`This key isn't allowed to do that`, `Your ${P.company} account may not have access to "${model}". Try another model in Settings.`, 'settings');
    if (status === 413 || type === 'request_too_large' || /context length|context window|too long|maximum context|prompt is too long/.test(msg))
      return r('This chat is too long now', 'Start a new chat to keep going.', 'new');
    if (status === 429 || type === 'rate_limit_error')
      return r('Too many messages too fast', `${P.company} is limiting how fast this key can send. Wait a minute and try again.`);
    if (status === 529 || type === 'overloaded_error' || status >= 500)
      return r(`${P.name} is busy right now`, `This is on ${P.company}'s side. Try again in a moment.`);
    return r(`${P.name} couldn't answer`, 'The request was rejected. The details below say why.');
  }

  async function httpError(p, res, model) {
    let body = null;
    try { body = await res.json(); } catch (e) { /* not JSON */ }
    const e = (body && body.error) || {};
    return new ApiError(explain(p, { status: res.status, type: e.type || '', code: e.code || '', message: e.message || res.statusText || '', model }));
  }

  /* ---------- API calls ---------- */
  async function callClaude({ key, model, messages, signal, onText, system }) {
    const send = async useFallbacks => {
      const headers = {
        'content-type': 'application/json',
        'x-api-key': key,
        'anthropic-version': '2026-10-21',
        'anthropic-dangerous-direct-browser-access': 'true'
      };
      const body = { model, max_tokens: 16000, stream: true, system: system || systemPrompt('claude'), messages };
      if (useFallbacks) { headers['anthropic-beta'] = 'server-side-fallback-2026-07-01'; body.fallbacks = 'default'; }
      return netFetch(BASES.claude + '/v1/messages', { method: 'POST', signal, headers, body: JSON.stringify(body) });
    };
    let res = await send(FALLBACK_MODELS.test(model));
    if (!res.ok && res.status === 400 && FALLBACK_MODELS.test(model)) {
      // If this account or model won't take the fallback option, ask again without it.
      const peek = await res.clone().text().catch(() => '');
      if (/fallback|anthropic-beta|beta/i.test(peek)) res = await send(false);
    }
    if (!res.ok) throw await httpError('claude', res, model);
    let stop = null;
    await readSSE(res, (ev, data) => {
      let j;
      try { j = JSON.parse(data); } catch (e) { return; }
      if (j.type === 'content_block_delta' && j.delta && j.delta.type === 'text_delta') onText(j.delta.text);
      else if (j.type === 'message_delta' && j.delta && j.delta.stop_reason) stop = j.delta.stop_reason;
      else if (j.type === 'error') {
        const e = j.error || {};
        throw new ApiError(explain('claude', { status: e.type === 'overloaded_error' ? 529 : 500, type: e.type, message: e.message, model }));
      }
    });
    if (stop === 'max_tokens') return { note: 'This reply hit the length limit and stopped early.' };
    if (stop === 'refusal') return { note: 'Claude stopped this reply because of its safety rules.' };
    return { note: null };
  }

  async function callOpenAI({ key, model, messages, signal, onText, system }) {
    const res = await netFetch(BASES.openai + '/v1/responses', {
      method: 'POST', signal,
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
      body: JSON.stringify({ model, instructions: system || systemPrompt('openai'), input: messages, stream: true, store: false })
    });
    if (!res.ok) throw await httpError('openai', res, model);
    let note = null;
    await readSSE(res, (ev, data) => {
      if (data === '[DONE]') return;
      let j;
      try { j = JSON.parse(data); } catch (e) { return; }
      const t = j.type || ev;
      if (t === 'response.output_text.delta' || t === 'response.refusal.delta') { if (typeof j.delta === 'string') onText(j.delta); }
      else if (t === 'response.incomplete') {
        const why = j.response && j.response.incomplete_details && j.response.incomplete_details.reason;
        note = why === 'max_output_tokens' ? 'This reply hit the length limit and stopped early.'
          : why === 'content_filter' ? 'ChatGPT stopped this reply because of its safety rules.' : 'This reply stopped early.';
      } else if (t === 'response.failed') {
        const e = (j.response && j.response.error) || {};
        throw new ApiError(explain('openai', { status: 500, code: e.code, message: e.message, model }));
      } else if (t === 'error') {
        const e = j.error || j;
        const code = e.code || '';
        const status = code === 'rate_limit_exceeded' ? 429 : code === 'insufficient_quota' ? 429 : 500;
        throw new ApiError(explain('openai', { status, code, type: e.type, message: e.message, model }));
      }
    });
    return { note };
  }

  async function listModels(p, key) {
    const headers = p === 'claude'
      ? { 'x-api-key': key, 'anthropic-version': '2026-10-21', 'anthropic-dangerous-direct-browser-access': 'true' }
      : { authorization: 'Bearer ' + key };
    const url = BASES[p] + '/v1/models' + (p === 'claude' ? '?limit=100' : '');
    let res;
    try { res = await netFetch(url, { headers }); }
    catch (e) { throw new ApiError(explain(p, { offline: typeof navigator !== 'undefined' && navigator.onLine === false })); }
    if (!res.ok) throw await httpError(p, res, '');
    const j = await res.json();
    let ids = (j.data || []).map(m => m.id).filter(Boolean);
    if (p === 'openai') {
      ids = ids.filter(id => /^(gpt-|o\d|chatgpt-)/.test(id) && !/(audio|realtime|tts|transcribe|image|search|embedding|moderation|instruct|codex|computer)/.test(id));
      ids.sort().reverse();
    }
    return ids;
  }

  const CALL = { claude: callClaude, openai: callOpenAI };

  /* ---------- tests reach the pure parts here; the browser goes on below ---------- */
  const api = { md, esc, inline, apiMessages, readSSE, explain, callClaude, callOpenAI, listModels, PROVIDERS, BASES, duetSystem, parseTag, hideTag, duetHistory, pickLead };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof document === 'undefined') return;
  window.__duo = api;

  /* ---------- state ---------- */
  const $ = s => document.querySelector(s);
  const defaults = () => ({ tab: 'claude', theme: 'dark', claude: { key: '', model: PROVIDERS.claude.defaultModel, models: [] }, openai: { key: '', model: PROVIDERS.openai.defaultModel, models: [] } });
  const settings = Object.assign(defaults(), store.get(K.settings, {}));
  for (const p of IDS) settings[p] = Object.assign(defaults()[p], settings[p] || {});
  if (!TABS.includes(settings.tab)) settings.tab = 'claude';
  if (!['dark', 'light', 'system'].includes(settings.theme)) settings.theme = 'dark';
  const applyTheme = () => { document.documentElement.dataset.theme = settings.theme; };
  applyTheme();

  const data = {};
  for (const p of TABS) {
    const d = store.get(K.chats(p), null) || { chats: [], current: null };
    if (!Array.isArray(d.chats)) d.chats = [];
    for (const c of d.chats) {
      if (!Array.isArray(c.messages)) c.messages = [];
      for (const m of c.messages) {
        if (m.pending) { // the app was closed mid-reply
          m.pending = false;
          if (!m.content && !m.error) m.error = { title: 'This reply was interrupted', body: 'The app closed before it finished. Tap Try again.', detail: '' };
          else if (!m.error) m.note = 'This reply was interrupted before it finished.';
        }
      }
    }
    if (!d.chats.some(c => c.id === d.current)) d.current = null;
    data[p] = d;
  }
  const running = { claude: null, openai: null, duet: null };
  let tab = settings.tab;

  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const saveSettings = () => store.set(K.settings, settings);
  const saveChats = p => store.set(K.chats(p), data[p]);
  const current = p => data[p].chats.find(c => c.id === data[p].current) || null;

  /* ---------- small UI helpers ---------- */
  let toastTimer = null;
  function toast(text) {
    const t = $('#toast');
    t.textContent = text;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, 2600);
  }

  async function copyText(text) {
    if (NATIVE && NATIVE.copy) { try { NATIVE.copy(String(text)); toast('Copied'); return; } catch (e) { /* fall back */ } }
    try { await navigator.clipboard.writeText(text); toast('Copied'); return; } catch (e) { /* fall back */ }
    const ta = document.createElement('textarea');
    ta.value = text; ta.setAttribute('readonly', ''); ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    ta.remove();
    toast(ok ? 'Copied' : "Couldn't copy on this phone");
  }

  function confirmBox(text, yesLabel) {
    return new Promise(resolve => {
      $('#confirm-text').textContent = text;
      $('#confirm-yes').textContent = yesLabel || 'Delete';
      $('#confirm').hidden = false; $('#scrim').hidden = false; $('#scrim').dataset.for = 'confirm';
      const done = v => { $('#confirm').hidden = true; if (!openSheet) $('#scrim').hidden = true; $('#scrim').dataset.for = openSheet || ''; $('#confirm-yes').onclick = $('#confirm-no').onclick = null; resolve(v); };
      $('#confirm-yes').onclick = () => done(true);
      $('#confirm-no').onclick = () => done(false);
      $('#confirm-no').focus();
    });
  }

  function when(ts) {
    const d = new Date(ts), now = new Date();
    if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    const y = new Date(now); y.setDate(now.getDate() - 1);
    if (d.toDateString() === y.toDateString()) return 'Yesterday';
    return d.toLocaleDateString([], { month: 'short', day: 'numeric', year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric' });
  }

  /* ---------- rendering ---------- */
  const scroller = $('#scroll');
  const nearBottom = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;
  const toBottom = () => { scroller.scrollTop = scroller.scrollHeight; };

  function botHTML(p, m, i, isLast) {
    const who = m.who || p;
    const P = PROVIDERS[who] || PROVIDERS.claude;
    if (m.pass && !m.pending) return `<div class="msg bot pass" data-i="${i}" data-who="${who}"><span class="mark mark-${who}"></span>${esc(P.name)} had nothing to add.</div>`;
    const shown = m.who && m.pending ? hideTag(m.content) : m.content;
    let inner = '';
    if (shown) inner += md(shown);
    if (m.pending && !m.content) inner += '<span class="typing" aria-label="Thinking"><i></i><i></i><i></i></span>';
    const body = inner ? `<div class="bubble${m.pending && shown ? ' cursor-wrap' : ''}">${inner}</div>` : '';
    let err = '';
    if (m.error) {
      const act = m.error.action === 'settings' ? '<button type="button" class="ghost" data-act="settings">Open Settings</button>'
        : m.error.action === 'new' ? '<button type="button" class="ghost" data-act="new">New chat</button>' : '';
      err = `<div class="err"><strong>${esc(m.error.title)}</strong>${esc(m.error.body || '')}` +
        (m.error.detail ? `<div class="detail">${esc(m.error.detail)}</div>` : '') +
        `<div class="row">${isLast ? '<button type="button" class="retry" data-act="retry">Try again</button>' : ''}${act}</div></div>`;
    }
    const note = m.note ? `<div class="note">${esc(m.note)}</div>` : '';
    const tag = m.pending || m.error ? '' : m.tag === 'ask' ? '<div class="tag ask">Waiting for you</div>'
      : (m.tag === 'claude' || m.tag === 'openai') ? `<div class="tag">Asked ${esc(PROVIDERS[m.tag].name)}</div>` : '';
    const tools = !m.pending && m.content ? `<div class="tools"><button type="button" data-act="copy">Copy</button>${isLast && !m.error ? '<button type="button" data-act="redo">Try again</button>' : ''}</div>` : '';
    return `<div class="msg bot" data-i="${i}" data-who="${who}"><div class="who"><span class="mark mark-${who}"></span>${esc(P.name)}${m.model ? ` <span style="font-weight:400">· ${esc(m.model)}</span>` : ''}</div>${body}${tag}${note}${err}${tools}</div>`;
  }

  function render(stick) {
    const p = tab, P = PROVIDERS[p], duet = p === 'duet';
    const keep = stick || nearBottom();
    document.body.dataset.tab = p;
    $('#who-name').textContent = duet ? 'Claude + ChatGPT' : P.name;
    $('#who-model').textContent = duet ? `${settings.claude.model.replace(/^claude-/, '')} + ${settings.openai.model}` : settings[p].model;
    $('#input').placeholder = duet ? 'Message both' : 'Message ' + P.name;
    for (const id of TABS) {
      const b = $('#tab-' + id);
      b.setAttribute('aria-selected', String(id === p));
      b.querySelector('.dot').hidden = !(running[id] && id !== p);
    }
    const meta = document.querySelector('meta[name=theme-color]');
    if (meta) meta.content = p === 'openai' ? '#10a37f' : '#d97757';

    const chat = current(p);
    const box = $('#messages');
    if (duet && (!chat || !chat.messages.length)) {
      const missing = IDS.filter(id => !settings[id].key).map(id => PROVIDERS[id].company);
      box.innerHTML = `<div class="empty"><span class="mark mark-duet big"></span><h2>Claude + ChatGPT</h2>` +
        (missing.length ? `<p>This chat needs both API keys. Add your ${esc(missing.join(' and '))} key${missing.length > 1 ? 's' : ''} to start.</p><button type="button" class="retry" data-act="settings">Add API key${missing.length > 1 ? 's' : ''}</button>`
          : `<p>Both answer here. They split the work, check each other, and ask you when they need something. Your one-on-one chats stay in their own tabs.</p>`) + '</div>';
    } else if (!chat || !chat.messages.length) {
      const noKey = !settings[p].key;
      box.innerHTML = `<div class="empty"><span class="mark mark-${p} big"></span><h2>${esc(P.name)}</h2>` +
        (noKey ? `<p>Add your ${esc(P.company)} API key to start chatting with ${esc(P.name)}.</p><button type="button" class="retry" data-act="settings">Add API key</button>`
          : `<p>This tab only talks to ${esc(P.name)}. Your ${p === 'claude' ? 'ChatGPT' : 'Claude'} chats stay in the other tab.</p>`) + '</div>';
    } else {
      const last = chat.messages.length - 1;
      box.innerHTML = chat.messages.map((m, i) => m.role === 'user'
        ? `<div class="msg user" data-i="${i}"><div class="bubble">${esc(m.content)}</div><div class="tools"><button type="button" data-act="copy">Copy</button></div></div>`
        : botHTML(p, m, i, i === last)).join('');
      markCursor(box);
    }
    updateSend();
    if (keep) toBottom();
  }

  function markCursor(box) {
    const w = box.querySelector('.cursor-wrap');
    if (!w) return;
    let el = w.lastElementChild;
    while (el && el.lastElementChild && !/^(PRE|CODE|TABLE)$/.test(el.tagName)) el = el.lastElementChild;
    if (el) el.classList.add('cursor');
  }

  // While a reply streams, only its bubble is redrawn, once per frame.
  const frame = { claude: 0, openai: 0, duet: 0 };
  function paintStream(p, chatId, i) {
    if (frame[p]) return;
    frame[p] = requestAnimationFrame(() => {
      frame[p] = 0;
      if (p !== tab || data[p].current !== chatId) return;
      const keep = nearBottom();
      const chat = current(p);
      const el = document.querySelector(`#messages .msg[data-i="${i}"]`);
      if (!el || !chat) return render();
      const tmp = document.createElement('div');
      tmp.innerHTML = botHTML(p, chat.messages[i], i, i === chat.messages.length - 1);
      el.replaceWith(tmp.firstChild);
      markCursor($('#messages'));
      if (keep) toBottom();
    });
  }

  function updateSend() {
    const btn = $('#send');
    const busy = !!running[tab];
    btn.classList.toggle('stop', busy);
    btn.setAttribute('aria-label', busy ? 'Stop' : 'Send');
    btn.disabled = !busy && !$('#input').value.trim();
  }

  /* ---------- chats ---------- */
  function newChat(p) {
    const chat = { id: uid(), title: 'New chat', created: Date.now(), updated: Date.now(), messages: [] };
    data[p].chats.unshift(chat);
    data[p].current = chat.id;
    return chat;
  }

  function startNew() {
    const p = tab;
    const c = current(p);
    if (c && !c.messages.length) { $('#input').focus(); return; }
    data[p].current = null;
    saveChats(p);
    render(true);
    $('#input').focus();
  }

  async function send() {
    const p = tab;
    if (running[p]) { running[p].controller.abort(); return; }
    const input = $('#input');
    const text = input.value.trim();
    if (!text) return;
    if (p === 'duet') {
      const missing = IDS.filter(id => !settings[id].key);
      if (missing.length) { toast(`Add your ${missing.map(id => PROVIDERS[id].company).join(' and ')} API key first`); openSettings(missing[0]); return; }
    } else if (!settings[p].key) { toast(`Add your ${PROVIDERS[p].company} API key first`); openSettings(p); return; }
    let chat = current(p);
    if (!chat) chat = newChat(p);
    if (chat.title === 'New chat') chat.title = text.replace(/\s+/g, ' ').slice(0, 60);
    chat.messages.push({ role: 'user', content: text, at: Date.now() });
    input.value = '';
    store.set(K.draft(p), '');
    autosize();
    if (p === 'duet') runDuet(chat, text); else run(p, chat);
  }

  // The shared chat: one answers, the other checks or takes a handed-over part, and they stop
  // when they're done, when they need the user, or after a few turns so it can't run on.
  const DUET_MAX_TURNS = 6;
  async function runDuet(chat, text) {
    const p = 'duet';
    chat.lead = pickLead(text || '', chat.lead);
    data[p].chats = [chat, ...data[p].chats.filter(c => c !== chat)];
    const controller = new AbortController();
    running[p] = { controller, chatId: chat.id };
    let who = chat.lead, mode = 'answer', turns = 0;
    const spoke = new Set();
    try {
      for (;;) {
        const model = settings[who].model;
        const history = duetHistory(chat.messages, who, mode);
        const msg = { role: 'assistant', who, content: '', pending: true, model, at: Date.now() };
        chat.messages.push(msg);
        chat.updated = Date.now();
        saveChats(p);
        render(true);
        let lastSave = Date.now(), ok = false;
        try {
          const r = await CALL[who]({
            key: settings[who].key, model, messages: history, system: duetSystem(who), signal: controller.signal,
            onText: t => {
              msg.content += t;
              const i = chat.messages.indexOf(msg);
              if (i >= 0) paintStream(p, chat.id, i);
              if (Date.now() - lastSave > 1500) { lastSave = Date.now(); saveChats(p); }
            }
          });
          const parsed = parseTag(msg.content, who);
          msg.content = parsed.text;
          msg.tag = parsed.tag;
          if (parsed.tag === 'pass') { msg.pass = true; msg.tag = 'done'; }
          if (r && r.note) { msg.note = r.note; msg.pass = false; }
          ok = true;
        } catch (e) {
          msg.content = parseTag(msg.content, who).text;
          if (e && e.name === 'AbortError') {
            msg.note = msg.content ? 'You stopped this reply.' : 'You stopped this reply before it started.';
          } else if (e instanceof ApiError) {
            msg.error = e.info;
          } else {
            msg.error = explain(who, { offline: navigator.onLine === false });
            if (e && e.message && !/fetch|network|load failed/i.test(e.message)) msg.error.detail = e.message;
          }
        } finally {
          msg.pending = false;
          chat.updated = Date.now();
          if (frame[p]) { cancelAnimationFrame(frame[p]); frame[p] = 0; }
          saveChats(p);
        }
        turns++;
        spoke.add(who);
        if (!ok || msg.note || msg.tag === 'ask') break;
        const next = other(who);
        if (turns >= DUET_MAX_TURNS) {
          if (msg.tag === 'claude' || msg.tag === 'openai') msg.note = 'They paused here so the back-and-forth doesn\'t run on. Send a message to keep them going.';
          break;
        }
        if (msg.tag === next) { who = next; mode = 'reply'; continue; }
        if (!spoke.has(next) && !msg.pass) { who = next; mode = 'check'; continue; }
        break;
      }
    } finally {
      running[p] = null;
      saveChats(p);
      render();
      if (p !== tab) { const b = $('#tab-' + p).querySelector('.dot'); b.hidden = true; }
    }
  }

  async function run(p, chat) {
    const model = settings[p].model;
    const history = apiMessages(chat.messages);
    const msg = { role: 'assistant', content: '', pending: true, model, at: Date.now() };
    chat.messages.push(msg);
    chat.updated = Date.now();
    // keep the newest chat at the top of the list
    data[p].chats = [chat, ...data[p].chats.filter(c => c !== chat)];
    saveChats(p);
    const controller = new AbortController();
    running[p] = { controller, chatId: chat.id };
    render(true);
    let lastSave = Date.now();
    try {
      const r = await CALL[p]({
        key: settings[p].key, model, messages: history, signal: controller.signal,
        onText: t => {
          msg.content += t;
          const i = chat.messages.indexOf(msg);
          if (i >= 0) paintStream(p, chat.id, i);
          if (Date.now() - lastSave > 1500) { lastSave = Date.now(); saveChats(p); }
        }
      });
      if (r && r.note) msg.note = r.note;
      if (!msg.content && !msg.note) msg.note = `${PROVIDERS[p].name} sent back an empty reply.`;
    } catch (e) {
      if (e && e.name === 'AbortError') {
        msg.note = msg.content ? 'You stopped this reply.' : 'You stopped this reply before it started.';
      } else if (e instanceof ApiError) {
        msg.error = e.info;
      } else {
        msg.error = explain(p, { offline: navigator.onLine === false });
        if (e && e.message && !/fetch|network|load failed/i.test(e.message)) msg.error.detail = e.message;
      }
    } finally {
      msg.pending = false;
      chat.updated = Date.now();
      running[p] = null;
      saveChats(p);
      if (frame[p]) { cancelAnimationFrame(frame[p]); frame[p] = 0; }
      render();
      if (p !== tab) {
        const b = $('#tab-' + p).querySelector('.dot'); b.hidden = true;
      }
    }
  }

  function retryLast(dropUser) {
    const p = tab;
    const chat = current(p);
    if (!chat || running[p]) return;
    if (p === 'duet') {
      while (chat.messages.length && chat.messages[chat.messages.length - 1].role === 'assistant') chat.messages.pop();
      const lastUser = chat.messages[chat.messages.length - 1];
      if (!lastUser) { render(); return; }
      runDuet(chat, lastUser.content);
      return;
    }
    const last = chat.messages[chat.messages.length - 1];
    if (last && last.role === 'assistant') chat.messages.pop();
    if (!chat.messages.length || chat.messages[chat.messages.length - 1].role !== 'user') { render(); return; }
    run(p, chat);
  }

  /* ---------- sheets ---------- */
  let openSheet = null;
  function show(id) {
    closeSheets();
    openSheet = id;
    $('#' + id).hidden = false;
    $('#scrim').hidden = false;
    $('#scrim').dataset.for = id;
  }
  function closeSheets() {
    if (!$('#confirm').hidden) return;
    for (const id of ['drawer', 'settings']) $('#' + id).hidden = true;
    $('#scrim').hidden = true;
    openSheet = null;
  }

  function openDrawer() {
    const p = tab, P = { name: p === 'duet' ? 'shared' : TAB_NAME[p] };
    $('#drawer-title').textContent = p === 'duet' ? 'Chats with both' : P.name + ' chats';
    $('#clear-all').textContent = `Delete all ${P.name} chats`;
    const chats = data[p].chats.filter(c => c.messages.length);
    $('#clear-all').hidden = !chats.length;
    $('#chat-list').innerHTML = chats.length ? chats.map(c =>
      `<li class="${c.id === data[p].current ? 'on' : ''}" data-id="${esc(c.id)}"><button type="button" class="open"><span class="t">${esc(c.title)}</span><span class="d">${esc(when(c.updated))}${running[p] && running[p].chatId === c.id ? ' · replying…' : ''}</span></button>` +
      `<button type="button" class="icon del" aria-label="Delete chat"><svg viewBox="0 0 24 24"><path d="M5 7h14M10 11v6M14 11v6M7 7l1 12h8l1-12M9 7V4h6v3"/></svg></button></li>`).join('')
      : `<li class="none">No ${esc(P.name)} chats yet.</li>`;
    show('drawer');
  }

  async function deleteChat(p, id) {
    const c = data[p].chats.find(x => x.id === id);
    if (!c) return;
    if (!(await confirmBox(`Delete "${c.title}"? This can't be undone.`))) return;
    if (running[p] && running[p].chatId === id) running[p].controller.abort();
    data[p].chats = data[p].chats.filter(x => x.id !== id);
    if (data[p].current === id) data[p].current = null;
    saveChats(p);
    render(true);
    if (openSheet === 'drawer') openDrawer();
  }

  function modelOptions(p) {
    const s = settings[p];
    const known = PROVIDERS[p].models.map(m => m[0]);
    const extra = (s.models || []).filter(id => !known.includes(id));
    let html = PROVIDERS[p].models.map(([id, label]) => `<option value="${esc(id)}">${esc(label)}</option>`).join('');
    if (extra.length) html += `<optgroup label="From your account">${extra.map(id => `<option value="${esc(id)}">${esc(id)}</option>`).join('')}</optgroup>`;
    const isOther = !known.includes(s.model) && !extra.includes(s.model);
    if (isOther) html += `<option value="${esc(s.model)}">${esc(s.model)}</option>`;
    html += '<option value="__other">Type a model name…</option>';
    return html;
  }

  function openSettings(focusP) {
    const themes = [['dark', 'Dark'], ['light', 'Light'], ['system', 'Like my phone']];
    $('#settings-body').innerHTML = `<div class="group"><h3>Look</h3><div class="seg" role="radiogroup" aria-label="Colours">${themes.map(([v, l]) =>
      `<button type="button" role="radio" data-theme="${v}" aria-checked="${settings.theme === v}">${l}</button>`).join('')}</div></div>` + IDS.map(p => {
      const P = PROVIDERS[p], s = settings[p];
      return `<div class="group" data-p="${p}" style="--c:var(--${p})">
        <h3><span class="mark mark-${p}"></span>${esc(P.name)}</h3>
        <label for="key-${p}">${esc(P.company)} API key</label>
        <div class="field"><input id="key-${p}" type="password" inputmode="text" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="${esc(P.keyStart)}…" value="${esc(s.key)}"><button type="button" class="small" data-act="show">Show</button></div>
        <p class="help"><a href="${P.keyHelp}" target="_blank" rel="noopener noreferrer">${esc(P.keyHelpText)}</a>. API use is billed by ${esc(P.company)}, separately from any subscription.</p>
        <label for="model-${p}">Model</label>
        <select id="model-${p}">${modelOptions(p)}</select>
        <input type="text" id="other-${p}" placeholder="Exact model name" autocapitalize="off" autocorrect="off" spellcheck="false" hidden>
        <div class="row" style="margin-top:10px"><button type="button" class="small" data-act="check">Check key and load my models</button></div>
        <div class="status" id="status-${p}" role="status"></div>
      </div>`;
    }).join('') + `<button type="button" class="link danger" id="reset-all">Delete all chats and keys on this phone</button>`;
    for (const p of IDS) $('#model-' + p).value = settings[p].model;
    show('settings');
    if (focusP) setTimeout(() => { const el = $('#key-' + focusP); if (el && !el.value) el.focus(); }, 260);
  }

  function setStatus(p, text, kind) {
    const el = $('#status-' + p);
    if (!el) return;
    el.textContent = text;
    el.className = 'status' + (kind ? ' ' + kind : '');
  }

  async function checkKey(p) {
    const key = settings[p].key;
    if (!key) { setStatus(p, 'Paste a key first.', 'bad'); return; }
    setStatus(p, 'Checking…');
    try {
      const ids = await listModels(p, key);
      settings[p].models = ids;
      saveSettings();
      const sel = $('#model-' + p);
      sel.innerHTML = modelOptions(p);
      sel.value = settings[p].model;
      setStatus(p, `Key works. ${ids.length} model${ids.length === 1 ? '' : 's'} available.` +
        (ids.length && !ids.includes(settings[p].model) ? ` "${settings[p].model}" isn't one of them, so pick another.` : ''), ids.length && !ids.includes(settings[p].model) ? 'bad' : 'ok');
    } catch (e) {
      const info = e instanceof ApiError ? e.info : explain(p, {});
      setStatus(p, info.title + '. ' + (info.action === 'settings' && /key/.test(info.title) ? 'Check for a typo or make a new key.' : info.body), 'bad');
    }
  }

  /* ---------- input ---------- */
  const input = $('#input');
  function autosize() {
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight + 3, window.innerHeight * 0.4) + 'px';
    updateSend();
  }
  const touch = window.matchMedia('(pointer: coarse)').matches;
  if (touch) input.setAttribute('enterkeyhint', 'enter');
  input.addEventListener('input', () => { autosize(); store.set(K.draft(tab), input.value); });
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey && !touch && !e.isComposing) { e.preventDefault(); send(); }
  });
  $('#composer').addEventListener('submit', e => { e.preventDefault(); send(); });

  function switchTab(p) {
    if (p === tab) { if (!openSheet) toBottom(); return; }
    store.set(K.draft(tab), input.value);
    tab = p;
    settings.tab = p;
    saveSettings();
    input.value = store.get(K.draft(p), '') || '';
    autosize();
    render(true);
  }
  for (const id of TABS) $('#tab-' + id).addEventListener('click', () => switchTab(id));
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') closeSheets();
    if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && e.target.getAttribute && e.target.getAttribute('role') === 'tab') {
      const step = e.key === 'ArrowRight' ? 1 : TABS.length - 1;
      const next = TABS[(TABS.indexOf(tab) + step) % TABS.length];
      switchTab(next); $('#tab-' + next).focus();
    }
  });

  $('#btn-new').addEventListener('click', startNew);
  $('#btn-chats').addEventListener('click', openDrawer);
  $('#btn-settings').addEventListener('click', () => openSettings());
  $('#who-model').addEventListener('click', () => { openSettings(); setTimeout(() => { const s = $('#model-' + (tab === 'duet' ? 'claude' : tab)); if (s) { s.scrollIntoView({ block: 'center' }); s.focus(); } }, 260); });
  $('#scrim').addEventListener('click', () => { if ($('#confirm').hidden) closeSheets(); });
  for (const b of document.querySelectorAll('[data-close]')) b.addEventListener('click', closeSheets);
  $('#drawer-new').addEventListener('click', () => { closeSheets(); startNew(); });

  $('#chat-list').addEventListener('click', e => {
    const li = e.target.closest('li[data-id]');
    if (!li) return;
    if (e.target.closest('.del')) { deleteChat(tab, li.dataset.id); return; }
    data[tab].current = li.dataset.id;
    saveChats(tab);
    closeSheets();
    render(true);
  });

  $('#clear-all').addEventListener('click', async () => {
    const p = tab;
    if (!(await confirmBox(`Delete all your ${p === 'duet' ? 'shared' : TAB_NAME[p]} chats? This can't be undone.`, 'Delete all'))) return;
    if (running[p]) running[p].controller.abort();
    data[p] = { chats: [], current: null };
    saveChats(p);
    closeSheets();
    render(true);
  });

  $('#messages').addEventListener('click', e => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.hasAttribute('data-copy-code')) { copyText(b.closest('.pre').querySelector('code').textContent); return; }
    const act = b.dataset.act;
    const chat = current(tab);
    const el = b.closest('.msg');
    if (act === 'copy' && el && chat) copyText(chat.messages[+el.dataset.i].content);
    else if (act === 'retry' || act === 'redo') retryLast();
    else if (act === 'settings') openSettings(tab === 'duet' ? IDS.find(id => !settings[id].key) : tab);
    else if (act === 'new') startNew();
  });

  $('#settings').addEventListener('input', e => {
    const g = e.target.closest('.group');
    if (!g) return;
    const p = g.dataset.p;
    if (e.target.id === 'key-' + p) {
      settings[p].key = e.target.value.trim();
      settings[p].models = [];
      saveSettings();
      setStatus(p, '');
      render();
    } else if (e.target.id === 'other-' + p) {
      const v = e.target.value.trim();
      if (v) { settings[p].model = v; saveSettings(); render(); }
    }
  });
  $('#settings').addEventListener('change', e => {
    const g = e.target.closest('.group');
    if (!g || e.target.tagName !== 'SELECT') return;
    const p = g.dataset.p;
    const other = $('#other-' + p);
    if (e.target.value === '__other') { other.hidden = false; other.value = ''; other.focus(); return; }
    other.hidden = true;
    settings[p].model = e.target.value;
    saveSettings();
    render();
    toast(`${PROVIDERS[p].name} will use ${e.target.value}`);
  });
  $('#settings').addEventListener('click', async e => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.theme) {
      settings.theme = b.dataset.theme;
      saveSettings();
      applyTheme();
      for (const x of document.querySelectorAll('#settings .seg button')) x.setAttribute('aria-checked', String(x === b));
      return;
    }
    if (b.id === 'reset-all') {
      if (!(await confirmBox('Delete every chat and both API keys from this phone? This can\'t be undone.', 'Delete everything'))) return;
      for (const p of TABS) { if (running[p]) running[p].controller.abort(); data[p] = { chats: [], current: null }; saveChats(p); store.set(K.draft(p), ''); if (IDS.includes(p)) settings[p] = defaults()[p]; }
      saveSettings();
      input.value = ''; autosize();
      closeSheets(); render(true);
      toast('Everything was deleted');
      return;
    }
    const g = b.closest('.group');
    if (!g) return;
    const p = g.dataset.p;
    if (b.dataset.act === 'show') {
      const k = $('#key-' + p);
      k.type = k.type === 'password' ? 'text' : 'password';
      b.textContent = k.type === 'password' ? 'Show' : 'Hide';
    } else if (b.dataset.act === 'check') checkKey(p);
  });

  /* ---------- fit to the screen when the keyboard opens ---------- */
  let tallest = 0;
  function fit() {
    const vv = window.visualViewport;
    const h = vv ? vv.height : window.innerHeight;
    tallest = Math.max(tallest, h);
    const app = $('#app');
    app.style.setProperty('--vh', h + 'px');
    app.style.transform = vv && vv.offsetTop ? `translateY(${vv.offsetTop}px)` : '';
    document.body.classList.toggle('kb', document.activeElement === input && h < tallest * 0.78);
  }
  if (window.visualViewport) { visualViewport.addEventListener('resize', fit); visualViewport.addEventListener('scroll', fit); }
  window.addEventListener('resize', fit);
  window.addEventListener('orientationchange', () => { tallest = 0; setTimeout(fit, 300); });
  input.addEventListener('focus', () => setTimeout(() => { fit(); toBottom(); }, 300));
  input.addEventListener('blur', () => setTimeout(fit, 100));

  window.addEventListener('pagehide', () => { for (const p of TABS) saveChats(p); store.set(K.draft(tab), input.value); });

  /* ---------- start ---------- */
  input.value = store.get(K.draft(tab), '') || '';
  autosize();
  fit();
  render(true);

  /* ---------- Android app hooks ---------- */
  if (NATIVE) {
    // Back button: close a dialog or sheet first; otherwise the app goes to the background.
    window.__duetBack = function () {
      if (!$('#confirm').hidden) { $('#confirm-no').click(); return true; }
      if (openSheet) { closeSheets(); return true; }
      return false;
    };
    // Colour the phone's status and navigation bars to match the open tab.
    const paintBars = () => {
      if (!NATIVE.bars) return;
      try {
        const top = getComputedStyle($('#top')).getPropertyValue('--bar').trim() || getComputedStyle($('#top')).getPropertyValue('--acc').trim();
        const nav = getComputedStyle(document.body).getPropertyValue('--panel').trim();
        NATIVE.bars(top || '#000000', nav || '#ffffff');
      } catch (e) { /* bars keep their colour */ }
    };
    new MutationObserver(paintBars).observe(document.body, { attributes: true, attributeFilter: ['data-tab'] });
    new MutationObserver(paintBars).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    if (window.matchMedia) { const mq = window.matchMedia('(prefers-color-scheme: dark)'); if (mq.addEventListener) mq.addEventListener('change', paintBars); }
    paintBars();
    // Self-check used by the build: sends one request to each company with a made-up key, through the
    // app's own network path, and logs what came back. It reads and writes no saved keys or chats.
    window.__duetSelfTest = async function () {
      const hi = [{ role: 'user', content: 'hi' }];
      for (const [p, fn, model, key] of [['claude', callClaude, 'claude-haiku-5-5', 'sk-ant-selftest-not-a-key'], ['openai', callOpenAI, 'gpt-6.2-sol', 'sk-selftest-not-a-key']]) {
        try {
          await fn({ key, model, messages: hi, onText() {} });
          console.log('SELFTEST ' + p + ' unexpected-success');
        } catch (e) {
          const info = e instanceof ApiError ? e.info : explain(p, {});
          console.log('SELFTEST ' + p + ' result=' + info.title + ' | ' + String(info.detail || '').slice(0, 140));
        }
      }
      console.log('SELFTEST done');
    };
    window.__duetTab = id => { if (TABS.indexOf(id) >= 0) switchTab(id); };
  }

  if (!NATIVE && 'serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('sw.js').catch(() => { /* the app still works without it */ });
  }
})();
