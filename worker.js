// stems front desk - Cloudflare Worker
//
// Telegram webhook -> this Worker.
//   /start, /help, /model, "not audio", "too big" -> answered here, one Telegram call.
//   a song, no saved choice -> model picker (inline buttons, one per line); the tap starts the run
//   a song, saved choice    -> starts at once with the saved model
//
// Secrets: TELEGRAM_BOT_TOKEN, HOOK_SECRET, GITHUB_TOKEN
// Vars:    REPO, WORKFLOW, OWNER_CHAT_ID
// KV:      STATE - pending songs (24 h) and the saved model choice

const START = `أهلاً 👋
ابعتلي ملف الأغنية MP3 أو M4A، لحد ٢٠ ميجا، وأنا أبعتلك ملفين: الصوت لوحده، والموسيقى لوحدها.

الوقت لأغنية ٤ دقايق:
الأسرع: حوالي ٣ دقايق.
المتوازن: حوالي ٨ دقايق. ده الافتراضي.
الأقوى: من ٢٠ لـ ٤٠ دقيقة.
الست مسارات: حوالي دقيقتين، وفيه نسخة أعلى جودة بتاخد وقت طويل أوي.

الأوامر:
/start بدء البوت
/change_model تغيير نموذج عزل الموسيقى
/help المساعدة`;

const HELP = `إزاي تستعملني:
١. ابعت الأغنية كملف صوت MP3 أو M4A. الحد الأقصى ٢٠ ميجا، لأن تلجرام مش بيسمحلي أسحب أكبر من كده.
٢. أول ما توصل، هبدأ بالموديل اللي اخترته آخر مرة، وأقولك اسمه. أول مرة هسألك تختار.
٣. الأوقات لأغنية ٤ دقايق: الأسرع حوالي ٣ دقايق، المتوازن حوالي ٨، والأقوى من ٢٠ لـ ٤٠ دقيقة.
٤. عايز تغيّر الموديل؟ اكتب /change_model وادوس على اللي تحبه. من غير ما تبعت الأغنية تاني.
٥. لما أخلص هبعتلك ملفين، ورسالة فيها اسم الموديل والمدة الفعلية.

مش لازم تسيب التطبيق مفتوح، الملفات هتوصلك عادي.

الأوامر:
/start بدء البوت
/change_model تغيير نموذج عزل الموسيقى
/help المساعدة`;

const NOT_AUDIO = "ابعتلي الأغنية كملف صوت (MP3 أو M4A) وأنا أفصلك الصوت عن الموسيقى.";
const TOO_BIG = "الملف أكبر من ٢٠ ميجا، وتلجرام مش بيسمحلي أسحبه. ابعته MP3 أو M4A.";
const FAILED = "البوت مش شغال دلوقتي، فيه مشكلة في حساب جيتهب بتاعك. مش هقدر أفصلك أغاني لحد ما تتحل، وهتوصلك رسالة مني فيها التفاصيل.";
const PICK = "وصلت الأغنية. اختار الموديل:";
const PICK_DEFAULT = "اختار الموديل اللي هستخدمه من دلوقتي. هفتكره، ومش هسألك تاني. تقدر تغيّره بـ /model.";
const SAVED = "تمام. هستخدم ";
const STALE = "الأغنية دي بقت قديمة عندي. ابعتها تاني.";

const MAX_DOWNLOAD = 20 * 1024 * 1024;

const MODELS = [
  // every line carries the real model name, what it gives, and the measured time on
  // his runner (4-CPU GitHub runner, 4-minute song). Times are measured, never guessed.
  { code: "f", name: "htdemucs", label: "htdemucs · أسرع · صوت + موسيقى · ~٢ دقيقة" },
  { code: "s", name: "htdemucs_6s", label: "htdemucs_6s · ست مسارات · ~دقيقتين" },
  { code: "d", name: "htdemucs 4", label: "htdemucs · أربع مسارات · سريع · ~٢ دقيقة" },
  { code: "m", name: "htdemucs_ft", label: "htdemucs_ft · متوازن · صوت + موسيقى · ~٧ دقايق" },
  { code: "e", name: "htdemucs_ft 4", label: "htdemucs_ft · أربع مسارات · أنضف · ~٧ دقايق" },
  { code: "q", name: "BS-Roformer", label: "BS-Roformer · أقوى صوت · صوت + موسيقى · ~١٦ دقيقة" },
  { code: "w", name: "BS-Roformer SW", label: "BS-Roformer SW · ست مسارات · أعلى جودة · بطيء جدًا، وقته بيتقاس" },
];
const DEFAULT = "m";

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
      { text: x.label + (x.code === marked ? " (الافتراضي)" : ""), callback_data: prefix + ":" + x.code + (key ? ":" + key : "") },
    ]),
  };
}

async function startSong(env, chatId, rec, code) {
  const model = MODELS.find((x) => x.code === code);
  await say(env, chatId, "بدأت بالموديل " + model.name + ". هبعتلك الملفين أول ما يخلصوا.");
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
