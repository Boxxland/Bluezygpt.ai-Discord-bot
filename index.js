require("dotenv").config();
const { Client, Events, GatewayIntentBits, MessageFlags } = require("discord.js");
const OpenAI = require("openai");

const ai = new OpenAI({
  baseURL: "https://bluezygpt.space/api/v1",
  apiKey: process.env.BLUEZYGPT_API_KEY,
});

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
});

const history = new Map();

async function askAI(channelId, text) {
  const msgs = [...(history.get(channelId) || []), { role: "user", content: text }];

  const res = await ai.chat.completions.create({
    model: "bluezygpt-free",
    messages: msgs.slice(-9),
    stream: false,
  });

  const reply = res.choices?.[0]?.message?.content;
  if (!reply) return "ไม่ได้รับคำตอบจาก AI";

  history.set(channelId, [...msgs, { role: "assistant", content: reply }].slice(-10));
  return reply;
}

function errorText(e) {
  console.error("AI error:", e.status, e.message);
  return `❌ AI ใช้งานไม่ได้${e.status ? ` (${e.status})` : ""}`;
}

client.once(Events.ClientReady, async () => {
  try {
    await client.application.commands.set([
      {
        name: "ask",
        description: "ถาม I Ai",
        options: [{ name: "question", description: "คำถามของคุณ", type: 3, required: true }],
      },
      { name: "clear", description: "ล้างความจำของ I Ai ในห้องนี้" },
    ]);
    console.log(`✅ ${client.user.tag} online`);
  } catch (e) {
    console.error("ลงทะเบียนคำสั่งไม่สำเร็จ:", e);
  }
});

client.on(Events.MessageCreate, async (m) => {
  if (m
