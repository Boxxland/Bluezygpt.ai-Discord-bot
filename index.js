require("dotenv").config();
const {
  Client,
  GatewayIntentBits,
  MessageFlags,
} = require("discord.js");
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

const history = new Map(); // ความจำแยกตามห้อง

async function askAI(channelId, text) {
  const msgs = history.get(channelId) || [];
  msgs.push({ role: "user", content: text });

  const res = await ai.chat.completions.create({
    model: "bluezygpt-free",
    messages: [
      {
        role: "system",
        content: "คุณคือ I Ai บอทผู้ช่วยในดิสคอร์ด ตอบสั้น กระชับ เป็นกันเอง",
      },
      ...msgs.slice(-10),
    ],
    stream: false,
  });

  const reply = res.choices[0]?.message?.content || "ขออภัย เกิดข้อผิดพลาด";
  msgs.push({ role: "assistant", content: reply });
  history.set(channelId, msgs.slice(-10));
  return reply;
}

client.once("ready", async () => {
  await client.application.commands.set([
    {
      name: "ask",
      description: "ถาม I Ai",
      options: [
        {
          name: "question",
          description: "คำถามของคุณ",
          type: 3,
          required: true,
        },
      ],
    },
    {
      name: "clear",
      description: "ล้างความจำของ I Ai ในห้องนี้",
    },
  ]);
  console.log(`✅ ${client.user.tag} online`);
});

// แท็กบอท
client.on("messageCreate", async (m) => {
  if (m.author.bot || !m.mentions.has(client.user)) return;
  const text = m.content.replace(/<@!?\d+>/g, "").trim();
  if (!text) return m.reply("ว่าไง? ถามได้เลย 😄");

  await m.channel.sendTyping();
  try {
    const reply = await askAI(m.channel.id, text);
    await m.reply(reply.slice(0, 2000));
  } catch (e) {
    console.error(e);
    m.reply("❌ AI ใช้งานไม่ได้ชั่วคราว");
  }
});

// Slash commands
client.on("interactionCreate", async (i) => {
  if (!i.isChatInputCommand()) return;

  if (i.commandName === "ask") {
    const q = i.options.getString("question");
    await i.deferReply();
    try {
      const reply = await askAI(i.channelId, q);
      await i.editReply(reply.slice(0, 2000));
    } catch (e) {
      console.error(e);
      await i.editReply("❌ AI ใช้งานไม่ได้ชั่วคราว");
    }
  }

  if (i.commandName === "clear") {
    history.delete(i.channelId);
    await i.reply({
      content: "🧹 ล้างความจำห้องนี้แล้ว",
      flags: MessageFlags.Ephemeral,
    });
  }
});

client.login(process.env.DISCORD_TOKEN);
