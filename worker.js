// stems front desk - Cloudflare Worker
//
// Telegram webhook -> this Worker.
//   /start, /help, /change_model, "not audio", "too big" -> answered here, one Telegram call.
//   /change_model asks the category first (separation or assistant), then the models in it.
//   a plain text message -> answered by Workers AI (the chosen assistant model), last few turns kept in KV
//   the assistant can also make a picture: it answers with an IMG line and this Worker renders it
//   a song, no saved choice -> separation picker (inline buttons, one per line); the tap starts the run
//   a song, saved choice    -> starts at once with the saved model
//
// Secrets: TELEGRAM_BOT_TOKEN, HOOK_SECRET, GITHUB_TOKEN
// Bindings: STATE (KV), AI (Workers AI)
// Vars:    REPO, WORKFLOW, OWNER_CHAT_ID
// KV:      STATE - pending songs (24 h), the saved separation model (pref), the saved assistant model (cpref)

const START = `أهلاً.
ابعتلي ملف الأغنية MP3 أو M4A لحد ٢٠ ميجا وأنا أبعتلك المسارات اللي تختارها.
وتقدر تكلمني في أي وقت وأنا أرد عليك، ولو طلبت مني صورة أعملهالك وأبعتهالك.

اختار الموديل من القائمة وكل واحد مكتوب جنبه وقته لأغنية ٤ دقايق.

الأوامر
/start بدء البوت
/change_model تغيير الموديل
/help المساعدة`;

const HELP = `إزاي تستعملني.

ابعت الأغنية كملف صوت MP3 أو M4A والحد الأقصى ٢٠ ميجا.
أول ما توصل برد عليك إنها وصلت.
بعدها تختار الموديل من القائمة وكل واحد مكتوب جنبه وقته.
عايز تغيّر الموديل اكتب /change_model وأنا أسألك الأول تختار الفئة، عزل الموسيقى ولا المساعد الذكي، وبعدها تختار الموديل من الفئة دي.
مش لازم تسيب التطبيق مفتوح والملفات هتوصلك عادي.
ولو عايز تسألني في أي حاجة اكتبلي عادي وأنا أرد عليك، ولو قلتلي اعمل لي صورة أنا أعملهالك وأبعتهالك.`;

const NOT_AUDIO = "ابعتلي الأغنية كملف صوت MP3 أو M4A وأنا أفصلك الصوت عن الموسيقى.";
const TOO_BIG = "الملف أكبر من ٢٠ ميجا وتلجرام مش بيسمحلي أسحبه. ابعته MP3 أو M4A.";
const FAILED = "البوت مش شغال دلوقتي فيه مشكلة في حساب جيتهب. مش هقدر أفصلك أغاني لحد ما تتحل.";
const PICK = "وصلت الأغنية. اختار الموديل.";
const PICK_DEFAULT = "اختار الموديل اللي هستخدمه من دلوقتي. هفتكره ومش هسألك تاني. تقدر تغيّره بـ /change_model.";
const PICK_CAT = "اختار الفئة الأول. عزل الموسيقى ولا المساعد الذكي.";
const PICK_SEP = "اختار موديل عزل الموسيقى.";
const PICK_AI = "اختار موديل المساعد الذكي.";
const SAVED = "تمام. هستخدم ";
const SAVED_AI = "تمام. المساعد هيشتغل بـ ";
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

const CATS = [
  { code: "s", label: "عزل الموسيقى" },
  { code: "a", label: "المساعد الذكي" },
];

