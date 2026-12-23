// bz-discord-bot — discord.js v14 + OpenAI-compatible chat completions endpoint
// Node 20.11+, ESM. One process, slash commands + mention/DM replies, per-channel memory.

import 'dotenv/config';
import {
  Client,
  GatewayIntentBits,
  Partials,
  Events,
  REST,
  Routes,
  SlashCommandBuilder,
} from 'discord.js';

// ─── CONFIG (env-driven, nothing hard-coded) ─────────────────────────────────
const CFG = {
  token: process.env.DISCORD_TOKEN ?? '',
  apiBase: (process.env.API_BASE_URL ?? 'https://api.openai.com/v1').replace(/\/+$/, ''),
  apiKey: process.env.API_KEY ?? '',
  model: process.env.MODEL ?? 'gpt-4o-mini',
  systemPrompt:
    process.env.SYSTEM_PROMPT ??
    'You are a helpful, concise assistant inside a Discord server. Answer in the language the user writes in. Keep replies under 1500 characters unless asked for more.',
  maxTokens: positiveInt(process.env.MAX_TOKENS, 1024),
  historyTurns: positiveInt(process.env.HISTORY_TURNS, 12), // user+assistant pairs kept per channel
  cooldownMs: positiveInt(process.env.COOLDOWN_MS, 2500),
  requestTimeoutMs: positiveInt(process.env.REQUEST_TIMEOUT_MS, 60_000),
  guildId: process.env.GUILD_ID ?? '', // set for instant guild-scoped command registration
};

