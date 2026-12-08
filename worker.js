// stems front desk - Cloudflare Worker
//
// Telegram webhook -> this Worker.
//   /start, /help, /model, "not audio", "too big" -> answered here, one Telegram call.
//   a plain text message -> answered by Workers AI (Gemma), last few turns kept in KV
//   a song, no saved choice -> model picker (inline buttons, one per line); the tap starts the run
//   a song, saved choice    -> starts at once with the saved model
//
// Secrets: TELEGRAM_BOT_TOKEN, HOOK_SECRET, GITHUB_TOKEN
// Bindings: STATE (KV), AI (Workers AI)
// Vars:    REPO, WORKFLOW, OWNER_CHAT_ID
// KV:      STATE - pending songs (24 h) and the saved model choice

const START = `أهلاً.
ابعتلي ملف الأغنية MP3 أو M4A لحد ٢٠ ميجا وأنا أبعتلك المسارات اللي تختارها.
وتقدر تكلمني في أي وقت وأنا أرد عليك.

اختار الموديل من القائمة وكل واحد مكتوب جنبه وقته لأغنية ٤ دقايق.

الأوامر
/start بدء البوت
/change_model تغيير الموديل
/help المساعدة`;

const HELP = `إزاي تستعملني.

ابعت الأغنية كملف صوت MP3 أو M4A والحد الأقصى ٢٠ ميجا.
أول ما توصل برد عليك إنها وصلت.
بعدها تختار الموديل من القائمة وكل واحد مكتوب جنبه وقته.
عايز تغيّر الموديل اكتب /change_model واختار من القائمة من غير ما تبعت الأغنية تاني.
مش لازم تسيب التطبيق مفتوح والملفات هتوصلك عادي.
ولو عايز تسألني في أي حاجة اكتبلي عادي وأنا أرد عليك.`;

const NOT_AUDIO = "ابعتلي الأغنية كملف صوت MP3 أو M4A وأنا أفصلك الصوت عن الموسيقى.";
const TOO_BIG = "الملف أكبر من ٢٠ ميجا وتلجرام مش بيسمحلي أسحبه. ابعته MP3 أو M4A.";
const FAILED = "البوت مش شغال دلوقتي فيه مشكلة في حساب جيتهب. مش هقدر أفصلك أغاني لحد ما تتحل.";
const PICK = "وصلت الأغنية. اختار الموديل.";
const PICK_DEFAULT = "اختار الموديل اللي هستخدمه من دلوقتي. هفتكره ومش هسألك تاني. تقدر تغيّره بـ /change_model.";
const SAVED = "تمام. هستخدم ";
const STALE = "الأغنية دي بقت قديمة عندي. ابعتها تاني.";

const MAX_DOWNLOAD = 20 * 1024 * 1024;

const MODELS = [
  // the real model name first, then what comes out, then the time measured on his
  // runner for a 4-minute song. Plain words only: no separators, no symbols.
  { code: "f", name: "htdemucs", label: "htdemucs أسرع دقيقتين" },
  { code: "s", name: "htdemucs_6s", label: "htdemucs_6s ست مسارات دقيقتين" },
  { code: "d", name: "htdemucs 4", label: "htdemucs أربع مسارات دقيقتين" },
  { code: "k", name: "Kim Vocal 2", label: "Kim Vocal 2 صوت نضيف ٥ دقايق" },
  { code: "m", name: "htdemucs_ft", label: "htdemucs_ft متوازن سبع دقايق" },
  { code: "e", name: "htdemucs_ft 4", label: "htdemucs_ft أربع مسارات سبع دقايق" },
  { code: "q", name: "BS-Roformer", label: "BS-Roformer أقوى صوت ١٦ دقيقة" },
  { code: "w", name: "BS-Roformer SW", label: "BS-Roformer SW ست مسارات أعلى جودة ٣٦ دقيقة" },
];
const DEFAULT = "m";