// ---- chat: a plain text message is answered by Workers AI, no song involved.
// The label is the real model name, then how fast it answers, measured from his own chat.
const CHAT_MODELS = [
  { code: "g", id: "@cf/google/gemma-4-26b-a4b-it", name: "Gemma 4", label: "Gemma 4 رد ٣ ثواني" },
  { code: "q", id: "@cf/qwen/qwen3.8-27b", name: "Qwen 3.8 27B", label: "Qwen 3.8 27B أسرع رد ثانية" },
  { code: "l", id: "@cf/meta/llama-4-scout-17b-16e-instruct", name: "Llama 4 Scout 17B", label: "Llama 4 Scout 17B رد ثانيتين" },
  { code: "t", id: "@cf/meta/llama-3.3-70b-instruct-fp8-fast", name: "Llama 3.3 70B", label: "Llama 3.3 70B رد ثانيتين" },
];
const CHAT_DEFAULT = "g";
const CHAT_TURNS = 6;
const CHAT_LIMITS = [8192, 4096, 2048];
const CHAT_SYSTEM = `انت المساعد الذكي اللي جوه بوت تليجرام. بترد بالعربي المصري البسيط، بكلام هادي، من غير إيموجي ولا رموز ولا ماركداون ولا قوايم ولا عناوين.
متعرفش اسم اللي بيكلمك، ومتسألوش عن اسمه، ومتناديهوش بأي اسم. لو هو قالك اسمه بنفسه استخدم الاسم ده في الردود اللي بعده بس.

البوت ده بيفصل الصوت عن الموسيقى في الأغاني: بيشتغل على ملف MP3 أو M4A لحد ٢٠ ميجا، وبعدها بيختار الموديل من القايمة. لو السؤال عن البوت قوله الكلام ده.
طول ردك على قد اللي اتطلب بالظبط. لو طلب قصة أو شرح طويل اكتبه كامل من أوله لآخره من غير اختصار ومن غير ملخص، ولو طلب تلخيص لخص، ولو السؤال بسيط رد بجملة أو اتنين. ومتسيبش الرد ناقص في النص.
ولو طلب منك صورة أو رسمة، اكتب أول حاجة في ردك سطر واحد بس بالشكل ده وبالإنجليزي: IMG: وصف تفصيلي للصورة، وبعدين سطر قصير للمستخدم بالعربي.
ولو السؤال عام جاوب عادي، ولو مش متأكد من معلومة قول إنك مش متأكد بدل ما تألف.`;
const CHAT_DOWN = "مش قادر أرد دلوقتي. جرب تاني بعد شوية.";

const IMG_MODEL = "@cf/black-forest-labs/flux-1-schnell";
const IMG_LINE = /^[ \t]*IMG[ \t]*:[ \t]*(.+)$/im;
const IMG_WAIT = "ثانية واحدة بجهز الصورة.";
const IMG_ASK = /(اعمل|اعملي|انشئ|أنشئ|ارسم|ارسمل|صمم|عايز|عاوز|ممكن|ابعتلي|هات)/;
const IMG_WORD = /(صورة|صور|رسمة|رسم|لوجو|بوستر|خلفية)/;
const IMG_DOWN = "مش قادر أعمل الصورة دلوقتي. جرب تاني بعد شوية.";

