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
  const msgs = history.get(channelId) || [];
  msgs.push({ role: "user", content: text });

  const res = await ai.chat.completions.create({
    model: "bluezygpt-free",
    messages: [
      { role: "system", content: "คุณคือ I Ai บอทผู้ช่วยในดิสคอร์ด ตอบสั้น กระชับ เป็นกันเอง" },
      ...msgs.slice(-10),
    ],
    stream: false,
  });

  const reply = res.choices?.[0]?.message?.content || "ขออภัย เกิดข้อผิดพลาด";
  msgs.push({ role: "assistant", content: reply });
  history.set(channelId, msgs.slice(-10));
  return reply;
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
  if (m.author.bot || !m.mentions.users.has(client.user.id)) return;
  const text = m.content.replace(/<@!?\d+>/g, "").trim();

  try {
    if (!text) return await m.reply("ว่าไง? ถามได้เลย 😄");
    await m.channel.sendTyping();
    const reply = await askAI(m.channelId, text);
    await m.reply(reply.slice(0, 2000));
  } catch (e) {
    console.error(e);
    await m.reply("❌ AI ใช้งานไม่ได้ชั่วคราว").catch(() => {});
  }
});

client.on(Events.InteractionCreate, async (i) => {
  if (!i.isChatInputCommand()) return;

  try {
    if (i.commandName === "ask") {
      await i.deferReply();
      const reply = await askAI(i.channelId, i.options.getString("question"));
      await i.editReply(reply.slice(0, 2000));
    } else if (i.commandName === "clear") {
      history.delete(i.channelId);
      await i.reply({ content: "🧹 ล้างความจำแล้ว", flags: MessageFlags.Ephemeral });
    }
  } catch (e) {
    console.error(e);
    if (i.deferred) await i.editReply("❌ AI ใช้งานไม่ได้ชั่วคราว").catch(() => {});
  }
});

client.login(process.env.DISCORD_TOKEN);