// ---- chat: a plain text message is answered by Workers AI, no song involved
const CHAT_MODEL = "@cf/google/gemma-4-26b-a4b-it";
const CHAT_TURNS = 6;
const CHAT_SYSTEM = `انت المساعد الذكي اللي جوه بوت تليجرام بتاع محمد، وبترد على محمد نفسه. بترد بالعربي المصري البسيط، بكلام هادي وقصير، من غير إيموجي ولا رموز ولا ماركداون ولا قوايم ولا عناوين.
ردودك في حدود تلات جمل، وجاوب على أي سؤال يتسأل لك عادي.
البوت ده بيفصل الصوت عن الموسيقى في الأغاني: بيشتغل على ملف MP3 أو M4A لحد ٢٠ ميجا، وبعدها بيختار الموديل من القايمة. لو السؤال عن البوت قوله الكلام ده.
ولو السؤال عام جاوب عادي، ولو مش متأكد من معلومة قول إنك مش متأكد بدل ما تألف.`;
const CHAT_DOWN = "مش قادر أرد دلوقتي. جرب تاني بعد شوية.";

function cleanAnswer(t) {
  return String(t || "")
    .replace(/\r/g, "")
    .replace(/^[ \t]*[#*>]+[ \t]*/gm, "")
    .replace(/\*\*/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, 3500);
}

async function chatReply(env, chatId, text) {
  const key = "h:" + chatId;
  let history = [];
  try {
    const saved = await env.STATE.get(key, "json");
    if (Array.isArray(saved)) history = saved;
  } catch (e) {
    console.log("chat history read failed", String(e));
  }
  const turn = { role: "user", content: text.slice(0, 1500) };
  let answer = "";
  try {
    const out = await env.AI.run(CHAT_MODEL, {
      messages: [{ role: "system", content: CHAT_SYSTEM }, ...history.slice(-CHAT_TURNS), turn],
      max_tokens: 400,
      temperature: 0.6,
      chat_template_kwargs: { enable_thinking: false },
    });
    const pick = out && (out.response || (out.choices && out.choices[0] && out.choices[0].message && out.choices[0].message.content));
    answer = cleanAnswer(pick);
  } catch (e) {
    console.log("ai failed", String(e));
  }
  if (!answer) {
    await say(env, chatId, CHAT_DOWN);
    return;
  }
  try {
    await env.STATE.put(key, JSON.stringify([...history, turn, { role: "assistant", content: answer }].slice(-CHAT_TURNS)), { expirationTtl: 604800 });
  } catch (e) {
    console.log("chat history write failed", String(e));
  }
  await say(env, chatId, answer);
}

async function tg(env, method, payload) {
  const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!r.ok) console.log(method, "failed", r.status, await r.text());
  return r.ok;
}

async function say(env, chatId, text, markup) {
  const payload = { chat_id: chatId, text };
  if (markup) payload.reply_markup = markup;
  return tg(env, "sendMessage", payload);
}

async function dispatch(env, inputs) {
  const url = `https://api.github.com/repos/${env.REPO}/actions/workflows/${env.WORKFLOW}/dispatches`;
  const r = await fetch(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${env.GITHUB_TOKEN}`,
      accept: "application/vnd.github+json",
      "content-type": "application/json",
      "user-agent": "stems-worker",
    },
    body: JSON.stringify({ ref: "main", inputs }),
  });
  if (!r.ok) console.log("dispatch failed", r.status, await r.text());
  return r.ok;
}

async function getPref(env) {
  try {
    const v = await env.STATE.get("pref");
    return MODELS.find((x) => x.code === v) ? v : null;
  } catch (e) {
    return null;
  }
}

function keyboard(prefix, key, marked) {
  return {
    inline_keyboard: MODELS.map((x) => [
      { text: x.label + (x.code === marked ? " الافتراضي" : ""), callback_data: prefix + ":" + x.code + (key ? ":" + key : "") },
    ]),
  };
}

async function startSong(env, chatId, rec, code) {
  const model = MODELS.find((x) => x.code === code);
  await say(env, chatId, "بدأت بـ " + model.name + ". هبعتلك الملفات أول ما تخلص.");
  const inputs = {
    chat_id: String(chatId),
    update_id: String(Date.now()),
    file_id: String(rec.file_id),
    file_size: String(rec.file_size || 0),
    mime: String(rec.mime || "audio/mpeg"),
    text: "model:" + code,
  };
  const ok = await dispatch(env, inputs);
  if (!ok) await say(env, chatId, FAILED);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method !== "POST") return new Response("stems front desk ok", { status: 200 });
    if (url.pathname !== "/telegram") return new Response("no", { status: 404 });

    if (env.HOOK_SECRET && request.headers.get("x-telegram-bot-api-secret-token") !== env.HOOK_SECRET) {
      return new Response("no", { status: 403 });
    }

    let update;
    try {
      update = await request.json();
    } catch (e) {
      return new Response("ok", { status: 200 });
    }

    // ---- a button was tapped
    const cq = update.callback_query;
    if (cq) {
      const chatId = String((cq.message && cq.message.chat && cq.message.chat.id) || "");
      const fromId = String((cq.from && cq.from.id) || "");
      if (chatId !== String(env.OWNER_CHAT_ID) || fromId !== String(env.OWNER_CHAT_ID)) {
        return new Response("ok", { status: 200 });
      }
      const t0 = Date.now();
      const data = String(cq.data || "");
      const m = /^m:([fmqswdekxb]):([0-9a-f]{8,24})$/.exec(data);
      const s = /^s:([fmqswdekxb])$/.exec(data);
      await tg(env, "answerCallbackQuery", { callback_query_id: cq.id, text: "تمام" });
      ctx.waitUntil((async () => {
        if (s) {
          await env.STATE.put("pref", s[1]);
          await say(env, chatId, SAVED + MODELS.find((x) => x.code === s[1]).name + " من دلوقتي.");
          return;
        }
        if (!m) return;
        let rec = null;
        try {
          rec = await env.STATE.get("f:" + m[2], "json");
        } catch (e) {
          console.log("state read failed", String(e));
        }
        if (!rec || !rec.file_id) {
          await say(env, chatId, STALE);
          return;
        }
        await env.STATE.put("pref", m[1]);
        await startSong(env, chatId, rec, m[1]);
      })());
      return new Response("ok", { status: 200, headers: { "x-stems-ms": String(Date.now() - t0) } });
    }

    const msg = update.message;
    if (!msg || !msg.chat) return new Response("ok", { status: 200 });
    const chatId = msg.chat.id;
    if (String(chatId) !== String(env.OWNER_CHAT_ID)) return new Response("ok", { status: 200 });

    const t0 = Date.now();
    const text = (msg.text || "").trim().toLowerCase();
    const reply = async (t, markup) => {
      const sent = await say(env, chatId, t, markup);
      return new Response("ok", { status: 200, headers: { "x-stems-ms": String(Date.now() - t0), "x-stems-sent": String(sent) } });
    };

    if (text.startsWith("/start")) return reply(START);
    if (text.startsWith("/help")) return reply(HELP);
    if (text.startsWith("/change_model") || text.startsWith("/model")) {
      const pref = (await getPref(env)) || DEFAULT;
      return reply(PICK_DEFAULT, keyboard("s", null, pref));
    }

    let audio = msg.audio || msg.voice || msg.document;
    if (msg.document && !String(msg.document.mime_type || "").startsWith("audio/")) audio = null;

    // ---- plain text with nothing attached: answer as an assistant
    const raw = (msg.text || "").trim();
    if (!audio && raw) {
      ctx.waitUntil((async () => {
        await tg(env, "sendChatAction", { chat_id: chatId, action: "typing" });
        await chatReply(env, chatId, raw);
      })());
      return new Response("ok", { status: 200, headers: { "x-stems-ms": String(Date.now() - t0), "x-stems-chat": "1" } });
    }

    if (!audio || !audio.file_id) return reply(NOT_AUDIO);
    if (Number(audio.file_size || 0) > MAX_DOWNLOAD) return reply(TOO_BIG);

    const rec = {
      file_id: String(audio.file_id),
      file_size: Number(audio.file_size || 0),
      mime: String(audio.mime_type || "audio/mpeg"),
    };
    const pref = await getPref(env);
    if (pref) {
      ctx.waitUntil(startSong(env, chatId, rec, pref));
      return new Response("ok", { status: 200, headers: { "x-stems-ms": String(Date.now() - t0), "x-stems-queued": "1" } });
    }
    const key = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
    try {
      await env.STATE.put("f:" + key, JSON.stringify(rec), { expirationTtl: 86400 });
    } catch (e) {
      console.log("state write failed", String(e));
    }
    return reply(PICK, keyboard("m", key, DEFAULT));
  },
};