function positiveInt(v, fallback) {
  const n = Number.parseInt(v ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

if (!CFG.token) fail('DISCORD_TOKEN is missing');
if (!CFG.apiKey) fail('API_KEY is missing');
if (!CFG.apiBase.startsWith('http')) fail('API_BASE_URL must be an http(s) URL');

const MAX_DISCORD_LEN = 1900; // hard limit is 2000; leave room for fences/ellipsis

// ─── SESSION MEMORY ──────────────────────────────────────────────────────────
// channelId (or `dm:<userId>`) → { messages: [{role, content}], lastUsed }
const sessions = new Map();
const MAX_STORED = CFG.historyTurns * 2;

function getSession(key) {
  let s = sessions.get(key);
  if (!s) {
    s = { messages: [], lastUsed: Date.now() };
    sessions.set(key, s);
  }
  s.lastUsed = Date.now();
  return s;
}

function pushMessage(key, role, content) {
  const s = getSession(key);
  s.messages.push({ role, content });
  while (s.messages.length > MAX_STORED) s.messages.shift();
}

function buildPayload(key, userText) {
  const s = getSession(key);
  return [
    { role: 'system', content: CFG.systemPrompt },
    ...s.messages,
    { role: 'user', content: userText },
  ];
}

function resetSession(key) {
  sessions.delete(key);
}

// Sweep idle sessions every 10 min so long-lived bots don't leak
setInterval(() => {
  const cutoff = Date.now() - 30 * 60_000;
  for (const [k, v] of sessions) if (v.lastUsed < cutoff) sessions.delete(k);
}, 10 * 60_000).unref();

// ─── PER-KEY SERIALIZATION (no interleaved turns in one channel) ─────────────
const locks = new Map();
function withLock(key, fn) {
  const prev = locks.get(key) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.then(() => {}, () => {});
  locks.set(key, tail);
  tail.then(() => {
    if (locks.get(key) === tail) locks.delete(key);
  });
  return run;
}

// ─── COOLDOWN ────────────────────────────────────────────────────────────────
const cooldowns = new Map(); // userId → lastUsed ms
function checkCooldown(userId) {
  const now = Date.now();
  const last = cooldowns.get(userId) ?? 0;
  const remain = CFG.cooldownMs - (now - last);
  if (remain > 0) return remain;
  cooldowns.set(userId, now);
  return 0;
}

// ─── API CALL (retry 429/5xx/timeout, fail fast on 4xx) ──────────────────────
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function chatCompletion(messages) {
  const url = `${CFG.apiBase}/chat/completions`;
  const body = JSON.stringify({
    model: CFG.model,
    messages,
    max_tokens: CFG.maxTokens,
    temperature: 0.8,
  });

  let lastErr = null;
  const attempts = 4;

  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${CFG.apiKey}`,
        },
        body,
        signal: AbortSignal.timeout(CFG.requestTimeoutMs),
      });

      if (res.status === 429 || res.status >= 500) {
        const retryAfterSec = Number(res.headers.get('retry-after'));
        const waitMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0
          ? retryAfterSec * 1000
          : Math.min(1000 * 2 ** attempt + Math.random() * 400, 15_000);
        lastErr = new Error(`API ${res.status}`);
        if (attempt < attempts - 1) await sleep(waitMs);
        continue;
      }

      if (!res.ok) {
        const text = await res.text().catch(() => '');
        const err = new Error(`API ${res.status}: ${text.slice(0, 300)}`);
        err.fatal = true; // 401/403/404/400 — retrying won't help
        throw err;
      }

      const data = await res.json();
      const out = data?.choices?.[0]?.message?.content;
      if (typeof out !== 'string' || !out.trim()) {
        lastErr = new Error('empty completion from API');
        if (attempt < attempts - 1) await sleep(600 * (attempt + 1));
        continue;
      }
      return out.trim();
    } catch (err) {
      if (err.fatal) throw err;
      lastErr = err;
      if (attempt < attempts - 1) {
        await sleep(Math.min(600 * 2 ** attempt, 8000));
      }
    }
  }
  throw lastErr ?? new Error('API request failed');
}

// ─── REPLY CHUNKING ──────────────────────────────────────────────────────────
function chunkText(text, limit = MAX_DISCORD_LEN) {
  if (text.length <= limit) return [text];
  const chunks = [];
  let rest = text;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf('\n', limit);
    if (cut < limit * 0.5) cut = rest.lastIndexOf(' ', limit);
    if (cut < limit * 0.5) cut = limit;
    chunks.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

// ─── TEMPER: send (or edit) chunks into an interaction or message ────────────
async function deliver(interaction, text) {
  const parts = chunkText(text, MAX_DISCORD_LEN);
  await interaction.editReply(parts[0]);
  for (let i = 1; i < parts.length; i++) {
    await interaction.followUp({ content: parts[i] });
  }
}

async function handleUserText({ key, userId, text, interaction }) {
  const wait = checkCooldown(userId);
  if (wait > 0) {
    return interaction.editReply(`⏳ รอ ${(wait / 1000).toFixed(1)} วิ ก่อนส่งถัดไป`);
  }

  return withLock(key, async () => {
    try {
      const payload = buildPayload(key, text);
      const reply = await chatCompletion(payload);
      pushMessage(key, 'user', text);
      pushMessage(key, 'assistant', reply);
      await deliver(interaction, reply);
    } catch (err) {
      console.error(`[api] ${err?.message ?? err}`);
      const msg =
        err?.fatal
          ? `❌ API ปฏิเสธคำขอ: ${err.message}`
          : `❌ ต่อ API ไม่สำเร็จ (${err?.message ?? 'unknown'}). ลองใหม่อีกครั้ง`;
      await interaction.editReply(msg).catch(() => {});
    }
  });
}

// ─── DISCORD CLIENT ──────────────────────────────────────────────────────────
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.DirectMessages,
  ],
  partials: [Partials.Channel, Partials.Message],
});

// Slash commands
const commandDefs = [
  new SlashCommandBuilder()
    .setName('chat')
    .setDescription('คุยกับบอท (จำบริบทในช่องนี้)')
    .addStringOption((o) =>
      o.setName('message').setDescription('ข้อความที่อยากส่ง').setRequired(true).setMaxLength(4000),
    )
    .toJSON(),
  new SlashCommandBuilder()
    .setName('reset')
    .setDescription('ล้างประวัติการคุยในช่องนี้')
    .toJSON(),
  new SlashCommandBuilder()
    .setName('stats')
    .setDescription('ดูสถานะบอทและจำนวนเทิร์นที่จำไว้ในช่องนี้')
    .toJSON(),
].map((c) => (typeof c.toJSON === 'function' ? c.toJSON() : c));

client.once(Events.ClientReady, async (c) => {
  console.log(`[bot] online as ${c.user.tag} (${c.user.id})`);
  try {
    const rest = new REST({ version: '10' }).setToken(CFG.token);
    const body = commandDefs.map((c) => (c.toJSON ? c.toJSON() : c));
    if (CFG.guildId) {
      await rest.put(Routes.applicationGuildCommands(c.user.id, CFG.guildId), { body });
      console.log(`[bot] registered ${body.length} guild commands in ${CFG.guildId}`);
    } else {
      await rest.put(Routes.applicationCommands(c.user.id), { body });
      console.log(`[bot] registered ${body.length} global commands (propagation can take up to 1h)`);
    }
  } catch (err) {
    console.error(`[bot] command registration failed: ${err?.message ?? err}`);
  }
});

client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.isChatInputCommand()) return;
  const key = interaction.channelId ?? `dm:${interaction.user.id}`;

  if (interaction.commandName === 'chat') {
    const text = interaction.options.getString('message', true);
    await interaction.deferReply();
    await handleUserText({ key, userId: interaction.user.id, text, interaction });
    return;
  }

  if (interaction.commandName === 'reset') {
    resetSession(key);
    await interaction.reply({ content: '🧹 ล้างประวัติในช่องนี้แล้ว', ephemeral: true });
    return;
  }

  if (interaction.commandName === 'stats') {
    const s = sessions.get(key);
    const turns = s ? Math.floor(s.messages.length / 2) : 0;
    await interaction.reply({
      content: [
        `โมเดล: \`${CFG.model}\``,
        `API: \`${CFG.apiBase}\``,
        `เทิร์นที่จำไว้ในช่องนี้: **${turns}** / ${CFG.historyTurns}`,
        `คูลดาวน์: ${CFG.cooldownMs} ms · ไทม์เอาต์: ${CFG.requestTimeoutMs} ms`,
      ].join('\n'),
      ephemeral: true,
    });
    return;
  }
});