function cleanAnswer(t) {
  return String(t || "")
    .replace(/\r/g, "")
    .replace(/^[ \t]*[#*>]+[ \t]*/gm, "")
    .replace(/\*\*/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, 20000);
}

async function runChat(env, modelId, history, text, maxTokens) {
  const out = await env.AI.run(modelId, {
    messages: [{ role: "system", content: CHAT_SYSTEM }, ...history.slice(-CHAT_TURNS), { role: "user", content: text.slice(0, 1500) }],
    max_tokens: maxTokens || 2048,
    temperature: 0.6,
    chat_template_kwargs: { enable_thinking: false },
  });
  const pick = out && (out.response || (out.choices && out.choices[0] && out.choices[0].message && out.choices[0].message.content));
  return cleanAnswer(pick);
}

function wantsImage(t) {
  const s = String(t || "");
  return IMG_WORD.test(s) && IMG_ASK.test(s);
}

async function englishPrompt(env, modelId, text) {
  const out = await env.AI.run(modelId, {
    messages: [
      { role: "system", content: "Turn what the user asked for into one detailed English image prompt of at most 60 words. Answer with the prompt only, no quotes and no explanation." },
      { role: "user", content: String(text || "").slice(0, 500) },
    ],
    max_tokens: 160,
    temperature: 0.4,
  });
  const s = String((out && (out.response || (out.choices && out.choices[0] && out.choices[0].message && out.choices[0].message.content))) || "");
  return s.replace(/\s+/g, " ").replace(/^["'\s]+|["'\s]+$/g, "").slice(0, 600);
}

async function makeImage(env, prompt) {
  const out = await env.AI.run(IMG_MODEL, { prompt: String(prompt).slice(0, 800), steps: 4 });
  const b64 = out && (out.image || (out.result && out.result.image));
  if (!b64 || typeof b64 !== "string") throw new Error("no image in the answer");
  const raw = atob(b64);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

async function sendPhoto(env, chatId, bytes, caption) {
  if (env.__capture) {
    env.__capture.push({ chat: String(chatId), text: "[photo] " + (caption || "") + " bytes=" + bytes.length });
    return true;
  }
  const form = new FormData();
  form.append("chat_id", String(chatId));
  if (caption) form.append("caption", caption);
  form.append("photo", new Blob([bytes], { type: "image/jpeg" }), "image.jpg");
  const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendPhoto`, { method: "POST", body: form });
  if (!r.ok) console.log("sendPhoto failed", r.status, await r.text());
  return r.ok;
}


function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function runWithTyping(env, chatId, fn) {
  let done = false;
  const keep = (async () => {
    for (let i = 0; i < 60 && !done; i++) {
      try {
        await tg(env, "sendChatAction", { chat_id: chatId, action: "typing" });
      } catch (e) {}
      await sleep(4200);
    }
  })();
  try {
    return await fn();
  } finally {
    done = true;
  }
}

function chunkText(t, max) {
  const s = String(t || "").trim();
  if (s.length <= max) return s ? [s] : [];
  const out = [];
  let rest = s;
  while (rest.length > max) {
    let cut = rest.lastIndexOf("\n", max);
    if (cut < max * 0.5) cut = rest.lastIndexOf(" ", max);
    if (cut < max * 0.5) cut = max;
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  return out;
}

async function sayLong(env, chatId, text) {
  const parts = chunkText(text, 3900);
  for (let i = 0; i < parts.length; i++) {
    if (i) await tg(env, "sendChatAction", { chat_id: chatId, action: "typing" });
    await say(env, chatId, parts[i]);
  }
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
  const code = (await getChatPref(env)) || CHAT_DEFAULT;
  const model = CHAT_MODELS.find((x) => x.code === code) || CHAT_MODELS[0];
  let answer = "";
  for (const lim of CHAT_LIMITS) {
    try {
      answer = await runWithTyping(env, chatId, () => runChat(env, model.id, history, text, lim));
      if (answer) break;
    } catch (e) {
      console.log("ai failed", model.id, lim, String(e));
    }
  }
  if (!answer && model.code !== CHAT_DEFAULT) {
    // the chosen model said nothing: answer with the default one so he always gets a reply
    const fallback = CHAT_MODELS.find((x) => x.code === CHAT_DEFAULT) || CHAT_MODELS[0];
    try {
      answer = await runChat(env, fallback.id, history, text);
    } catch (e) {
      console.log("ai fallback failed", fallback.id, String(e));
    }
  }
  if (!answer) {
    await say(env, chatId, CHAT_DOWN);
    return;
  }

  // ---- a picture was asked for: the assistant put the prompt on an IMG line,
  // or he plainly asked for one and the assistant did not offer it
  const line = IMG_LINE.exec(answer);
  const asked = wantsImage(text);
  let spoken = line ? answer.replace(line[0], "").trim() : answer;
  if (line || asked) {
    let prompt = line ? line[1].trim() : "";
    if (!prompt) {
      try {
        prompt = await englishPrompt(env, model.id, text);
      } catch (e) {
        console.log("image prompt failed", String(e));
      }
    }
    if (!spoken) await say(env, chatId, IMG_WAIT);
    let bytes = null;
    if (prompt) {
      try {
        bytes = await makeImage(env, prompt);
      } catch (e) {
        console.log("image failed", String(e));
      }
    }
    if (bytes) await sendPhoto(env, chatId, bytes, spoken || "");
    else await say(env, chatId, IMG_DOWN);
  } else {
    await sayLong(env, chatId, spoken);
  }

  const turn = { role: "user", content: text.slice(0, 1500) };
  try {
    await env.STATE.put(key, JSON.stringify([...history, turn, { role: "assistant", content: spoken || answer }].slice(-CHAT_TURNS)), { expirationTtl: 604800 });
  } catch (e) {
    console.log("chat history write failed", String(e));
  }
}

async function tg(env, method, payload) {
  if (env.__capture) return true;
  const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!r.ok) console.log(method, "failed", r.status, await r.text());
  return r.ok;
}

async function say(env, chatId, text, markup) {
  if (env.__capture) {
    env.__capture.push({
      chat: String(chatId),
      text,
      buttons: markup && markup.inline_keyboard ? markup.inline_keyboard.map((row) => row.map((b) => b.text + " -> " + b.callback_data)) : null,
    });
    return true;
  }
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

async function getChatPref(env) {
  try {
    const v = await env.STATE.get("cpref");
    return CHAT_MODELS.find((x) => x.code === v) ? v : null;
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

function chatKeyboard(marked) {
  return {
    inline_keyboard: CHAT_MODELS.map((x) => [
      { text: x.label + (x.code === marked ? " الافتراضي" : ""), callback_data: "a:" + x.code },
    ]),
  };
}

function catKeyboard() {
  return {
    inline_keyboard: CATS.map((c) => [{ text: c.label, callback_data: "c:" + c.code }]),
  };
}

async function catMenu(env, code) {
  if (code === "a") {
    const pref = (await getChatPref(env)) || CHAT_DEFAULT;
    return { text: PICK_AI, markup: chatKeyboard(pref) };
  }
  const pref = (await getPref(env)) || DEFAULT;
  return { text: PICK_SEP, markup: keyboard("s", null, pref) };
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

async function onUpdate(env, ctx, update) {
  const t0 = Date.now();

  // ---- a button was tapped
  const cq = update.callback_query;
  if (cq) {
    const chatId = String((cq.message && cq.message.chat && cq.message.chat.id) || "");
    const fromId = String((cq.from && cq.from.id) || "");
    if (chatId !== String(env.OWNER_CHAT_ID) || fromId !== String(env.OWNER_CHAT_ID)) {
      return new Response("ok", { status: 200 });
    }
    const data = String(cq.data || "");
    const m = /^m:([fmqswdekxb]):([0-9a-f]{8,24})$/.exec(data);
    const s = /^s:([fmqswdekxb])$/.exec(data);
    const c = /^c:([sa])$/.exec(data);
    const a = /^a:([a-z0-9]{1,6})$/.exec(data);
    await tg(env, "answerCallbackQuery", { callback_query_id: cq.id, text: "تمام" });
    ctx.waitUntil((async () => {
      if (c) {
        const menu = await catMenu(env, c[1]);
        await say(env, chatId, menu.text, menu.markup);
        return;
      }
      if (s) {
        await env.STATE.put("pref", s[1]);
        await say(env, chatId, SAVED + MODELS.find((x) => x.code === s[1]).name + " من دلوقتي.");
        return;
      }
      if (a) {
        const model = CHAT_MODELS.find((x) => x.code === a[1]);
        if (!model) return;
        await env.STATE.put("cpref", a[1]);
        await say(env, chatId, SAVED_AI + model.name + " من دلوقتي.");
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

  const text = (msg.text || "").trim().toLowerCase();
  const reply = async (t, markup) => {
    const sent = await say(env, chatId, t, markup);
    return new Response("ok", { status: 200, headers: { "x-stems-ms": String(Date.now() - t0), "x-stems-sent": String(sent) } });
  };

  if (text.startsWith("/start")) return reply(START);
  if (text.startsWith("/help")) return reply(HELP);
  if (text.startsWith("/change_model") || text.startsWith("/model") || text.startsWith("/models")) {
    return reply(PICK_CAT, catKeyboard());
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
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method !== "POST") return new Response("stems front desk ok", { status: 200 });
    if (url.pathname !== "/telegram") return new Response("no", { status: 404 });

    // ROUTING
    if (env.HOOK_SECRET && request.headers.get("x-telegram-bot-api-secret-token") !== env.HOOK_SECRET) {
      return new Response("no", { status: 403 });
    }

    let update;
    try {
      update = await request.json();
    } catch (e) {
      return new Response("ok", { status: 200 });
    }

    return onUpdate(env, ctx, update);
  },
};
