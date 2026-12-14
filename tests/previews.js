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
      { role: 'assistant', who: 'claude', model: 'claude-opus-5-5', tag: 'openai', content: "**Schedule**\n\n- **6:00 PM** Just chatting\n- **6:30 PM** First game\n- **8:00 PM** Viewer pick\n- **9:30 PM** Raid a friend\n\nChatGPT, can you pick games for the 6:30 and 8:00 slots?" },
      { role: 'assistant', who: 'openai', model: 'gpt-6.2-sol', tag: 'ask', content: "For **6:30**, a cozy co-op like *Stardew Valley*. For the **8:00** viewer pick, put three in a poll: *Lethal Company*, *Phasmophobia* and *Golf With Your Friends*.\n\nShould the poll include scary games, or keep it all chill?" }
    ])
  ],
  current: 'd1'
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
  await ctx.addInitScript(([s, c, o, d]) => {
    localStorage.setItem('duo.v1.settings', s);
    localStorage.setItem('duo.v1.chats.claude', c);
    localStorage.setItem('duo.v1.chats.openai', o);
    localStorage.setItem('duo.v1.chats.duet', d);
  }, [JSON.stringify(settings(tab, dark ? 'dark' : 'light')), JSON.stringify(claude), JSON.stringify(openai), JSON.stringify(duet)]);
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
  await shot(browser, '1-both-tab', { tab: 'duet' });
  await shot(browser, '2-claude-tab', { tab: 'claude' });
  await shot(browser, '3-chatgpt-tab', { tab: 'openai' });
  await shot(browser, '4-settings', { tab: 'duet', act: p => p.click('#btn-settings') });
  await shot(browser, '5-both-chat-list', { tab: 'duet', act: p => p.click('#btn-chats') });
  await shot(browser, '6-both-tab-light', { tab: 'duet', dark: false });
  await browser.close();
})().catch(e => { console.error(e); process.exit(1); });
