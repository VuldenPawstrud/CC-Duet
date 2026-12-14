// Takes phone-sized pictures of CC Duet with sample chats. Nothing is sent anywhere:
// the keys below are fake and no message is sent, so no request reaches Claude or ChatGPT.
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const URL = process.argv[2] || 'http://127.0.0.1:8080/index.html';
const OUT = process.argv[3] || 'previews';
fs.mkdirSync(OUT, { recursive: true });

const t0 = Date.now() - 3600e3;
const chat = (id, title, msgs) => ({ id, title, created: t0, updated: t0 + 600e3, messages: msgs.map((m, i) => ({ ...m, at: t0 + i * 60e3 })) });

const claude = {
  chats: [
    chat('c1', 'Stream title ideas', [
      { role: 'user', content: 'Give me 3 short stream titles for a chill VRChat night' },
      { role: 'assistant', model: 'claude-opus-5-5', content: "Here are three you could try:\n\n1. **Cozy worlds, no plans**\n2. **Exploring VRChat after dark**\n3. **Hang out and pick the next world**\n\nThe second one works well if you want new viewers to find you through search." },
      { role: 'user', content: 'Make the first one a bit funnier' },
      { role: 'assistant', model: 'claude-opus-5-5', content: "**Cozy worlds, zero plans, questionable decisions**\n\nIt keeps the relaxed feel and hints that chat gets to steer." }
    ]),
    chat('c2', 'Fix my Python loop', [{ role: 'user', content: 'Why does my loop skip items?' }, { role: 'assistant', model: 'claude-opus-5-5', content: 'You are removing items from the list while looping over it.' }])
  ],
  current: 'c1'
};
const openai = {
  chats: [
    chat('o1', 'Pizza dough', [
      { role: 'user', content: 'Quick pizza dough for 2 people?' },
      { role: 'assistant', model: 'gpt-6.2-sol', content: "Mix these in a bowl:\n\n- 300 g flour\n- 190 ml warm water\n- 1 tsp yeast\n- 1 tsp salt\n- 1 tbsp olive oil\n\nKnead for 8 minutes, rest it for an hour, then bake at the oven's hottest setting for about 10 minutes." },
      { role: 'user', content: 'Can I skip the rest time?' },
      { role: 'assistant', model: 'gpt-6.2-sol', content: 'You can rest it for just 15 minutes. The crust will be flatter and a little chewier, but it still works.' }
    ])
  ],
  current: 'o1'
};
const duet = {
  chats: [
    chat('d1', 'Saturday stream plan', [
      { role: 'user', content: 'Quick one: a good name for my Saturday stream?' },
      { role: 'assistant', who: 'claude', model: 'claude-opus-5-5', tag: 'done', content: '**Saturday Night Lights Out**. It is short and it fits a late, relaxed stream.' },
      { role: 'assistant', who: 'openai', model: 'gpt-6.2-sol', tag: 'done', pass: true, content: '' },
      { role: 'user', content: 'Nice. Now plan the stream. Claude, do the schedule. ChatGPT, pick the games.' },
      { role: 'assistant', who: 'claude', model: 'claude-opus-5-5', tag: 'openai', content: "**Schedule**\n\n- **6:00 PM** Just chatting\n- **6:30 PM** First game\n- **8:00 PM** Viewer pick\n- **9:30 PM** Raid a friend\n\nChatGPT, can you pick games for the 6:30 and 8:00 slots?",
        opsText: '[TASK NEW @claude] Write the schedule\n[TASK 1 DONE]\n[TASK NEW @chatgpt] Pick games for 6:30 and 8:00\n[TASK NEW @user] Make the viewer poll',
        ops: [{ op: 'new', n: 1, text: 'Write the schedule', owner: 'claude' }, { op: 'status', n: 1, status: 'done' }, { op: 'new', n: 2, text: 'Pick games for 6:30 and 8:00', owner: 'openai' }, { op: 'new', n: 3, text: 'Make the viewer poll', owner: 'user' }] },
      { role: 'assistant', who: 'openai', model: 'gpt-6.2-sol', tag: 'ask', opsText: '[TASK 2 DONE]', ops: [{ op: 'status', n: 2, status: 'done' }], content: "For **6:30**, a cozy co-op like *Stardew Valley*. For the **8:00** viewer pick, put three in a poll: *Lethal Company*, *Phasmophobia* and *Golf With Your Friends*.\n\nShould the poll include scary games, or keep it all chill?" }
    ])
  ],
  current: 'd1'
};
const task = (n, text, owner, status, by) => ({ id: 'd1:' + n, chat: 'd1', n, text, owner, status, by, at: t0 });
const tasks = {
  items: [
    task(1, 'Write the schedule', 'claude', 'done', 'claude'),
    task(2, 'Pick games for 6:30 and 8:00', 'openai', 'done', 'claude'),
    task(3, 'Make the viewer poll', 'user', 'todo', 'claude'),
    task(4, 'Find a friend to raid at 9:30', 'anyone', 'doing', 'user'),
    { id: 'null:1', chat: null, n: 1, text: 'Charge the headset before 6', owner: 'user', status: 'todo', by: 'user', at: t0 }
  ],
  next: { d1: 4 }
};
const settings = (tab, theme) => ({
  tab, theme: theme || 'dark',
  claude: { key: 'sk-ant-preview-not-a-real-key', model: 'claude-opus-5-5', models: [] },
  openai: { key: 'sk-preview-not-a-real-key', model: 'gpt-6.2-sol', models: [] }
});

