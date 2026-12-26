require("dotenv").config();
const { Client, Events, GatewayIntentBits, EmbedBuilder } = require("discord.js");
const OpenAI = require("openai");

const MODEL = "anthropic/claude-haiku-5.5";

const ai = new OpenAI({
  baseURL: "https://api.cantrustai.xyz/v1",
  apiKey: process.env.CANTRUST_KEY,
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
    model: MODEL,
    messages: msgs.slice(-9),
  });
  const reply = res.choices?.[0]?.message?.content?.trim();
  if (!reply) return "ไม่ได้รับคำตอบจาก AI";
  history.set(channelId, [...msgs, { role: "assistant", content: reply }].slice(-10));
  return reply;
}

const box = (text, color = 0x5865f2) =>
  new EmbedBuilder().setColor(color).setDescription(text);

function toEmbeds(text, user) {
  const parts = text.match(/[\s\S]{1,4000}/g);
  return parts.map((part, n) =>
    box(part)
      .setFooter({
        text: `ถามโดย ${user.username} • ${n + 1}/${parts.length}`,
        iconURL: user.displayAvatarURL(),
      })
      .setTimestamp()
  );
}

function errorBox(e) {
  console.error("AI error:", e.status, e.message);
  return box(`❌ AI ใช้งานไม่ได้${e.status ? ` (${e.status})` : ""}`, 0xed4245);
}

client.once(Events.ClientReady, async () => {
  try {
    await client.application.commands.set([
      {
        name: "ask",
        description: "ถาม I Ai",
        options: [{ name: "question", description: "คำถามของคุณ", type: 3, required: true }],
      },
      { name: "clear", description: "ล้างความจำในห้องนี้" },
      { name: "help", description: "วิธีใช้ I Ai" },
    ]);
    console.log(`✅ ${client.user.tag} online`);
  } catch (e) {
    console.error(e);
  }
});

client.on(Events.MessageCreate, async (m) => {
  if (m.author.bot || !m.mentions.users.has(client.user.id)) return;
  const text = m.content.replace(/<@!?\d+>/g, "").trim();
  let typing;

  try {
    if (!text) return await m.reply({ embeds: [box("👋 ว่าไง? ถามได้เลย")] });
    await m.channel.sendTyping();
    typing = setInterval(() => m.channel.sendTyping().catch(() => {}), 8000);

    const embeds = toEmbeds(await askAI(m.channelId, text), m.author);
    await m.reply({ embeds: [embeds[0]] });
    for (const embed of embeds.slice(1)) await m.channel.send({ embeds: [embed] });
  } catch (e) {
    await m.reply({ embeds: [errorBox(e)] }).catch(() => {});
  } finally {
    clearInterval(typing);
  }
});

client.on(Events.InteractionCreate, async (i) => {
  if (!i.isChatInputCommand()) return;

  try {
    if (i.commandName === "ask") {
      await i.deferReply();
      const q = i.options.getString("question");
      const embeds = toEmbeds(await askAI(i.channelId, q), i.user);
      await i.editReply({ embeds: [embeds[0]] });
      for (const embed of embeds.slice(1)) await i.followUp({ embeds: [embed] });
    } else if (i.commandName === "clear") {
      history.delete(i.channelId);
      await i.reply({ embeds: [box("🧹 ล้างความจำแล้ว", 0x57f287)] });
    } else if (i.commandName === "help") {
      await i.reply({
        embeds: [
          box("💬 แท็กบอทเพื่อคุย\n`/ask` ถามคำถาม\n`/clear` ล้างความจำ\n\nคำตอบมาจาก AI ข้อความจะถูกส่งไปยังผู้ให้บริการภายนอก ห้ามส่งข้อมูลส่วนตัว"),
        ],
      });
    }
  } catch (e) {
    const embed = errorBox(e);
    if (i.deferred) await i.editReply({ embeds: [embed] }).catch(() => {});
  }
});

client.login(process.env.DISCORD_TOKEN);
