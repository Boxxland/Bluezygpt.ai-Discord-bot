require("dotenv").config();
const {
  Client, Events, GatewayIntentBits, Partials, EmbedBuilder, AttachmentBuilder,
} = require("discord.js");
const OpenAI = require("openai");

const MODEL = "anthropic/claude-haiku-5.5";
const IMAGE_MODEL = "bytedance/seedream-5.0-flash";
const CREATE = /^(สร้างภาพ|สร้างรูป|วาดภาพ|วาดรูป)\s*/;
const EDIT = /^(แก้ไขภาพ|แก้ไขรูป|แก้ภาพ|แก้รูป)\s*/;

const ai = new OpenAI({
  baseURL: "https://api.cantrustai.xyz/v1",
  apiKey: process.env.CANTRUST_KEY,
});

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.DirectMessages,
    GatewayIntentBits.MessageContent,
  ],
  partials: [Partials.Channel], // จำเป็นสำหรับ DM
});

const history = new Map();

async function askAI(channelId, text, imageUrl) {
  const msgs = [...(history.get(channelId) || []), { role: "user", content: text }];
  const send = msgs.slice(-9);
  if (imageUrl) {
    send[send.length - 1] = {
      role: "user",
      content: [
        { type: "text", text },
        { type: "image_url", image_url: { url: imageUrl } },
      ],
    };
  }
  const res = await ai.chat.completions.create({ model: MODEL, messages: send });
  const reply = res.choices?.[0]?.message?.content?.trim();
  if (!reply) return "ไม่ได้รับคำตอบจาก AI";
  history.set(channelId, [...msgs, { role: "assistant", content: reply }].slice(-10));
  return reply;
}

const box = (text, color = 0x5865f2) =>
  new EmbedBuilder().setColor(color).setDescription(text);

const toEmbeds = (text) => text.match(/[\s\S]{1,4000}/g).map((part) => box(part));

function errorBox(e) {
  console.error("AI error:", e.status, e.message);
  return box(`❌ ใช้งานไม่ได้${e.status ? ` (${e.status})` : ""}`, 0xed4245);
}

// สร้างรูปใหม่ หรือแก้รูปถ้ามี source
async function makeImage(prompt, source) {
  let res;
  if (source) {
    const data = Buffer.from(await (await fetch(source.url)).arrayBuffer());
    const image = await OpenAI.toFile(data, source.name, { type: source.contentType });
    res = await ai.images.edit({ model: IMAGE_MODEL, image, prompt });
  } else {
    res = await ai.images.generate({ model: IMAGE_MODEL, prompt });
  }

  const img = res.data?.[0];
  if (img?.url) return { embeds: [box("🎨 เสร็จแล้ว").setImage(img.url)] };
  if (img?.b64_json) {
    const file = new AttachmentBuilder(Buffer.from(img.b64_json, "base64"), { name: "image.png" });
    return { files: [file] };
  }
  return { embeds: [box("ไม่ได้รับรูปจาก API", 0xed4245)] };
}

const textOption = (name, description) => [{ name, description, type: 3, required: true }];

client.once(Events.ClientReady, async () => {
  try {
    await client.application.commands.set([
      { name: "ask", description: "ถาม I Ai", options: textOption("question", "คำถามของคุณ") },
      { name: "imagine", description: "สร้างรูป", options: textOption("prompt", "อยากได้รูปอะไร") },
      { name: "clear", description: "ล้างความจำในห้องนี้" },
      { name: "help", description: "วิธีใช้ I Ai" },
    ]);
    console.log(`✅ ${client.user.tag} online`);
  } catch (e) {
    console.error(e);
  }
});

client.on(Events.MessageCreate, async (m) => {
  if (m.author.bot) return;
  if (m.guild && !m.mentions.users.has(client.user.id)) return;

  const img = m.attachments.find((a) => a.contentType?.startsWith("image/"));
  const text = m.content.replace(/<@!?\d+>/g, "").trim();
  let typing;

  try {
    if (!text && !img) return await m.reply({ embeds: [box("👋 ว่าไง? ถามได้เลย")] });
    await m.channel.sendTyping();
    typing = setInterval(() => m.channel.sendTyping().catch(() => {}), 8000);

    if (EDIT.test(text)) {
      const prompt = text.replace(EDIT, "");
      if (!img || !prompt) return await m.reply("แนบรูป แล้วบอกว่าจะแก้อะไร เช่น `แก้ไขภาพ ทำเป็นสีขาวดำ`");
      return await m.reply(await makeImage(prompt, img));
    }
    if (CREATE.test(text)) {
      const prompt = text.replace(CREATE, "");
      if (!prompt) return await m.reply("บอกด้วยว่าอยากได้รูปอะไร เช่น `สร้างภาพ แมวอวกาศ`");
      return await m.reply(await makeImage(prompt));
    }

    const embeds = toEmbeds(await askAI(m.channelId, text || "ช่วยอธิบายรูปนี้", img?.url));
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
      const embeds = toEmbeds(await askAI(i.channelId, i.options.getString("question")));
      await i.editReply({ embeds: [embeds[0]] });
      for (const embed of embeds.slice(1)) await i.followUp({ embeds: [embed] });
    } else if (i.commandName === "imagine") {
      await i.deferReply();
      await i.editReply(await makeImage(i.options.getString("prompt")));
    } else if (i.commandName === "clear") {
      history.delete(i.channelId);
      await i.reply({ embeds: [box("🧹 ล้างความจำแล้ว", 0x57f287)] });
    } else if (i.commandName === "help") {
      await i.reply({
        embeds: [box("💬 DM คุยได้เลย ในเซิร์ฟให้แท็กบอท\n🎨 `สร้างภาพ ...` หรือ `/imagine`\n🖌️ แนบรูป + `แก้ไขภาพ ...`\n🧹 `/clear`\n\nข้อความและรูปจะถูกส่งให้ผู้ให้บริการ AI ภายนอก ห้ามส่งข้อมูลส่วนตัว")],
      });
    }
  } catch (e) {
    const embed = errorBox(e);
    if (i.deferred) await i.editReply({ embeds: [embed] }).catch(() => {});
  }
});

client.login(process.env.DISCORD_TOKEN);