async function shot(browser, name, { tab = 'claude', dark = true, act } = {}) {
  const ctx = await browser.newContext({
    viewport: { width: 412, height: 915 }, deviceScaleFactor: 2.625, isMobile: true, hasTouch: true,
    colorScheme: 'dark', serviceWorkers: 'block'
  });
  // Stop any request leaving this machine, just in case.
  await ctx.route(/^https?:\/\/(?!127\.0\.0\.1)/, r => r.abort());
  await ctx.addInitScript(([s, c, o, d, t]) => {
    localStorage.setItem('duo.v1.settings', s);
    localStorage.setItem('duo.v1.chats.claude', c);
    localStorage.setItem('duo.v1.chats.openai', o);
    localStorage.setItem('duo.v1.chats.duet', d);
    localStorage.setItem('duo.v1.tasks', t);
    // a sample day of use, and the limits from the last answers
    const now = Date.now(), dk = x => { const q = new Date(x); return q.getFullYear() + '-' + String(q.getMonth() + 1).padStart(2, '0') + '-' + String(q.getDate()).padStart(2, '0'); };
    const days = {};
    days[dk(now)] = { 'claude|claude-opus-5-5': [8200, 6100, 142000, 9800, 14], 'openai|gpt-6.2-sol': [21500, 4800, 38900, 0, 9] };
    days[dk(now - 3 * 864e5)] = { 'claude|claude-sonnet-5-5': [12000, 9000, 60000, 7000, 11], 'openai|gpt-6.2-sol': [15000, 3000, 20000, 0, 6] };
    localStorage.setItem('duo.v1.usage', JSON.stringify({ days }));
    localStorage.setItem('duo.v1.limits', JSON.stringify({
      claude: { at: now - 120e3, model: 'claude-opus-5-5', rows: [
        { kind: 'requests', label: 'Requests', limit: 50, remaining: 48, reset: now + 20e3 },
        { kind: 'input-tokens', label: 'Tokens sent', limit: 40000, remaining: 31500, reset: now + 35e3 },
        { kind: 'output-tokens', label: 'Tokens back', limit: 8000, remaining: 7400, reset: now + 35e3 }] },
      openai: { at: now - 300e3, model: 'gpt-6.2-sol', rows: [
        { kind: 'requests', label: 'Requests', limit: 500, remaining: 499, reset: now + 1e3 },
        { kind: 'tokens', label: 'Tokens', limit: 30000, remaining: 3900, reset: now + 360e3 }] }
    }));
  }, [JSON.stringify(settings(tab, dark ? 'dark' : 'light')), JSON.stringify(claude), JSON.stringify(openai), JSON.stringify(duet), JSON.stringify(tasks)]);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  await page.goto(URL);
  await page.waitForTimeout(600);
  if (act) await act(page);
  await page.waitForTimeout(500);
  await page.screenshot({ path: path.join(OUT, name + '.png') });
  if (errors.length) console.log(name, 'page errors:', errors);
  await ctx.close();
  console.log('saved', name);
}

(async () => {
  const browser = await chromium.launch();
  await shot(browser, '1-tasks-tab', { tab: 'tasks' });
  await shot(browser, '2-usage', { tab: 'duet', act: p => p.click('#btn-usage') });
  await shot(browser, '3-usage-lower', { tab: 'duet', act: async p => { await p.click('#btn-usage'); await p.waitForTimeout(400); await p.evaluate(() => { const u = document.querySelector('#usage'); u.scrollTop = u.scrollHeight; }); } });
  await shot(browser, '4-both-tab-task-notes', { tab: 'duet' });
  await shot(browser, '5-claude-tab', { tab: 'claude' });
  await shot(browser, '6-tasks-tab-light', { tab: 'tasks', dark: false });
  await browser.close();
})().catch(e => { console.error(e); process.exit(1); });