// Plain message path: @mention in a guild channel, or any DM
client.on(Events.MessageCreate, async (message) => {
  if (message.author.bot) return;

  const isDM = !message.guild;
  const mentioned = client.user && message.mentions.has(client.user, { ignoreEveryone: true, ignoreRoles: true });
  if (!isDM && !mentioned) return;

  const text = message.content
    .replace(new RegExp(`<@!?${client.user.id}>`, 'g'), '')
    .trim();
  if (!text) {
    await message.reply('พูดอะไรหน่อยสิ').catch(() => {});
    return;
  }

  const key = isDM ? `dm:${message.author.id}` : message.channelId;
  const placeholder = await message.reply('…กำลังคิด');
  const payload = buildPayload(key, text);

  try {
    const wait = checkCooldown(message.author.id);
    if (wait > 0) {
      return placeholder.edit(`⏳ รอ ${(wait / 1000).toFixed(1)} วิ ก่อนส่งถัดไป`);
    }

    const reply = await withLock(key, async () => {
      const r = await chatCompletion(payload);
      pushMessage(key, 'user', text);
      pushMessage(key, 'assistant', r);
      return r;
    });

    const parts = chunkText(reply, MAX_DISCORD_LEN);
    await placeholder.edit(parts[0]);
    for (let i = 1; i < parts.length; i++) {
      await message.channel.send(parts[i]);
    }
  } catch (err) {
    console.error(`[api] ${err?.message ?? err}`);
    await placeholder
      .edit(err?.fatal ? `❌ API ปฏิเสธคำขอ: ${err.message}` : `❌ ต่อ API ไม่สำเร็จ (${err?.message ?? 'unknown'})`)
      .catch(() => {});
  }
});

// ─── SHUTDOWN ────────────────────────────────────────────────────────────────
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    console.log(`[bot] ${sig} — shutting down`);
    await client.destroy().catch(() => {});
    process.exit(0);
  });
}

process.on('unhandledRejection', (err) => {
  console.error(`[unhandledRejection] ${err?.stack ?? err}`);
});

await client.login(CFG.token);

function fail(msg) {
  console.error(`[config] ${msg}`);
  process.exit(1);
}
