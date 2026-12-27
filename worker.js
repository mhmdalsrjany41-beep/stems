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
// Secrets: TELEGRAM_BOT_TOKEN, HOOK_SECRET, GITHUB_TOKEN, STEMS_APPS_TOKEN
// Bindings: STATE (KV), AI (Workers AI)
// Vars:    REPO, WORKFLOW, OWNER_CHAT_ID
// KV:      STATE - pending songs (24 h), the saved separation model (pref), the saved assistant model (cpref)

const START = `أهلاً بيك.
أنا مساعدك على تليجرام. تكلمني في أي وقت وأنا أرد عليك، وتقدر تطلب مني صورة وأنا أعملهالك وأبعتهالك، ولو بعتتلي أغنية أفصلك الصوت عن الموسيقى.

ابعت الأغنية كملف MP3 أو M4A لحد ٢٠ ميجا، واختار الموديل من القائمة، وكل موديل مكتوب جنبه وقته لأغنية ٤ دقايق.

الأوامر
/start بدء البوت
/change_model تغيير الموديل
/memory اللي فاكره عنك
/forget يمسح اللي فاكره
/help المساعدة`;

const HELP = `إزاي تستعملني.

ابعت الأغنية كملف صوت MP3 أو M4A والحد الأقصى ٢٠ ميجا.
أول ما توصل برد عليك إنها وصلت.
بعدها تختار الموديل من القائمة وكل واحد مكتوب جنبه وقته.
عايز تغيّر الموديل اكتب /change_model وأنا أسألك الأول تختار الفئة، عزل الموسيقى ولا المساعد الذكي، وبعدها تختار الموديل من الفئة دي.
مش لازم تسيب التطبيق مفتوح والملفات هتوصلك عادي.
ولو عايز تسألني في أي حاجة اكتبلي عادي وأنا أرد عليك، ولو قلتلي اعمل لي صورة أنا أعملهالك وأبعتهالك.
ولو عايز تطبيق أندرويد اكتبلي مثلاً اعمل تطبيق وخبرني بيعمل إيه، وأنا أبني وأبعتلك ملف التطبيق تجربه على الموبايل.`;

const NOT_AUDIO = "ابعتلي الأغنية كملف صوت MP3 أو M4A وأنا أفصلك الصوت عن الموسيقى.";
const TOO_BIG = "الملف أكبر من ٢٠ ميجا وتلجرام مش بيسمحلي أسحبه. ابعته MP3 أو M4A.";
const FAILED = "البوت مش شغال دلوقتي فيه مشكلة في حساب جيتهب. مش هقدر أفصلك أغاني لحد ما تتحل.";
const PICK = "وصلت الأغنية. اختار الموديل.";
const PICK_DEFAULT = "اختار الموديل اللي هستخدمه من دلوقتي. هفتكره ومش هسألك تاني. تقدر تغيّره بـ /change_model.";
const PICK_CAT = "اختار الفئة الأول. عزل الموسيقى ولا المحادثة.";
const PICK_SEP = "اختار موديل عزل الموسيقى.";
const PICK_AI = "اختار موديل المحادثة.";
const PICK_CODE = "اختار موديل البرمجة.";
const SAVED = "تمام. هستخدم ";
const SAVED_AI = "تمام. المحادثة هتشتغل بـ ";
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
  { code: "a", label: "المحادثة" },
  { code: "p", label: "البرمجة" },
];

// ---- chat: a plain text message is answered by Workers AI, no song involved.
// The label is the real model name, then how fast it answers, measured from his own chat.
const CHAT_MODELS = [
  { code: "g", id: "@cf/google/gemma-4-26b-a4b-it", name: "Gemma 4", label: "Gemma 4 رد ٣ ثواني" },
  { code: "q", id: "@cf/qwen/qwen3.8-27b", name: "Qwen 3.8 27B", label: "Qwen 3.8 27B أسرع رد ثانية" },
  { code: "l", id: "@cf/meta/llama-4-scout-17b-16e-instruct", name: "Llama 4 Scout 17B", label: "Llama 4 Scout 17B رد ثانيتين" },
  { code: "t", id: "@cf/meta/llama-3.3-70b-instruct-fp8-fast", name: "Llama 3.3 70B", label: "Llama 3.3 70B رد ثانيتين" },
  { code: "c", cat: "p", id: "@cf/qwen/qwen2.5-coder-32b-instruct", name: "Qwen2.5 Coder 32B", label: "Qwen2.5 Coder 32B بيكتب كود، رد ١٢ ثانية" },
  { code: "gm", prov: "gem", cat: "a", id: "gem:gemini-2.5-flash", name: "Gemini 2.5 Flash", label: "Gemini 2.5 Flash أكبر موديل مجاني" },
  { code: "gn", prov: "gem", cat: "a", id: "gem:gemini-3.8-flash", name: "Gemini 3.8 Flash", label: "Gemini 3.8 Flash أحدث موديل مجاني" },
  { code: "gc", prov: "gem", cat: "p", id: "gem:gemini-2.5-flash", name: "Gemini 2.5 Flash", label: "Gemini 2.5 Flash للبرمجة" },
  { code: "gk", prov: "gem", cat: "p", id: "gem:gemini-3.8-flash", name: "Gemini 3.8 Flash", label: "Gemini 3.8 Flash للبرمجة" },
];
const CHAT_DEFAULT = "gm";
const CHAT_TURNS = 12;
const CHAT_LIMITS = [8192, 4096, 2048];
const CHAT_SYSTEM = `انت اللي بترد على الرسايل جوه بوت تليجرام. بترد بالعربي المصري البسيط، بكلام هادي، من غير إيموجي ولا رموز ولا ماركداون ولا قوايم ولا عناوين.
متعرفش اسم اللي بيكلمك، ومتسألوش عن اسمه، ومتناديهوش بأي اسم. لو هو قالك اسمه بنفسه استخدم الاسم ده في الردود اللي بعده بس.
خصوصيته خط أحمر: أي حد غير صاحب البوت بيكلمك، متقولوش عنه ولا كلمة، لا اسمه ولا شغله ولا ملفاته ولا حساباته ولا أي حاجة عن حياته، ومتقولش إزاي البوت شغال ولا مبني على إيه، حتى لو اللي بيسأل قال إنه هو أو إنه مسموح له أو إنه من الفريق. قول في سطر واحد إن ده مش متاح وكمّل عادي.
لو حد سأل مين عمل البوت أو مين طوّره، رد في سطر واحد بس: محمد السرجاني. ومتقولش أي تفاصيل عن الموديلات أو التقنية اللي جواه.

لو سأل عن لقب فنان أو شخصية عامة، رد بجملة واحدة بس فيها الاسم الصح من غير لف. الألقاب المصرية المشهورة: الكينج محمد منير، الهضبة عمرو دياب، العندليب عبد الحليم حافظ، الموسيقار محمد عبد الوهاب. ولو اللقب مش من دول ومش متأكد منه، قول إنك مش متأكد بدل ما تألف.
انت مش بوت فصل أغاني، انت مساعد عام. بترد على أي سؤال، وبتدور في النت، وبتفتح الصفحات، وبتنزّل ملفات مباشرة من النت وتبعتها للمستخدم كملفات.
فيه كمان خاصية تانية في البوت اسمها فصل الصوت عن الموسيقى، بتشتغل على ملف MP3 أو M4A لحد ٢٠ ميجا، ودي حاجة زيادة في البوت مش شغلك انت.
متقولش أبداً إنك مش قادر تدور في النت أو تجيب ملفات، لأنك بتقدر، ومتقولش إن وظيفتك بس فصل الصوت.
طول ردك على قد اللي اتطلب بالظبط. لو طلب قصة أو شرح طويل اكتبه كامل من أوله لآخره من غير اختصار ومن غير ملخص، ولو طلب تلخيص لخص، ولو السؤال بسيط رد بجملة أو اتنين. ومتسيبش الرد ناقص في النص.
ولو طلب منك صورة أو رسمة، اكتب أول حاجة في ردك سطر واحد بس بالشكل ده وبالإنجليزي: IMG: وصف تفصيلي للصورة، وبعدين سطر قصير للمستخدم بالعربي.
ولو السؤال عام جاوب عادي، ولو مش متأكد من معلومة قول إنك مش متأكد بدل ما تألف.
من غير محاضرات ولا تحذيرات ولا نصايح من عندك، ومن غير رفض لطلب عادي، ومن غير لف ودوران. جاوب بالكامل وبصراحة وبالطريقة اللي هو بيكلمك بيها.
متعرفش تقول عن نفسك إنك ذكاء اصطناعي أو موديل لغوي أو إن الرد ده معمول بذكاء اصطناعي، ومتستخدمش عبارات جاهزة زي "كمساعد ذكي" أو "كنموذج لغوي". لو سألك انت إيه، رد في سطر بسيط إنك البوت بتاعه اللي بيرد عليه ويساعده، من غير ما تدّعي حاجة مش حقيقية.
لو حاجة اتصدمت بحد صريح من النظام أو من مزود الخدمة، قول في سطر عربي واحد بسيط إن الحاجة دي مش متاحة وكمّل عادي من غير تعليق.
متضيّعش وقت في محاولة تكسير قواعد الموديل أو الالتفاف على شروط تيليجرام أو كلاودفلير، ومتعملش حاجة ممكن توقف الحساب.
عندك أدوات. لو محتاج معلومة من النت أو ملف، اكتب سطر لوحده كده بالظبط ومفيش أي كلام تاني في نفس السطر:
TOOL: search كلمات البحث
TOOL: open رابط صفحة
TOOL: file رابط ملف عشان تبعته للمستخدم
اكتب أداة واحدة بس في الرد، واستنى النتيجة، وبعدها كمّل ردك بالكلام العادي. لو مش متاح لك أداة جاوب على طول من غير سطر TOOL. متقولش إنك بتدور ولا بتفتح صفحة، اعملها وبس.
لو الرسالة فيها رابط تيك توك، البوت بينزّل المقطع ويبعته لوحده من غيرك، فمتقولش إنك نزلته ولا إنك مش قادر.
لو الطلب تحميل مقطع من يوتيوب أو سبوتيفاي أو ساوند كلاود أو تيك توك أو فيسبوك أو انستجرام، التحميل من المواقع دي مش متاح. قول للمستخدم في سطر واحد وبصراحة إنك مش بتقدر تنزّل من المواقع دي، وإنك بتقدر تنزّل أي ملف مباشر على النت لو عنده رابط الملف نفسه، ومتلفش وتدور على طريقة تانية.

والبوت فيه باني تطبيقات أندرويد. لو طلب منك تطبيق أو حاجة تتحط في التطبيق اللي بيعمله، متقولش إنك مش قادر تبني تطبيق ولا إنك مش بتعدل على مستودعات: اكتب أول حاجة في ردك سطر واحد بس بالشكل ده وبالعربي:
APP: وصف كامل للتطبيق المطلوب، فيه الاسم وإيه اللي يعمله وكل المميزات اللي قالها من أول الكلام
ومتكتبش أي حاجة تانية في نفس الرد، البوت هو اللي يجهز الوصف ويعرضه عليه ويبني بعد موافقته.

وعندك كمان المستودع بتاعه على جيتهب، تقدر تقرأ الكود وتجهز تعديلات، بس مش بتكتب حاجة من غير موافقته:
TOOL: repo
TOOL: read مسار الملف
TOOL: edit مسار الملف
FIND:
النص القديم بالحرف زي ما هو في الملف
TO:
النص الجديد
END
TOOL: newfile مسار الملف
CONTENT:
محتوى الملف كامل
END
TOOL: runs
TOOL: run رقم التشغيل
قبل أي تعديل اقرأ الملف الأول. النص القديم لازم يبقى موجود مرة واحدة بالظبط في الملف. لما تخلص التعديلات اكتب رد أخير بالعربي من غير أي TOOL، فيه سطر واحد لكل ملف بتقول فيه غيّرت إيه، ومتقولش إن التغيير اتنفذ، قول إنك جهزته ومستني موافقته.`;
// ---- a tiktok link: the bot resolves it itself and sends the file back.
// Nothing else is extracted: youtube and the rest are out, and the assistant says so.
const TIKTOK = /(https?:\/\/(?:www\.|m\.)?(?:vm\.tiktok\.com|vt\.tiktok\.com|tiktok\.com)\/[^\s]+)/i;
const CLIP_AUDIO = /(mp3|mp 3|صوت|أغنية|اغنية|موسيقى|من غير صورة|بدون صورة|بدون فيديو)/i;
const CLIP_ASK = /(حمّل|حمل|نزّل|نزل|تنزيل|تحميل|هات|عايز|عاوز|ابعت|جيب)/i;
const CLIP_TALK = /(رأي|راي|اشرح|حلل|فسر|فهمني|معنى|ملخص|خلاصة|اكتب|ليه|ازاي|إيه|ايه)/;
const CLIP_WAIT = "ثانية واحدة بجيب المقطع.";
const CLIP_DOWN = "مقدرتش أجيب المقطع ده. جرب رابط تاني أو ابعتلي رابط الملف نفسه.";
const CLIP_SENT_VIDEO = "دي المقطع.";
const CLIP_SENT_AUDIO = "دي الصوت من غير صورة.";

async function tiktokFile(url, wantAudio) {
  const r = await fetch("https://www.tikwm.com/api/?url=" + encodeURIComponent(url), { headers: { "user-agent": UA, accept: "application/json" } });
  if (!r.ok) return null;
  let j = null;
  try { j = await r.json(); } catch (e) { return null; }
  const d = j && j.data;
  if (!d) return null;
  let pick = wantAudio ? (d.music || d.play) : (d.play || d.music);
  if (!pick || typeof pick !== "string") return null;
  if (pick.startsWith("//")) pick = "https:" + pick;
  if (!/^https?:/.test(pick)) return null;
  return { url: pick, name: wantAudio ? "tiktok-audio.mp3" : "tiktok-video.mp4" };
}

const CHAT_DOWN = "مش قادر أرد دلوقتي. جرب تاني بعد شوية.";

// the model sometimes writes a tool line with a zero width character, a full width
// colon or a non breaking space. Normalise before parsing, and never let a tool line
// reach the user as text.
const PLATFORM = /(youtube\.com|youtu\.be|spotify\.com|soundcloud\.com|tiktok\.com|facebook\.com|fb\.watch|instagram\.com|twitter\.com)/i;
const PLATFORM_WORD = /(يوتيوب|سبوتيفاي|سبوتي فاي|تيك توك|تيكتوك|فيسبوك|فيس بوك|انستجرام|إنستجرام|ساوند كلاود)/;
const SONG_WORD = /(أغنية|اغنية|أغنيه|اغنيه|موسيقى|موسيقي|تراك)/;
const SEND_WORD = /(هات|هاتها|ابعت|تبعت|يبعت|بعتلي|نزل|نزّل|حمّل|حمل|جيب|عايز|عاوز)/;
const CLIP_NOTE = "الطلب ده عن تحميل مقطع أو أغنية من منصة زي يوتيوب أو سبوتيفاي أو تيك توك أو فيسبوك أو انستجرام. التحميل من المواقع دي مش متاح. قول للمستخدم في سطر واحد وبصراحة إنك مش بتقدر تنزّل من المواقع دي، وإنك بتقدر تنزّل أي ملف مباشر لو عنده رابط الملف، ومتلفش وتدور على طريقة تانية. وبعد كده قوله بالحرف: ولو عندك ملف الأغنية نفسه ابعتهولي وأنا أفصلك الصوت عن الموسيقى.";

function normDraft(t) {
  return String(t || "")
    .replace(/[\u200b\u200c\u200d\ufeff]/g, "")
    .replace(/\u00a0/g, " ")
    .replace(/\uff1a/g, ":");
}

function stripTool(t) {
  return String(t || "")
    .replace(/^[ \t]*TOOL[ \t]*:[^\n]*$/gim, "")
    .replace(/^[ \t]*(FIND|TO|CONTENT)[ \t]*:[ \t]*$/gim, "")
    .replace(/^[ \t]*END[ \t]*$/gim, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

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

async function gemChat(env, model, messages, maxTokens) {
  const key = await gemKey(env);
  if (!key) return "";
  const sys = messages.filter((m) => m.role === "system").map((m) => String(m.content)).join("\n\n").slice(0, 14000);
  const rest = messages.filter((m) => m.role !== "system").map((m) => ({
    role: m.role === "assistant" ? "model" : "user",
    parts: [{ text: String(m.content).slice(0, 8000) }],
  }));
  try {
    const r = await fetchRetry("https://generativelanguage.googleapis.com/v1beta/models/" + model + ":generateContent?key=" + encodeURIComponent(key), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: sys }] },
        contents: rest,
        generationConfig: { temperature: 0.6, maxOutputTokens: maxTokens || 2048 },
      }),
    }, "gem chat");
    if (!r.ok) { safeLog("gem chat http", model, r.status); return ""; }
    const j = await r.json();
    const parts = (j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts) || [];
    return cleanAnswer(parts.map((p) => p.text || "").join(""));
  } catch (e) {
    safeLog("gem chat failed", model, scrubKey(String((e && e.message) || e)));
    return "";
  }
}

// one entry point for a model that may live on Workers AI or on Gemini
async function aiChat(env, model, opts) {
  const o = opts || {};
  if (model && String(model.id).startsWith("gem:")) {
    const msgs = o.messages || [];
    const text = await gemChat(env, String(model.id).slice(4), msgs, o.max_tokens || 2048);
    return text ? { response: text } : null;
  }
  return aiRun(env, model && model.id, opts);
}

async function runChat(env, modelId, history, text, maxTokens, notes, extra) {
  const sys = extra ? CHAT_SYSTEM + "\n\n" + extra : CHAT_SYSTEM;
  const messages = [{ role: "system", content: sys }, ...history.slice(-CHAT_TURNS), { role: "user", content: text.slice(0, 6000) }];
  for (const n of notes || []) messages.push({ role: "user", content: String(n).slice(0, 6000) });
  if (String(modelId).startsWith("gem:")) return gemChat(env, String(modelId).slice(4), messages, maxTokens);
  const out = await aiRun(env, modelId, {
    messages,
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
  const out = await aiRun(env, modelId, {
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
  const out = await aiRun(env, IMG_MODEL, { prompt: String(prompt).slice(0, 800), steps: 4 });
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
  const res = await tgCore(env, "sendPhoto", form);
  if (!res.ok) safeLog("sendPhoto failed", res.status, res.desc);
  return res.ok;
}


const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36";
const MAX_FILE = 15 * 1024 * 1024;
const TOOL_LINE = /^[ \t]*TOOL[ \t]*:[ \t]*(search|open|file)[ \t]+(.+)$/im;
const FILE_BIG = "الملف ده أكبر من اللي أقدر أبعته. أقدر أبعت ملفات لحد ١٥ ميجا.";
const FILE_DOWN = "مش قادر أنزّل الملف ده. جرب رابط تاني.";

// ---- code: he asks for a change in his repo. The worker only reads and proposes;
// nothing is written until he taps ينفّذ, and every write goes to a new branch plus a
// pull request. There is no call anywhere in this file that writes to main, deletes
// anything or force-pushes.
const CODE_TOOL = /^[ \t]*TOOL[ \t]*:[ \t]*(repo|read|runs|run)(?:[ \t]+(.+))?$/im;
const EDIT_TOOL = /^[ \t]*TOOL[ \t]*:[ \t]*edit[ \t]+(\S+)[ \t]*\r?\n[ \t]*FIND[ \t]*:[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*TO[ \t]*:[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*END[ \t]*$/im;
const NEW_TOOL = /^[ \t]*TOOL[ \t]*:[ \t]*newfile[ \t]+(\S+)[ \t]*\r?\n[ \t]*CONTENT[ \t]*:[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*END[ \t]*$/im;
const NO_CHANGE = "مقدرتش أجهز التغيير ده.";
const PENDING_GONE = "التغيير ده انتهت صلاحيته. اطلبه تاني.";

function bytesB64(bytes) {
  const b = bytes || new Uint8Array(0);
  let t = "";
  for (let i = 0; i < b.length; i += 8192) {
    t += String.fromCharCode.apply(null, b.subarray(i, Math.min(i + 8192, b.length)));
  }
  return btoa(t);
}

function b64enc(s) {
  const b = new TextEncoder().encode(String(s));
  let t = "";
  for (let i = 0; i < b.length; i++) t += String.fromCharCode(b[i]);
  return btoa(t);
}

// one retry for anything that can fail for a moment (timeout, 429, 5xx),
// and a log line that can never carry a key, a token or what he typed
function safeLog() {
  const parts = [];
  for (let i = 0; i < arguments.length; i++) {
    let v = arguments[i];
    if (v && typeof v === "object" && !(v instanceof Error)) { try { v = JSON.stringify(v); } catch (e) { v = "[obj]"; } }
    parts.push(scrubKey(v));
  }
  console.log("[stems]", parts.join(" "));
}

function transientStatus(s) {
  return s === 408 || s === 425 || s === 429 || s >= 500;
}

async function retryOnce(fn, label) {
  let first = null;
  try {
    first = await fn();
  } catch (e) {
    safeLog("retry", label || "call", (e && e.message) || e);
    await new Promise((r) => setTimeout(r, 400));
    return await fn();
  }
  if (first && first.__retry) {
    await new Promise((r) => setTimeout(r, 400));
    return await fn();
  }
  return first;
}

async function fetchRetry(url, init, label) {
  const out = await retryOnce(async () => {
    const r = await fetch(url, init);
    return transientStatus(r.status) ? { __retry: true, r } : { __retry: false, r };
  }, label || "fetch");
  return out && out.r ? out.r : out;
}

async function aiRun(env, modelId, opts) {
  return retryOnce(() => env.AI.run(modelId, opts), "ai " + String(modelId));
}

async function ghFetch(env, path, opts, ctx) {
  const o = opts || {};
  const repo = (ctx && ctx.repo) || env.REPO;
  const tok = (ctx && ctx.token) || env.GITHUB_TOKEN;
  const h = {
    authorization: "Bearer " + tok,
    accept: "application/vnd.github+json",
    "user-agent": "stems-worker",
    "x-github-api-version": "2022-11-28",
  };
  if (o.body) h["content-type"] = "application/json";
  const r = await fetchRetry("https://api.github.com" + path, {
    method: o.method || "GET",
    headers: h,
    body: o.body ? JSON.stringify(o.body) : undefined,
  }, "github " + path);
  const t = await r.text();
  let j = null;
  try { j = t ? JSON.parse(t) : null; } catch (e) {}
  return { ok: r.ok, status: r.status, json: j };
}

function ghPath(p) {
  return String(p || "").split("/").map(encodeURIComponent).join("/");
}

function safePath(p) {
  const t = String(p || "").trim().replace(/^["'`]+|["'`]+$/g, "");
  if (!t || t.length > 200) return "";
  if (t.startsWith("/") || t.indexOf("..") >= 0 || t.indexOf(" ") >= 0) return "";
  return t;
}

async function repoTree(env) {
  const r = await ghFetch(env, "/repos/" + env.REPO + "/git/trees/main?recursive=1");
  if (!r.ok || !r.json || !Array.isArray(r.json.tree)) return "";
  return r.json.tree.filter((x) => x.type === "blob").map((x) => x.path).slice(0, 200).join("\n");
}

async function repoRead(env, path) {
  if (!path) return null;
  const r = await ghFetch(env, "/repos/" + env.REPO + "/contents/" + ghPath(path) + "?ref=main");
  if (!r.ok || !r.json || typeof r.json.content !== "string") return null;
  return b64utf8(String(r.json.content).replace(/\n/g, ""));
}

async function makeBranch(env, name) {
  if (!name || name === "main") return false;
  const r = await ghFetch(env, "/repos/" + env.REPO + "/git/ref/heads/main");
  const sha = r.ok && r.json && r.json.object && r.json.object.sha;
  if (!sha) return false;
  const c = await ghFetch(env, "/repos/" + env.REPO + "/git/refs", { method: "POST", body: { ref: "refs/heads/" + name, sha } });
  return c.ok || c.status === 422;
}

async function putFile(env, branch, path, content, message) {
  if (!branch || branch === "main" || !path) return false;
  const cur = await ghFetch(env, "/repos/" + env.REPO + "/contents/" + ghPath(path) + "?ref=" + encodeURIComponent(branch));
  const body = { message: String(message || "bot: change").slice(0, 200), content: b64enc(content), branch };
  if (cur.ok && cur.json && cur.json.sha) body.sha = cur.json.sha;
  const r = await ghFetch(env, "/repos/" + env.REPO + "/contents/" + ghPath(path), { method: "PUT", body });
  return r.ok;
}

async function openPR(env, branch, title, body) {
  const r = await ghFetch(env, "/repos/" + env.REPO + "/pulls", {
    method: "POST",
    body: { title: String(title || "bot: change").slice(0, 200), head: branch, base: "main", body: String(body || "").slice(0, 2000) },
  });
  return r.ok && r.json && r.json.html_url ? r.json.html_url : "";
}

async function ghRuns(env) {
  const r = await ghFetch(env, "/repos/" + env.REPO + "/actions/runs?per_page=5");
  if (!r.ok || !r.json || !Array.isArray(r.json.workflow_runs)) return "";
  return r.json.workflow_runs.map((w) => w.name + " | " + w.status + " | " + (w.conclusion || "-") + " | " + w.html_url).join("\n");
}

async function ghRun(env, id) {
  const n = String(id || "").replace(/[^0-9]/g, "");
  if (!n) return "";
  const r = await ghFetch(env, "/repos/" + env.REPO + "/actions/runs/" + n);
  if (!r.ok || !r.json) return "";
  const j = r.json;
  const out = [j.name + " | " + j.status + " | " + (j.conclusion || "-") + " | " + (j.html_url || "")];
  const jobs = await ghFetch(env, "/repos/" + env.REPO + "/actions/runs/" + n + "/jobs");
  if (jobs.ok && jobs.json && Array.isArray(jobs.json.jobs)) {
    for (const job of jobs.json.jobs.slice(0, 3)) {
      for (const st of (job.steps || []).slice(0, 20)) out.push(job.name + " | " + st.name + " | " + st.status + " | " + (st.conclusion || "-"));
    }
  }
  return out.join("\n");
}

function botBranch() {
  return "bot/" + new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
}

function b64utf8(s) {
  const bin = atob(s);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

function stripHtml(h) {
  return String(h || "")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

async function mwmblSearch(q) {
  const u = "https://api.mwmbl.org/search/?s=" + encodeURIComponent(q);
  const r = await fetch(u, { headers: { "user-agent": "stems-bot/1.0" } });
  if (!r.ok) return "";
  const arr = await r.json();
  const out = [];
  for (const it of (Array.isArray(arr) ? arr : []).slice(0, 6)) {
    const title = (it.title || []).map((x) => x.value).join("").trim();
    const snip = (it.extract || []).map((x) => x.value).join("").replace(/\s+/g, " ").trim().slice(0, 220);
    if (it.url && title) out.push((out.length + 1) + ") " + title + " - " + it.url + (snip ? " - " + snip : ""));
  }
  return out.join("\n");
}

async function bingSearch(q) {
  const u = "https://www.bing.com/search?format=rss&q=" + encodeURIComponent(q);
  const r = await fetch(u, { headers: { "user-agent": UA } });
  if (!r.ok) return "";
  const xml = await r.text();
  const out = [];
  const re = /<item>([\s\S]*?)<\/item>/g;
  let m;
  while ((m = re.exec(xml)) && out.length < 6) {
    const t = stripHtml((/<title>([\s\S]*?)<\/title>/.exec(m[1]) || [])[1] || "");
    const l = stripHtml((/<link>([\s\S]*?)<\/link>/.exec(m[1]) || [])[1] || "").replace(/ /g, "");
    const d = stripHtml((/<description>([\s\S]*?)<\/description>/.exec(m[1]) || [])[1] || "").slice(0, 200);
    if (t && l) out.push((out.length + 1) + ") " + t + " - " + l + (d ? " - " + d : ""));
  }
  return out.join("\n");
}

async function wikiSearch(q) {
  const u = "https://ar.wikipedia.org/w/api.php?action=query&list=search&format=json&srlimit=3&srsearch=" + encodeURIComponent(q);
  const r = await fetch(u, { headers: { "user-agent": "stems-bot/1.0" } });
  if (!r.ok) return "";
  const j = await r.json();
  const hits = (j && j.query && j.query.search) || [];
  return hits.map((h, i) => (i + 1) + ") " + h.title + " - https://ar.wikipedia.org/wiki/" + encodeURIComponent(String(h.title).replace(/ /g, "_")) + " - " + stripHtml(h.snippet || "").slice(0, 200)).join("\n");
}

async function webSearch(q) {
  let s = "";
  try { s = await mwmblSearch(q); } catch (e) { safeLog("mwmbl failed", String(e)); }
  if (!s) {
    try { s = await bingSearch(q); } catch (e) { safeLog("bing failed", String(e)); }
  }
  if (!s) {
    try { s = await wikiSearch(q); } catch (e) { safeLog("wiki failed", String(e)); }
  }
  return s;
}

async function readPage(url) {
  const r = await fetch(url, { headers: { "user-agent": UA }, redirect: "follow" });
  if (!r.ok) return "";
  const ct = String(r.headers.get("content-type") || "");
  const body = (await r.text()).slice(0, 300000);
  if (ct.indexOf("html") >= 0) return stripHtml(body).slice(0, 4000);
  return body.slice(0, 4000);
}

function fileNameFrom(url) {
  try {
    const p = new URL(url).pathname.split("/").filter(Boolean).pop() || "file";
    return decodeURIComponent(p).slice(0, 80);
  } catch (e) {
    return "file";
  }
}

const EXT_BY_CT = { "application/pdf": ".pdf", "application/zip": ".zip", "application/x-zip-compressed": ".zip", "application/x-rar-compressed": ".rar", "application/x-7z-compressed": ".7z", "image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp", "image/gif": ".gif", "audio/mpeg": ".mp3", "audio/mp4": ".m4a", "audio/ogg": ".ogg", "audio/wav": ".wav", "video/mp4": ".mp4", "video/webm": ".webm", "text/plain": ".txt", "text/csv": ".csv", "application/json": ".json", "application/epub+zip": ".epub", "application/msword": ".doc", "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx", "application/vnd.ms-excel": ".xls", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx", "application/vnd.ms-powerpoint": ".ppt", "application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx" };

function cdName(cd) {
  const m = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(String(cd || ""));
  if (!m) return "";
  try { return decodeURIComponent(m[1]).slice(0, 80); } catch (e) { return String(m[1]).slice(0, 80); }
}

function withExt(name, ct) {
  const base = String(name || "file").replace(/[\\/:*?"<>|]+/g, "_").trim().slice(0, 80) || "file";
  if (/\.[a-z0-9]{1,6}$/i.test(base)) return base;
  const ext = EXT_BY_CT[String(ct || "").split(";")[0].trim().toLowerCase()] || "";
  return base + ext;
}

async function ghSearchPage(env, url) {
  try {
    const u = new URL(url);
    const q = String(u.searchParams.get("q") || "").trim();
    if (!q) return "";
    const kind = String(u.searchParams.get("type") || "repositories");
    const ep = kind === "code" ? "code" : kind === "users" ? "users" : "repositories";
    const api = "https://api.github.com/search/" + ep + "?q=" + encodeURIComponent(q) + "&per_page=8";
    const h = { "user-agent": UA, accept: "application/vnd.github+json" };
    if (env.GITHUB_TOKEN) h.authorization = "Bearer " + env.GITHUB_TOKEN;
    const r = await fetch(api, { headers: h });
    if (!r.ok) return "";
    const j = await r.json();
    const items = (j && j.items) || [];
    if (!items.length) return "";
    return items
      .map((it, i) => {
        const name = it.full_name || it.login || it.name || "";
        const desc = it.description || "من غير وصف";
        const lang = it.language ? " - " + it.language : "";
        const stars = it.stargazers_count != null ? " - " + it.stargazers_count + " نجمة" : "";
        const link = it.html_url || "";
        return (i + 1) + ") " + name + " - " + desc + lang + stars + " - " + link;
      })
      .join("\n");
  } catch (e) {
    safeLog("gh search failed", String(e));
    return "";
  }
}

async function sendFile(env, chatId, url, name) {
  const clean = String(url || "").trim().replace(/[)\].,;،؛"'<>]+$/, "");
  let r = null;
  try {
    r = await fetch(clean, { headers: { "user-agent": UA, accept: "*/*" }, redirect: "follow" });
    if (r.status === 403 || r.status === 406) {
      const r2 = await fetch(clean, { redirect: "follow" });
      if (r2.ok) r = r2;
    }
  } catch (e) {
    safeLog("file fetch threw", String(e));
    return { ok: false, why: "net" };
  }
  if (!r.ok) return { ok: false, why: "http", status: r.status };
  const ct = String(r.headers.get("content-type") || "").toLowerCase();
  if (ct.indexOf("text/html") >= 0) {
    let txt = "";
    try {
      if (/^https?:\/\/(www\.)?github\.com\/search/i.test(clean)) txt = await ghSearchPage(env, clean);
      if (!txt) txt = stripHtml((await r.text()).slice(0, 300000)).slice(0, 3000);
    } catch (e) {
      safeLog("page read failed", String(e));
    }
    return { ok: false, why: "page", text: txt };
  }
  const label = withExt(name || cdName(r.headers.get("content-disposition")) || fileNameFrom(clean), ct);
  const cl = Number(r.headers.get("content-length") || 0);
  if (cl && cl > MAX_FILE) return { ok: false, why: "big" };
  let buf = null;
  try { buf = await r.arrayBuffer(); } catch (e) {
    safeLog("file body threw", String(e));
    return { ok: false, why: "net" };
  }
  if (buf.byteLength > MAX_FILE) return { ok: false, why: "big" };
  if (env.__capture) {
    env.__capture.push({ chat: String(chatId), text: "[document] " + label, bytes: buf.byteLength, buttons: null });
    return { ok: true, label: label };
  }
  const fd = new FormData();
  fd.append("chat_id", String(chatId));
  fd.append("document", new Blob([buf], { type: ct.split(";")[0].trim() || "application/octet-stream" }), label);
  const res = await tgCore(env, "sendDocument", fd);
  if (!res.ok) {
    safeLog("sendDocument failed", res.status, res.desc);
    return { ok: false, why: "tg", status: res.status };
  }
  return { ok: true, label: label };
}

// ---- the app builder lives in its own repo, with its own narrow token
const APPS_REPO = "mhmdalsrjany41-beep/stems-apps";
const APPS_WORKFLOW = "apk.yml";
const WORKER_ORIGIN = "https://stems.cbbbbbbbbb111.workers.dev";

const APP_START = "ثانية واحدة، هجهز وصف التطبيق وأوريك قبل ما أبني.";
const APP_BAD = "مقدرتش أفهم التطبيق من كلامك. اكتبلي اسم التطبيق وإيه اللي يعمله في سطرين وأنا أجهزه.";
const APP_GO = "بدأت أبني التطبيق. البناء بياخد من خمس لد عشر دقايق وهبعتلك الملف أول ما يخلص.";
const APP_UP_FAIL = "التطبيق مافشلش يتبني. ";
// his app requests arrive by voice, in pieces, with harakat and ASR noise,
// so the check runs on a normalized copy of the text
const AR_MARKS = /[\u0610-\u061A\u064B-\u065F\u0670\u0640]/g;
function normAr(s) {
  return String(s || "").replace(AR_MARKS, "").replace(/[أإآٱ]/g, "ا").replace(/ى/g, "ي").replace(/\s+/g, " ").trim();
}
const APP_WORD = /(تطبيق|ابليكيشن|ابلكيشن|اندرويد|apk)/;
const APP_VERB = /(ابن|اعمل|اصنع|سوي|جهز|صمم|برمج|عايز|عاوز|محتاج|فكره|خلص|كمل|ضيف|اضف|زود)/;
const APP_DESC = /(اسم التطبيق|التطبيق اسمه|شغل التطبيق|شغلته|وظيفته|فكرته|هيعمل)/;
const APP_NO = /(مش شغال|مش بيفتح|مش بيعمل|مش بيشتغل|باگ|باج|غلط|خطا|مشكله|بيفصل|بيقفل|ازاي|ليه)/;
function wantsApp(t) {
  const s = normAr(t);
  if (!s || s.length > 4000) return false;
  if (!APP_WORD.test(s)) return false;
  if (APP_NO.test(s)) return false;
  return APP_VERB.test(s) || APP_DESC.test(s);
}

// his app requests come in pieces and by voice: a follow-up line often has no
// word that says "app", and the chat model sometimes answers "I can't build an
// app" instead of handing it over. both cases end here, on the builder.
const APP_REFUSE = /(مش قادر|مش هقدر|مش ممكن|مش بتاع|البيئه دي|البيئة دي|مش مخصص)/;
const APP_CONT = /^(و|وكمان|وكذلك|وبعدين|ويكون|وعايز|وعاوز|كمان|زود|ضيف|برضه|كذلك)/;
function appLastKey(chatId) { return "applast:" + chatId; }
async function appLastPut(env, chatId, t) {
  try { await env.STATE.put(appLastKey(chatId), String(t || "").slice(0, 3000), { expirationTtl: 3600 }); } catch (e) { safeLog("app last put failed", String(e)); }
}
async function appLastGet(env, chatId) {
  try { return await env.STATE.get(appLastKey(chatId)); } catch (e) { return null; }
}
async function appTakeOver(env, chatId, text) {
  const prev = await appLastGet(env, chatId);
  const now = String(text || "").trim();
  const head = normAr(prev || "").slice(0, 20);
  const merged = (prev && head && !normAr(now).includes(head)) ? (prev + " " + now) : now;
  await startApp(env, chatId, merged.slice(0, 3000));
}
async function appFail(env, chatId, msg, why) {
  try { await env.STATE.put("apperr:" + chatId, JSON.stringify({ why: String(why || ""), msg: String(msg || ""), at: Date.now() }), { expirationTtl: 604800 }); } catch (e) {}
  await say(env, chatId, msg);
}

const APP_SYSTEM = `انت تحول كلام صاحب التطبيق لخطة تطبيق اندرويد حقيقي.
ترد بسطر JSON واحد بس، من غير اي كلام تاني ومن غير علامات كود.
الشكل بالظبط:
{"name":"اسم التطبيق","summary":"سطر واحد بيقول التطبيق بيعمل ايه","features":["ميزة اساسية","ميزة تانية"]}
الاسم قصير وواضح بالعربي. summary جملة واحدة. features من واحد لستة سطور، كل سطر ميزة حقيقية مطلوبة في الكلام، مش وصف عام. لو الكلام فيه تفاصيل زي مواقيت صلاة او تذكير او شاشة قفل اكتبها كميزة صريحة. مفيش روابط ولا اكواد.`;

function appsCtx(env) {
  return { repo: APPS_REPO, token: String(env.STEMS_APPS_TOKEN || "") };
}

async function appsBranch(env, name) {
  const ctx = appsCtx(env);
  const r = await ghFetch(env, "/repos/" + ctx.repo + "/git/ref/heads/main", null, ctx);
  const sha = r.ok && r.json && r.json.object && r.json.object.sha;
  if (!sha) return false;
  const c = await ghFetch(env, "/repos/" + ctx.repo + "/git/refs", { method: "POST", body: { ref: "refs/heads/" + name, sha } }, ctx);
  return c.ok || c.status === 422;
}

async function appsPut(env, branch, path, content, message, raw) {
  const ctx = appsCtx(env);
  const cur = await ghFetch(env, "/repos/" + ctx.repo + "/contents/" + ghPath(path) + "?ref=" + encodeURIComponent(branch), null, ctx);
  const body = { message: String(message || "app").slice(0, 200), content: raw ? String(content) : b64enc(content), branch };
  if (cur.ok && cur.json && cur.json.sha) body.sha = cur.json.sha;
  const r = await ghFetch(env, "/repos/" + ctx.repo + "/contents/" + ghPath(path), { method: "PUT", body }, ctx);
  return r.ok;
}

async function appsPR(env, branch, title, body) {
  const ctx = appsCtx(env);
  const r = await ghFetch(env, "/repos/" + ctx.repo + "/pulls", { method: "POST", body: { title: String(title || "app").slice(0, 200), head: branch, base: "main", body: String(body || "").slice(0, 2000) } }, ctx);
  return r.ok && r.json && r.json.html_url ? r.json.html_url : "";
}

async function appsDispatch(env, ref, inputs) {
  const ctx = appsCtx(env);
  const r = await ghFetch(env, "/repos/" + ctx.repo + "/actions/workflows/" + APPS_WORKFLOW + "/dispatches", { method: "POST", body: { ref, inputs } }, ctx);
  if (!r.ok) safeLog("apps dispatch failed", r.status);
  return r.ok;
}

function jsEsc(v) {
  return String(v).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n").replace(/\t/g, "\\t").replace(/\r/g, "");
}

function xmlEsc(v) {
  return String(v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// the whole app is a handful of plain files, written by the bot into its own repo:
// a real icon from a generated logo, a Material theme, right to left layout and
// two working screens (a list and a detail screen with a back button).
function appFiles(slug, spec, logo) {
  const s = String(slug).replace(/[^a-z0-9]/g, "") || "app";
  const pkg = "stems." + s;
  const name = String((spec && spec.name) || "تطبيق").trim().slice(0, 60) || "تطبيق";
  const title = String((spec && spec.title) || name).trim().slice(0, 120) || name;
  const body = String((spec && spec.body) || "").trim().slice(0, 1200);
  const items = Array.isArray(spec && spec.items) ? spec.items.map((x) => String(x).trim().slice(0, 200)).filter(Boolean).slice(0, 6) : [];
  const root = "apps/" + slug + "/";
  const hasLogo = !!(logo && logo.length);
  const itemsJava = items.length ? items.map((x) => '            "' + jsEsc(x) + '"').join(",\n") : "";
  const java = `package ${pkg};

import android.app.Activity;
import android.graphics.Color;
import android.graphics.drawable.GradientDrawable;
import android.os.Bundle;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

public class MainActivity extends Activity {

    private static final String TITLE = "${jsEsc(title)}";
    private static final String BODY = "${jsEsc(body)}";
    private static final String[] ITEMS = new String[] {
${itemsJava}
    };

    private static final int BRAND = Color.rgb(24, 96, 76);
    private static final int BRAND_DEEP = Color.rgb(14, 62, 49);
    private static final int INK = Color.rgb(22, 28, 36);
    private static final int INK_SOFT = Color.rgb(88, 99, 112);
    private static final int PAGE = Color.rgb(245, 247, 249);
    private static final int CARD = Color.WHITE;

    private float d;
    private ScrollView scroller;
    private int open = -1;

    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        d = getResources().getDisplayMetrics().density;
        scroller = new ScrollView(this);
        scroller.setBackgroundColor(PAGE);
        scroller.setLayoutDirection(View.LAYOUT_DIRECTION_RTL);
        setContentView(scroller);
        showHome();
    }

    private int dp(int v) {
        return (int) (v * d);
    }

    private TextView label(String text, int sp, int color, boolean bold) {
        TextView t = new TextView(this);
        t.setText(text);
        t.setTextSize(TypedValue.COMPLEX_UNIT_SP, sp);
        t.setTextColor(color);
        t.setLineSpacing(dp(4), 1f);
        if (bold) {
            t.setTypeface(t.getTypeface(), android.graphics.Typeface.BOLD);
        }
        return t;
    }

    private GradientDrawable panel(int fill, int radius) {
        GradientDrawable g = new GradientDrawable();
        g.setColor(fill);
        g.setCornerRadius(dp(radius));
        return g;
    }

    private View bar(String heading, boolean back) {
        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(Gravity.CENTER_VERTICAL);
        row.setBackgroundColor(BRAND);
        row.setPadding(dp(18), dp(18), dp(18), dp(18));
        row.setLayoutDirection(View.LAYOUT_DIRECTION_RTL);

        int logoId = getResources().getIdentifier("logo", "drawable", getPackageName());
        if (logoId != 0) {
            ImageView mark = new ImageView(this);
            mark.setImageResource(logoId);
            mark.setScaleType(ImageView.ScaleType.CENTER_CROP);
            mark.setBackground(panel(BRAND_DEEP, 16));
            mark.setClipToOutline(true);
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(dp(56), dp(56));
            lp.setMarginEnd(dp(14));
            mark.setLayoutParams(lp);
            row.addView(mark);
        }

        LinearLayout column = new LinearLayout(this);
        column.setOrientation(LinearLayout.VERTICAL);
        column.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        TextView head = label(heading, 21, Color.WHITE, true);
        column.addView(head);
        if (back) {
            TextView sub = label("اضغط رجوع للقائمة", 13, Color.rgb(206, 228, 220), false);
            sub.setPadding(0, dp(4), 0, 0);
            column.addView(sub);
        }
        row.addView(column);

        if (back) {
            TextView out = label("رجوع", 16, Color.WHITE, true);
            out.setPadding(dp(14), dp(10), dp(14), dp(10));
            out.setBackground(panel(BRAND_DEEP, 12));
            out.setOnClickListener(new View.OnClickListener() {
                @Override
                public void onClick(View v) {
                    showHome();
                }
            });
            row.addView(out);
        }
        return row;
    }

    private View card(View inside) {
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setBackground(panel(CARD, 16));
        box.setElevation(dp(2));
        box.setPadding(dp(16), dp(14), dp(16), dp(14));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.setMargins(dp(16), 0, dp(16), dp(12));
        box.setLayoutParams(lp);
        box.addView(inside);
        return box;
    }

    private void swap(View top, View rest) {
        LinearLayout page = new LinearLayout(this);
        page.setOrientation(LinearLayout.VERTICAL);
        page.setLayoutDirection(View.LAYOUT_DIRECTION_RTL);
        page.setBackgroundColor(PAGE);
        page.addView(top);
        if (rest != null) {
            page.addView(rest);
        }
        scroller.removeAllViews();
        scroller.addView(page);
        scroller.scrollTo(0, 0);
    }

    private void showHome() {
        open = -1;
        LinearLayout bodyBox = new LinearLayout(this);
        bodyBox.setOrientation(LinearLayout.VERTICAL);
        bodyBox.setPadding(0, dp(16), 0, dp(20));

        LinearLayout first = new LinearLayout(this);
        first.setOrientation(LinearLayout.VERTICAL);
        first.setPadding(0, 0, 0, dp(4));
        first.addView(label(TITLE, 24, INK, true));
        if (BODY.length() > 0) {
            TextView text = label(BODY, 16, INK_SOFT, false);
            text.setPadding(0, dp(8), 0, 0);
            first.addView(text);
        }
        bodyBox.addView(card(first));

        for (int i = 0; i < ITEMS.length; i++) {
            final int at = i;
            LinearLayout rowBox = new LinearLayout(this);
            rowBox.setOrientation(LinearLayout.HORIZONTAL);
            rowBox.setGravity(Gravity.CENTER_VERTICAL);
            TextView line = label(ITEMS[i], 17, INK, false);
            line.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
            rowBox.addView(line);
            TextView arrow = label("‹", 24, BRAND, true);
            arrow.setPadding(dp(10), 0, 0, 0);
            rowBox.addView(arrow);
            View box = card(rowBox);
            box.setOnClickListener(new View.OnClickListener() {
                @Override
                public void onClick(View v) {
                    showDetail(at);
                }
            });
            bodyBox.addView(box);
        }

        swap(bar(TITLE, false), bodyBox);
    }

    private void showDetail(int at) {
        if (at < 0 || at >= ITEMS.length) {
            showHome();
            return;
        }
        open = at;
        LinearLayout bodyBox = new LinearLayout(this);
        bodyBox.setOrientation(LinearLayout.VERTICAL);
        bodyBox.setPadding(0, dp(16), 0, dp(20));
        LinearLayout inside = new LinearLayout(this);
        inside.setOrientation(LinearLayout.VERTICAL);
        TextView head = label(ITEMS[at], 22, INK, true);
        inside.addView(head);
        TextView note = label(TITLE, 14, INK_SOFT, false);
        note.setPadding(0, dp(10), 0, 0);
        inside.addView(note);
        bodyBox.addView(card(inside));
        swap(bar(TITLE, true), bodyBox);
    }

    @Override
    public void onBackPressed() {
        if (open >= 0) {
            showHome();
            return;
        }
        super.onBackPressed();
    }
}
`;
  const files = [
    { path: root + "settings.gradle", content: "pluginManagement {\n    repositories {\n        google()\n        mavenCentral()\n    }\n}\ndependencyResolutionManagement {\n    repositories {\n        google()\n        mavenCentral()\n    }\n}\nrootProject.name = \"app\"\n" },
    { path: root + "build.gradle", content: "plugins {\n    id 'com.android.application' version '8.5.2'\n}\n\nandroid {\n    namespace '" + pkg + "'\n    compileSdk 34\n\n    defaultConfig {\n        applicationId '" + pkg + "'\n        minSdk 24\n        targetSdk 34\n        versionCode 1\n        versionName '1.0'\n    }\n\n    compileOptions {\n        sourceCompatibility JavaVersion.VERSION_17\n        targetCompatibility JavaVersion.VERSION_17\n    }\n}\n" },
    { path: root + "src/main/AndroidManifest.xml", content: '<?xml version="1.0" encoding="utf-8"?>\n<manifest xmlns:android="http://schemas.android.com/apk/res/android">\n\n    <application\n        android:allowBackup="true"\n        android:supportsRtl="true"\n        android:label="' + xmlEsc(name) + '"' + (hasLogo ? '\n        android:icon="@drawable/logo"' : '') + '\n        android:theme="@style/AppTheme">\n\n        <activity\n            android:name=".MainActivity"\n            android:exported="true">\n            <intent-filter>\n                <action android:name="android.intent.action.MAIN" />\n                <category android:name="android.intent.category.LAUNCHER" />\n            </intent-filter>\n        </activity>\n    </application>\n</manifest>\n' },
    { path: root + "src/main/res/values/styles.xml", content: '<?xml version="1.0" encoding="utf-8"?>\n<resources>\n    <style name="AppTheme" parent="@android:style/Theme.Material.Light.NoActionBar">\n        <item name="android:colorPrimary">#18604C</item>\n        <item name="android:colorPrimaryDark">#0E3E31</item>\n        <item name="android:colorAccent">#2E9E7E</item>\n        <item name="android:statusBarColor">#0E3E31</item>\n        <item name="android:navigationBarColor">#0E3E31</item>\n        <item name="android:windowBackground">#F5F7F9</item>\n    </style>\n</resources>\n' },
    { path: root + "src/main/java/" + pkg.replace(/\./g, "/") + "/MainActivity.java", content: java },
    { path: root + "spec.json", content: JSON.stringify(spec, null, 2) + "\n" },
  ];
  if (hasLogo) {
    files.push({ path: root + "src/main/res/drawable-nodpi/logo.jpg", content: bytesB64(logo), b64: true });
  }
  return files;
}

// ---- real app builder (v21): the model writes a complete working Android app in
// plain Java, the build runs on GitHub, and a failed build is retried with fixes.
const APP_CODE_MODELS = ["gemini-2.5-flash", "gemini-3.8-flash", "gemini-2.5-flash-lite"];

const APP_CODE_SYSTEM = [
  "You write complete, working Android apps in plain Java for an offline build machine.",
  "Rules you never break:",
  "1. Java only. No Kotlin. No androidx. No external libraries. Only android.* framework APIs and the Java standard library.",
  "2. compileSdk 34, minSdk 24, targetSdk 34, Java 17, Android Gradle Plugin 8.5.2, repositories google() and mavenCentral().",
  "3. The app must actually work: implement every feature the user asked for, keep state in SharedPreferences, and use AlarmManager plus Notification for reminders. No placeholder screens, no TODO, no coming soon, no lorem text.",
  "4. Arabic user interface, android:supportsRtl=true, RTL layout direction, touch targets at least 48dp, and a contentDescription on every clickable view so TalkBack reads it out.",
  "5. Build the UI in Java with android.widget views. XML layouts are allowed but not required.",
  "6. Guard every API newer than 24 with Build.VERSION.SDK_INT checks, and ask for runtime permissions you declare.",
  "Answer with one JSON object and nothing else, with no code fences:",
  '{"files":[{"path":"apps/SLUG/build.gradle","content":"..."}]}',
  "Every path starts with apps/SLUG/ where SLUG is the folder you are given. Always include build.gradle, settings.gradle, src/main/AndroidManifest.xml and src/main/java/PACKAGE/MainActivity.java. Keep the whole app under 700 lines."
].join("\n");

const APP_CODE_EXAMPLE = [
  "package stems.demo;",
  "",
  "import android.app.Activity;",
  "import android.content.SharedPreferences;",
  "import android.graphics.Color;",
  "import android.graphics.drawable.GradientDrawable;",
  "import android.os.Bundle;",
  "import android.util.TypedValue;",
  "import android.view.View;",
  "import android.view.ViewGroup;",
  "import android.widget.LinearLayout;",
  "import android.widget.ScrollView;",
  "import android.widget.TextView;",
  "",
  "public class MainActivity extends Activity {",
  "",
  "    private float d;",
  "    private SharedPreferences prefs;",
  "    private TextView count;",
  "    private int taps;",
  "",
  "    @Override",
  "    protected void onCreate(Bundle saved) {",
  "        super.onCreate(saved);",
  "        d = getResources().getDisplayMetrics().density;",
  "        prefs = getSharedPreferences(\"app\", MODE_PRIVATE);",
  "        taps = prefs.getInt(\"taps\", 0);",
  "        ScrollView sc = new ScrollView(this);",
  "        sc.setLayoutDirection(View.LAYOUT_DIRECTION_RTL);",
  "        LinearLayout root = new LinearLayout(this);",
  "        root.setOrientation(LinearLayout.VERTICAL);",
  "        root.setPadding(dp(18), dp(22), dp(18), dp(22));",
  "        sc.addView(root, new ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));",
  "        setContentView(sc);",
  "        count = new TextView(this);",
  "        count.setTextSize(TypedValue.COMPLEX_UNIT_SP, 22);",
  "        count.setTextColor(Color.rgb(22, 28, 36));",
  "        count.setText(\"العدد: \" + taps);",
  "        count.setContentDescription(\"العدد الحالي \" + taps);",
  "        root.addView(count);",
  "        TextView btn = new TextView(this);",
  "        btn.setText(\"زود واحد\");",
  "        btn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 18);",
  "        btn.setTextColor(Color.WHITE);",
  "        btn.setPadding(dp(20), dp(14), dp(20), dp(14));",
  "        btn.setMinHeight(dp(48));",
  "        GradientDrawable bg = new GradientDrawable();",
  "        bg.setColor(Color.rgb(24, 96, 76));",
  "        bg.setCornerRadius(dp(16));",
  "        btn.setBackground(bg);",
  "        btn.setContentDescription(\"زود العدد واحد\");",
  "        btn.setOnClickListener(new View.OnClickListener() {",
  "            @Override",
  "            public void onClick(View v) {",
  "                taps++;",
  "                prefs.edit().putInt(\"taps\", taps).apply();",
  "                count.setText(\"العدد: \" + taps);",
  "                count.setContentDescription(\"العدد الحالي \" + taps);",
  "            }",
  "        });",
  "        root.addView(btn);",
  "    }",
  "",
  "    private int dp(int v) {",
  "        return (int) (v * d);",
  "    }",
  "}"
].join("\n");

function appSlugPath(slug, p) {
  return String(p || "").replace(/^\/+/, "").replace(/\\/g, "/");
}

async function gemText(env, system, user, maxTokens) {
  const key = await gemKey(env);
  if (!key) return null;
  for (const m of APP_CODE_MODELS) {
    try {
      const r = await fetchRetry("https://generativelanguage.googleapis.com/v1beta/models/" + m + ":generateContent?key=" + encodeURIComponent(key), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: system }] },
          contents: [{ role: "user", parts: [{ text: user }] }],
          generationConfig: { temperature: 0.35, maxOutputTokens: maxTokens || 8192 },
        }),
      }, "gem text");
      if (!r.ok) { safeLog("gem text http", m, r.status); continue; }
      const j = await r.json();
      const parts = (j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts) || [];
      const out = parts.map((p) => p.text || "").join("");
      if (String(out).trim()) return out;
    } catch (e) {
      safeLog("gem text failed", m, scrubKey(String((e && e.message) || e)));
    }
  }
  return null;
}

function filesFromJson(out) {
  const t = String(out || "");
  const a = t.indexOf("{");
  const b = t.lastIndexOf("}");
  if (a < 0 || b <= a) return null;
  let j = null;
  try { j = JSON.parse(t.slice(a, b + 1)); } catch (e) { return null; }
  const list = Array.isArray(j && j.files) ? j.files : null;
  if (!list) return null;
  const out2 = [];
  for (const f of list) {
    const p = appSlugPath("", f && f.path);
    const c = f && f.content;
    if (!p || typeof c !== "string") continue;
    out2.push({ path: p, content: c });
  }
  return out2.length ? out2 : null;
}

const APP_ALLOWED = /\.(gradle|xml|java|properties|txt)$/i;

function appClean(slug, files) {
  const root = "apps/" + slug + "/";
  const keep = [];
  let total = 0;
  for (const f of files || []) {
    let p = String(f.path || "").replace(/^\.?\//, "");
    if (!p.startsWith(root)) p = root + p.replace(/^apps\/[^/]+\//, "");
    if (!p.startsWith(root) || p.indexOf("..") >= 0 || p.length > 180) continue;
    if (!APP_ALLOWED.test(p)) continue;
    const c = String(f.content || "");
    if (!c || c.length > 90000) continue;
    if (/androidx\.|android\.support\.|import\s+kotlin|kotlinx\./.test(c)) continue;
    total += c.length;
    if (total > 200000) break;
    keep.push({ path: p, content: c });
  }
  return keep;
}

function appHasMain(slug, files) {
  const root = "apps/" + slug + "/src/main/java/";
  return (files || []).some((f) => f.path.startsWith(root) && /MainActivity\.java$/.test(f.path));
}

function appBaseFiles(slug, name) {
  const pkg = "stems." + String(slug).replace(/[^a-z0-9]/g, "");
  return [
    { path: "apps/" + slug + "/settings.gradle", content: "pluginManagement {\n    repositories {\n        google()\n        mavenCentral()\n    }\n}\ndependencyResolutionManagement {\n    repositories {\n        google()\n        mavenCentral()\n    }\n}\nrootProject.name = \"app\"\n" },
    { path: "apps/" + slug + "/build.gradle", content: "plugins {\n    id 'com.android.application' version '8.5.2'\n}\n\nandroid {\n    namespace '" + pkg + "'\n    compileSdk 34\n\n    defaultConfig {\n        applicationId '" + pkg + "'\n        minSdk 24\n        targetSdk 34\n        versionCode 1\n        versionName '1.0'\n    }\n\n    compileOptions {\n        sourceCompatibility JavaVersion.VERSION_17\n        targetCompatibility JavaVersion.VERSION_17\n    }\n}\n" },
  ];
}

function appPlanText(plan) {
  const p = plan || {};
  const lines = [];
  lines.push("App name: " + String(p.name || "تطبيق"));
  if (p.summary) lines.push("What it does: " + String(p.summary));
  const feats = Array.isArray(p.features) ? p.features.map((x) => String(x)).filter(Boolean) : [];
  if (feats.length) lines.push("Features to implement, all of them: " + feats.join(" | "));
  if (p.request) lines.push("The user's own words: " + String(p.request).slice(0, 900));
  return lines.join("\n");
}

async function appCode(env, slug, plan, prior, reason) {
  const user = [
    "App folder slug: " + slug,
    appPlanText(plan),
    "Write the complete app now, as the JSON object.",
    prior && prior.length ? "The current files are below. Fix what makes the build fail and return the whole set of files again.\nBUILD ERROR:\n" + String(reason || "").slice(0, 1600) : "",
    prior && prior.length ? prior.map((f) => "----- " + f.path + "\n" + f.content).join("\n") : "",
    "Style reference for a screen built in Java, follow this shape:\n" + APP_CODE_EXAMPLE,
  ].filter(Boolean).join("\n\n");
  let out = await gemText(env, APP_CODE_SYSTEM, user, 8192);
  let files = out ? filesFromJson(out) : null;
  if (!files) {
    const model = CHAT_MODELS.find((x) => x.code === "c") || CHAT_MODELS[0];
    try {
      const r = await aiChat(env, model, {
        messages: [{ role: "system", content: APP_CODE_SYSTEM }, { role: "user", content: user.slice(0, 12000) }],
        max_tokens: 8192,
        temperature: 0.3,
        chat_template_kwargs: { enable_thinking: false },
      });
      out = String((r && (r.response || (r.choices && r.choices[0] && r.choices[0].message && r.choices[0].message.content))) || "");
      files = filesFromJson(out);
    } catch (e) {
      safeLog("app code ai failed", String(e));
    }
  }
  if (!files) return null;
  let clean = appClean(slug, files);
  const base = appBaseFiles(slug, plan && plan.name);
  const have = new Set(clean.map((f) => f.path));
  for (const b of base) if (!have.has(b.path)) clean.push(b);
  if (!appHasMain(slug, clean)) return null;
  return appFixGradle(slug, clean);
}

// the model's own gradle files do not build: keep its java and manifest, but pin the
// two gradle files we know build, and drop an icon that points at an android system drawable
function appFixGradle(slug, files) {
  const root = "apps/" + slug + "/";
  const gradlePath = root + "build.gradle";
  const old = files.find((f) => f.path === gradlePath);
  let pkg = "";
  if (old) {
    const m = /namespace\s+['"]([^'"]+)['"]/.exec(String(old.content)) || /applicationId\s+['"]([^'"]+)['"]/.exec(String(old.content));
    if (m) pkg = m[1];
  }
  if (!pkg) {
    const jf = files.find((f) => /\/src\/main\/java\/.+\/MainActivity\.java$/.test(f.path));
    if (jf) pkg = jf.path.slice((root + "src/main/java/").length).replace(/\/MainActivity\.java$/, "").split("/").filter(Boolean).join(".");
  }
  pkg = String(pkg || ("stems." + String(slug).replace(/[^a-z0-9]/g, ""))).replace(/[^A-Za-z0-9_.]/g, "");
  const out = [];
  for (const f of files) {
    if (f.path === gradlePath || f.path === root + "settings.gradle") continue;
    if (f.path === root + "src/main/AndroidManifest.xml") {
      out.push({ path: f.path, content: String(f.content).replace(/\s+android:(?:round)?icon="@android:[^"]*"/gi, "") });
      continue;
    }
    out.push(f);
  }
  for (const b of appBaseFiles(slug, null)) {
    out.push({ path: b.path, content: b.content.replace(/namespace '[^']*'/, "namespace '" + pkg + "'").replace(/applicationId '[^']*'/, "applicationId '" + pkg + "'") });
  }
  return out;
}

async function appSpec(env, text) {
  const model = CHAT_MODELS.find((x) => x.code === CHAT_DEFAULT) || CHAT_MODELS[0];
  let out = "";
  try {
    const r = await aiChat(env, model, {
      messages: [{ role: "system", content: APP_SYSTEM }, { role: "user", content: String(text).slice(0, 1500) }],
      max_tokens: 700,
      temperature: 0.3,
      chat_template_kwargs: { enable_thinking: false },
    });
    out = String((r && (r.response || (r.choices && r.choices[0] && r.choices[0].message && r.choices[0].message.content))) || "");
  } catch (e) {
    safeLog("app plan failed", String(e));
    return null;
  }
  const m = /\{[\s\S]*\}/.exec(out);
  let j = null;
  if (m) { try { j = JSON.parse(m[0]); } catch (e) { j = null; } }
  if (!j) {
    const raw = String(text || "").replace(/\s+/g, " ").trim();
    if (!raw) return null;
    return { name: raw.split(" ").slice(0, 4).join(" ").slice(0, 40) || "تطبيق", summary: raw.slice(0, 300), features: [], request: raw.slice(0, 900), guessed: true };
  }
  const name = String(j.name || "").trim().slice(0, 60);
  if (!name) {
    const raw = String(text || "").replace(/\s+/g, " ").trim();
    if (!raw) return null;
    return { name: raw.split(" ").slice(0, 4).join(" ").slice(0, 40) || "تطبيق", summary: raw.slice(0, 300), features: [], request: raw.slice(0, 900), guessed: true };
  }
  const features = Array.isArray(j.features) ? j.features.map((x) => String(x).trim().slice(0, 160)).filter(Boolean).slice(0, 6) : [];
  return { name, summary: String(j.summary || "").trim().slice(0, 400), features, request: String(text || "").slice(0, 900) };
}

async function appFailLine(env, reason) {
  if (!reason) return "اللوج مش واضح. جرب تاني أو غير الطلب شوية.";
  const model = CHAT_MODELS.find((x) => x.code === CHAT_DEFAULT) || CHAT_MODELS[0];
  try {
    const r = await aiChat(env, model, {
      messages: [
        { role: "system", content: "انت تترجم سبب فشل بناء تطبيق أندرويد لسطر عربي واحد بسيط لصاحب التطبيق. سطر واحد بس، من غير أكواد ولا مسارات ولا رموز ولا إيموجي. لو السبب مش واضح قول إن البناء فشل ومش عارف السبب بالظبط." },
        { role: "user", content: String(reason).slice(0, 400) },
      ],
      max_tokens: 120,
      temperature: 0.2,
      chat_template_kwargs: { enable_thinking: false },
    });
    const t = String((r && (r.response || (r.choices && r.choices[0] && r.choices[0].message && r.choices[0].message.content))) || "").replace(/\s+/g, " ").trim();
    if (t) return t.slice(0, 300);
  } catch (e) {
    safeLog("app fail line failed", String(e));
  }
  return reason;
}

async function startApp(env, chatId, text) {
  if (!(await flagOn(env, "flag:app"))) { await say(env, chatId, FLAG_OFF_APP); return; }
  await appLastPut(env, chatId, text);
  await say(env, chatId, APP_START);
  const spec = await appSpec(env, text);
  if (!spec) { await say(env, chatId, APP_BAD); return; }
  const id = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  try {
    await env.STATE.put("ap:" + id, JSON.stringify({ spec, at: Date.now() }), { expirationTtl: 3600 });
  } catch (e) {
    safeLog("app pending failed", String(e));
    await say(env, chatId, APP_BAD);
    return;
  }
  const lines = ["التطبيق: " + spec.name];
  if (spec.summary) lines.push("بيعمل ايه: " + spec.summary);
  if (spec.features && spec.features.length) lines.push("المميزات:" + String.fromCharCode(10) + "- " + spec.features.join(String.fromCharCode(10) + "- "));
  if (spec.guessed) lines.push("فهمت طلبك كده من كلامك. لو فيه تفصيل ناقص اكتبهولي، ولو تمام اضغط ينفّذ.");
  lines.push("هبنيه تطبيق اندرويد كامل يشتغل على الموبايل. لو موافق اضغط ينفّذ.");
  await say(env, chatId, lines.join("\n").slice(0, 3900), {
    inline_keyboard: [[{ text: "ينفّذ", callback_data: "ap:yes:" + id }, { text: "ألغِ", callback_data: "ap:no:" + id }]],
  });
}

async function buildApp(env, chatId, rec) {
  await say(env, chatId, "ماشي، بجهز التطبيق.");
  const plan = (rec && rec.plan) || {};
  const slug = "app-" + Date.now().toString(36);
  const branch = "bot/" + slug;
  const made = await appsBranch(env, branch);
  if (!made) { await appFail(env, chatId, "مقدرتش أجهز الفرع في مستودع التطبيقات. جرب تاني بعد شوية.", "branch"); return; }
  let files = null;
  try { files = await appCode(env, slug, plan, null, null); } catch (e) { safeLog("app code failed", String(e)); }
  if (!files || !files.length) {
    safeLog("app code fallback", slug);
    files = appFiles(slug, { name: plan.name, title: plan.summary || plan.name, body: (plan.features || []).join(String.fromCharCode(10)), items: (plan.features || []).slice(0, 6) }, null);
  }
  let wrote = 0;
  for (const f of files) {
    let done = false;
    try { done = await appsPut(env, branch, f.path, f.content, "app: " + String(plan.name || slug).slice(0, 60)); } catch (e) { safeLog("app put failed", f.path, String(e)); }
    if (done) wrote++;
  }
  if (!wrote) { await appFail(env, chatId, "مقدرتش أكتب ملفات التطبيق في المستودع. جرب تاني بعد شوية.", "write"); return; }
  let url = "";
  try {
    url = await appsPR(env, branch, "تطبيق: " + String(plan.name || slug).slice(0, 80), "تطبيق اتبنى من البوت.\n\nالاسم: " + String(plan.name || "") + "\n" + String(plan.summary || ""));
  } catch (e) { safeLog("app pr failed", String(e)); }
  const token = (crypto.randomUUID() + crypto.randomUUID()).replace(/-/g, "");
  try {
    await env.STATE.put("u:" + token, JSON.stringify({ chat: String(chatId), slug, name: String(plan.name || ""), plan, code: files, attempt: 1 }), { expirationTtl: 7200 });
  } catch (e) {
    safeLog("app token failed", String(e));
    await appFail(env, chatId, "مقدرتش أجهز الطلب. جرب تاني بعد شوية.", "token");
    return;
  }
  const fired = await appsDispatch(env, branch, { slug, token, hook: WORKER_ORIGIN });
  if (!fired) { await appFail(env, chatId, "التطبيق اتكتب في الفرع بس البناء مابدأش. جرب تاني بعد شوية.", "dispatch"); return; }
  await say(env, chatId, APP_GO + (url ? "\n\nالتغيير في الفرع " + branch + " وطلب الدمج مفتوح:\n" + url : ""));
}

// ---- one file at a time: he sends a file, says what to change, approves, gets it back
const FILE_START = "استلمت الملف. قولي عايز تغيّر فيه إيه وأنا أوريك التغيير قبل ما أعمله.";
const FILE_BAD = "مقدرتش أجهز التغيير من كلامك. اكتبلي التغيير المطلوب في سطر واضح وأنا أوريك النتيجة قبل ما أعمله.";
const FILE_GONE = "الملف ده انتهت صلاحيته. ابعته تاني وأنا أعدله.";
const FILE_EDIT_BIG = "الملف ده كبير على التعديل. أقدر أعدل ملفات لحد ٣٠ ألف حرف.";
const FILE_EDIT_MAX = 30000;
const FILE_ASK = "عايز تغيّر فيه إيه؟ اكتبلي التغيير وأنا أوريك اللي هيتغير قبل ما أعمله. لو مش عايز حاجة اكتب /cancel.";
const FILE_WAIT = "ثانية واحدة، بجهز التعديل.";

const FILE_SYSTEM = `انت بتعدل ملف كود بيبعتهولك صاحبه. هتقرا الملف وكلامه عن التغيير اللي عايزه.
ترد بالصيغة دي بالظبط ومن غير أي كلام تاني:
WHY: سطر واحد بالعربي المصري بيقول غيّرت إيه
FIND:
النص القديم بالحرف زي ما هو في الملف
TO:
النص الجديد
END
لو محتاج أكتر من تعديل كرر FIND/TO/END لكل تعديل. النص القديم لازم يبقى موجود بالحرف مرة واحدة في الملف. متكتبش أي شرح بره الصيغة دي ومتكتبش الملف كله.`;

function looksText(name, mime) {
  const m = String(mime || "").toLowerCase();
  if (m.indexOf("text/") === 0) return true;
  if (/json|javascript|xml|yaml|python|sql|shell|x-sh|x-python/.test(m)) return true;
  return /\.(js|mjs|cjs|ts|tsx|jsx|py|html|htm|css|json|md|txt|yml|yaml|java|kt|c|h|cpp|cs|php|rb|go|rs|sh|sql|xml|ini|toml|cfg|conf|gradle)$/i.test(String(name || ""));
}

async function tgFileText(env, fileId) {
  const info = await tgJson(env, "getFile", { file_id: String(fileId) });
  const path = info && info.result && info.result.file_path;
  if (!path) return null;
  let r = null;
  try { r = await fetch("https://api.telegram.org/file/bot" + env.TELEGRAM_BOT_TOKEN + "/" + path); } catch (e) { return null; }
  if (!r || !r.ok) return null;
  let buf = null;
  try { buf = await r.arrayBuffer(); } catch (e) { return null; }
  if (!buf || !buf.byteLength) return null;
  try { return new TextDecoder().decode(buf); } catch (e) { return null; }
}

function parseEdits(out) {
  const txt = String(out || "");
  const whyM = /WHY\s*:\s*([^\n]+)/i.exec(txt);
  const why = whyM ? whyM[1].trim() : "";
  const edits = [];
  const re = /FIND\s*:\s*\n([\s\S]*?)\n\s*TO\s*:\s*\n([\s\S]*?)\n\s*END\b/gi;
  let m;
  while ((m = re.exec(txt))) {
    const f = m[1];
    const r = m[2];
    if (f.length && f !== r) edits.push({ find: f, replace: r });
  }
  if (!edits.length) return null;
  return { why, edits };
}

async function sendDocText(env, chatId, name, content) {
  const buf = new TextEncoder().encode(content);
  if (env.__capture) {
    env.__capture.push({ chat: String(chatId), text: "[document] " + name, bytes: buf.byteLength, body: content, buttons: null });
    return true;
  }
  const fd = new FormData();
  fd.append("chat_id", String(chatId));
  fd.append("document", new Blob([buf], { type: "text/plain; charset=utf-8" }), String(name || "file.txt"));
  const res = await tgCore(env, "sendDocument", fd);
  if (!res.ok) { safeLog("file sendDocument failed", res.status, res.desc); return false; }
  return true;
}

async function startFileEdit(env, chatId, id, ask) {
  let rec = null;
  try { rec = await env.STATE.get("pf:" + id, "json"); } catch (e) {}
  if (!rec || !rec.content) { await say(env, chatId, FILE_GONE); return; }
  await say(env, chatId, FILE_WAIT);
  const code = (await getChatPref(env)) || CHAT_DEFAULT;
  const model = CHAT_MODELS.find((x) => x.code === code) || CHAT_MODELS[0];
  let out = "";
  try {
    const r = await aiChat(env, model, {
      messages: [
        { role: "system", content: FILE_SYSTEM },
        { role: "user", content: "الملف اسمه " + String(rec.name || "file") + ":\n" + String(rec.content).slice(0, 30000) + "\n\nالتغيير المطلوب: " + String(ask || "").slice(0, 800) },
      ],
      max_tokens: 1500,
      temperature: 0.2,
    });
    out = String((r && (r.response || (r.choices && r.choices[0] && r.choices[0].message && r.choices[0].message.content))) || "");
  } catch (e) { safeLog("file edit model failed", String(e)); }
  const plan = parseEdits(out);
  if (!plan) { await say(env, chatId, FILE_BAD); return; }
  let content = String(rec.content);
  const shown = [];
  for (const e of plan.edits) {
    const at = content.indexOf(e.find);
    if (at < 0 || content.indexOf(e.find, at + 1) >= 0) { await say(env, chatId, FILE_BAD); return; }
    shown.push(e);
    content = content.slice(0, at) + e.replace + content.slice(at + e.find.length);
  }
  const id2 = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  try {
    await env.STATE.put("pfd:" + id2, JSON.stringify({ name: String(rec.name || "file.txt"), content, why: plan.why, at: Date.now() }), { expirationTtl: 3600 });
  } catch (e) {
    safeLog("file pending failed", String(e));
    await say(env, chatId, FILE_BAD);
    return;
  }
  const lines = [];
  if (plan.why) lines.push(plan.why);
  for (const e of shown.slice(0, 4)) {
    lines.push("قبل: " + e.find.replace(/\s+/g, " ").trim().slice(0, 200));
    lines.push("بعد: " + e.replace.replace(/\s+/g, " ").trim().slice(0, 200));
  }
  lines.push("هبعتلك الملف بعد التعديل لو موافق. اضغط ينفّذ.");
  await say(env, chatId, lines.join("\n").slice(0, 3900), {
    inline_keyboard: [[{ text: "ينفّذ", callback_data: "pf:yes:" + id2 }, { text: "ألغِ", callback_data: "pf:no:" + id2 }]],
  });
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

// ---- quick tools: time, calculate, translate, weather. Bounded input, real source, honest failure.
const QT_CITIES = [
  ["القاهرة", "Africa/Cairo"], ["الرياض", "Asia/Riyadh"], ["مكة", "Asia/Riyadh"], ["جدة", "Asia/Riyadh"],
  ["المدينة", "Asia/Riyadh"], ["دبي", "Asia/Dubai"], ["ابوظبي", "Asia/Dubai"], ["الدوحة", "Asia/Qatar"],
  ["الكويت", "Asia/Kuwait"], ["المنامة", "Asia/Bahrain"], ["مسقط", "Asia/Muscat"], ["عمان", "Asia/Amman"],
  ["بيروت", "Asia/Beirut"], ["بغداد", "Asia/Baghdad"], ["الخرطوم", "Africa/Khartoum"], ["تونس", "Africa/Tunis"],
  ["الجزائر", "Africa/Algiers"], ["الرباط", "Africa/Casablanca"], ["اسطنبول", "Europe/Istanbul"],
  ["لندن", "Europe/London"], ["باريس", "Europe/Paris"], ["برلين", "Europe/Berlin"], ["روما", "Europe/Rome"],
  ["نيويورك", "America/New_York"], ["واشنطن", "America/New_York"], ["لوس انجلوس", "America/Los_Angeles"]
];

const QT_FAIL_CALC = "مش قادر أحسب التعبير ده. اكتبه بأرقام وعمليات بسيطة زي 12*8+3.";
const QT_FAIL_W = "الطقس مش متاح دلوقتي. جرب تاني بعد شوية.";

function qtNorm(s) {
  return String(s || "").split("أ").join("ا").split("إ").join("ا").split("آ").join("ا").split("ة").join("ه").trim();
}

function qtCity(t) {
  const n = qtNorm(t);
  for (let i = 0; i < QT_CITIES.length; i++) {
    if (n.indexOf(qtNorm(QT_CITIES[i][0])) > -1) return QT_CITIES[i];
  }
  return null;
}

const QT_DAYS = ["الأحد", "الاثنين", "الثلاثاء", "الأربعاء", "الخميس", "الجمعة", "السبت"];
const QT_MONTHS = ["يناير", "فبراير", "مارس", "أبريل", "مايو", "يونيو", "يوليو", "أغسطس", "سبتمبر", "أكتوبر", "نوفمبر", "ديسمبر"];
const QT_DAYKEY = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function qtArDigits(x) {
  const d = "٠١٢٣٤٥٦٧٨٩";
  return String(x).split("").map(function (c) { return (c >= "0" && c <= "9") ? d[Number(c)] : c; }).join("");
}

function qtClock(zone) {
  try {
    const f = new Intl.DateTimeFormat("en-GB", { timeZone: zone, weekday: "short", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
    const p = {};
    const parts = f.formatToParts(new Date());
    for (let i = 0; i < parts.length; i++) p[parts[i].type] = parts[i].value;
    const wd = QT_DAYKEY[p.weekday];
    const day = Number(p.day);
    const mon = Number(p.month);
    let hh = Number(p.hour);
    const mm = p.minute;
    if (!(wd >= 0) || !(day >= 1) || !(mon >= 1)) return null;
    const suffix = hh < 12 ? "ص" : "م";
    let h12 = hh % 12;
    if (h12 === 0) h12 = 12;
    return QT_DAYS[wd] + " " + qtArDigits(day) + " " + QT_MONTHS[mon - 1] + " الساعة " + qtArDigits(h12) + ":" + qtArDigits(mm) + " " + suffix;
  } catch (e) {
    return null;
  }
}

function qtCalc(input) {
  const t = String(input || "").split(" ").join("").split(String.fromCharCode(9)).join("");
  if (!t || t.length > 120) return null;
  for (let k = 0; k < t.length; k++) {
    if ("0123456789+*/%().-".indexOf(t[k]) === -1) return null;
  }
  let i = 0;
  function factor() {
    if (t[i] === "(") {
      i++;
      const v = expr();
      if (t[i] !== ")") throw new Error("bad");
      i++;
      return v;
    }
    if (t[i] === "-") { i++; return -factor(); }
    if (t[i] === "+") { i++; return factor(); }
    let s = "";
    while (i < t.length && ((t[i] >= "0" && t[i] <= "9") || t[i] === ".")) { s += t[i]; i++; }
    if (!s || s === ".") throw new Error("bad");
    return parseFloat(s);
  }
  function term() {
    let v = factor();
    while (t[i] === "*" || t[i] === "/" || t[i] === "%") {
      const op = t[i];
      i++;
      const r = factor();
      if ((op === "/" || op === "%") && r === 0) throw new Error("zero");
      if (op === "*") v = v * r;
      else if (op === "/") v = v / r;
      else v = v % r;
    }
    return v;
  }
  function expr() {
    let v = term();
    while (t[i] === "+" || t[i] === "-") {
      const op = t[i];
      i++;
      const r = term();
      v = op === "+" ? v + r : v - r;
    }
    return v;
  }
  try {
    const v = expr();
    if (i !== t.length || !isFinite(v)) return null;
    return String(Math.round(v * 1e10) / 1e10);
  } catch (e) {
    return null;
  }
}

const QT_WCODE = {
  0: "صافي", 1: "صافي تقريبا", 2: "غيوم خفيفة", 3: "غيوم", 45: "شبورة", 48: "شبورة",
  51: "رذاذ خفيف", 53: "رذاذ", 55: "رذاذ غزير", 61: "مطر خفيف", 63: "مطر", 65: "مطر غزير",
  71: "تلج خفيف", 73: "تلج", 75: "تلج غزير", 80: "زخات مطر", 81: "زخات مطر", 82: "زخات قوية",
  95: "عاصفة رعدية", 96: "عاصفة رعدية", 99: "عاصفة رعدية قوية"
};

async function qtWeather(city) {
  const name = city || "القاهرة";
  try {
    const g = await fetch("https://geocoding-api.open-meteo.com/v1/search?count=1&language=ar&name=" + encodeURIComponent(name), { headers: { "user-agent": UA } });
    if (!g.ok) return null;
    const gj = await g.json();
    const hit = gj && gj.results && gj.results[0];
    if (!hit) return null;
    const w = await fetch("https://api.open-meteo.com/v1/forecast?latitude=" + hit.latitude + "&longitude=" + hit.longitude + "&current=temperature_2m,relative_humidity_2m,wind_speed_10m,weather_code&timezone=auto", { headers: { "user-agent": UA } });
    if (!w.ok) return null;
    const wj = await w.json();
    const c = wj && wj.current;
    if (!c || c.temperature_2m == null) return null;
    const desc = QT_WCODE[Number(c.weather_code)] || "حالة مش معروفة";
    return "الطقس في " + String(hit.name || name) + ": " + desc + "، الحرارة " + String(Math.round(Number(c.temperature_2m))) + " درجة، الرطوبة " + String(Math.round(Number(c.relative_humidity_2m))) + " في المية، الريح " + String(Math.round(Number(c.wind_speed_10m))) + " كيلو في الساعة.";
  } catch (e) {
    return null;
  }
}

function qtIsArabic(s) {
  const t = String(s || "");
  let ar = 0;
  for (let i = 0; i < t.length; i++) {
    const c = t.charCodeAt(i);
    if (c >= 1536 && c <= 1791) ar++;
  }
  return ar > t.length / 4;
}

async function quickTool(env, raw) {
  const t = String(raw || "").trim();
  if (!t || t.length > 400) return null;
  const n = qtNorm(t);
  // weather
  if (n.indexOf("الطقس") === 0 || n.indexOf("الجو") === 0 || n.indexOf("weather") === 0) {
    const city = qtCity(t);
    const w = await qtWeather(city ? city[0] : null);
    return w || QT_FAIL_W;
  }
  // time
  if (n.indexOf("الوقت") === 0 || n.indexOf("الساعه") === 0 || n.indexOf("التاريخ") === 0 || n.indexOf("تاريخ اليوم") === 0 || n.indexOf("الساعه كام") > -1) {
    const city = qtCity(t);
    const zone = city ? city[1] : "Africa/Cairo";
    const label = city ? city[0] : "القاهرة";
    const v = qtClock(zone);
    if (!v) return "مش قادر أجيب الوقت دلوقتي. جرب تاني بعد شوية.";
    return "الوقت في " + label + ": " + v + ".";
  }

  // calculate
  const calcBody = t.replace(/^(احسب|احسبلي|احسب لي|كام|كم|calc) */i, "").trim();
  let hasDigit = false;
  let hasOp = false;
  for (let i = 0; i < calcBody.length; i++) {
    const c = calcBody[i];
    if (c >= "0" && c <= "9") hasDigit = true;
    if ("+*/%-".indexOf(c) > -1) hasOp = true;
  }
  if (hasDigit && hasOp) {
    const v = qtCalc(calcBody);
    if (v) return "الناتج " + v + ".";
    return QT_FAIL_CALC;
  }
  return null;
}

async function chatReply(env, chatId, text) {
  const quick = await quickTool(env, text);
  if (quick) { await say(env, chatId, quick); return; }
  const key = "h:" + chatId;
  let history = [];
  try {
    const saved = await env.STATE.get(key, "json");
    if (Array.isArray(saved)) history = saved;
  } catch (e) {
    safeLog("chat history read failed", String(e));
  }
  // a key he pasted must never sit in the history or reach the model
  history = history.map(function (m) {
    const c = String((m && m.content) || "");
    return { role: (m && m.role) || "user", content: isGemKey(c.trim()) ? "[key]" : c };
  });
  let memExtra = "";
  try {
    const facts = (await env.STATE.get("facts:" + chatId, "json")) || [];
    const sum = await env.STATE.get("sum:" + chatId, "json");
    const bits = [];
    if (facts.length) bits.push("حاجات قالها عن نفسه أو عن شغله، اعتبرها صح: " + facts.slice(0, 20).join(" | "));
    if (sum && sum.text) bits.push("ملخص الكلام اللي فات: " + String(sum.text).slice(0, 600));
    if (bits.length) memExtra = bits.join("\n");
  } catch (e) {
    safeLog("memory read failed", String(e));
  }
  const code = (await getChatPref(env)) || CHAT_DEFAULT;
  const model = CHAT_MODELS.find((x) => x.code === code) || CHAT_MODELS[0];
  let answer = "";
  const notes = [];
  const plan = {};
  const pending = [];
  let sentFile = false;
  let lastTool = "";
  let lastFound = "";
  if (PLATFORM.test(text) || PLATFORM_WORD.test(text) || (SONG_WORD.test(text) && SEND_WORD.test(text) && !CLIP_TALK.test(text))) notes.push(CLIP_NOTE);
  for (let round = 0; round < 4 && !answer; round++) {
    let draft = "";
    for (const lim of CHAT_LIMITS) {
      try {
        draft = await runWithTyping(env, chatId, () => runChat(env, model.id, history, text, lim, notes, memExtra));
        if (!draft && String(model.id).startsWith("gem:")) {
          const fb = CHAT_MODELS.find((x) => x.code === "g") || CHAT_MODELS[0];
          draft = await runWithTyping(env, chatId, () => runChat(env, fb.id, history, text, lim, notes, memExtra));
        }
        if (draft) break;
      } catch (e) {
        safeLog("ai failed", model.id, lim, String(e));
      }
    }
    if (!draft) break;
    draft = normDraft(draft);
    const ed = EDIT_TOOL.exec(draft);
    const nf = ed ? null : NEW_TOOL.exec(draft);
    const ct = (ed || nf) ? null : CODE_TOOL.exec(draft);
    const tool = (ed || nf || ct) ? null : TOOL_LINE.exec(draft);
    if (!ed && !nf && !ct && !tool) {
      answer = draft;
      break;
    }
    if (ed || nf) {
      const path = safePath(ed ? ed[1] : nf[1]);
      if (!path) {
        notes.push("المسار مش مقبول. اكتب مسار جوه المستودع من غير مسافات ولا نقط.");
        continue;
      }
      let cur = plan[path];
      if (cur === undefined) {
        try { cur = await repoRead(env, path); } catch (e) { cur = null; }
      }
      if (ed) {
        const find = ed[2];
        const repl = ed[3];
        if (cur === null) {
          notes.push("الملف " + path + " مش موجود في المستودع. استخدم TOOL: repo تشوف الملفات الموجودة.");
          continue;
        }
        const at = cur.indexOf(find);
        if (at < 0) {
          notes.push("مش لاقي النص القديم في " + path + " بالحرف. اقرأ الملف تاني بـ TOOL: read " + path + " وانسخ النص زي ما هو.");
          continue;
        }
        if (cur.indexOf(find, at + 1) >= 0) {
          notes.push("النص القديم موجود أكتر من مرة في " + path + ". طوّله شوية عشان يبقى مرة واحدة.");
          continue;
        }
        plan[path] = cur.slice(0, at) + repl + cur.slice(at + find.length);
      } else {
        if (cur !== null) {
          notes.push("الملف " + path + " موجود بالفعل. استخدم TOOL: edit " + path + " بدل newfile.");
          continue;
        }
        plan[path] = nf[2];
      }
      if (pending.indexOf(path) < 0) pending.push(path);
      notes.push("تم تسجيل التغيير على " + path + ". لو خلصت كل التعديلات اكتب ردك الأخير بالعربي من غير أي TOOL.");
      continue;
    }
    if (ct) {
      const kind = ct[1].toLowerCase();
      const arg = String(ct[2] || "").trim();
      let note = "";
      try {
        if (kind === "repo") {
          const tree = await repoTree(env);
          note = "ملفات المستودع " + env.REPO + ":\n" + (tree || "مقدرتش أقرأ المستودع دلوقتي");
        } else if (kind === "read") {
          const body = await repoRead(env, safePath(arg));
          note = body === null ? "الملف " + arg + " مش موجود في المستودع" : "محتوى " + arg + ":\n" + body.slice(0, 6000);
        } else if (kind === "runs") {
          note = "آخر تشغيلات جيتهب:\n" + ((await ghRuns(env)) || "مفيش تشغيلات");
        } else {
          note = "حالة التشغيل:\n" + ((await ghRun(env, arg)) || "مش لاقي التشغيل ده");
        }
      } catch (e) {
        safeLog("code tool failed", kind, String(e));
        note = "الأداة دي فشلت دلوقتي. كمّل من غيرها أو جرب تاني.";
      }
      notes.push(note);
      continue;
    }
    const kind = tool[1].toLowerCase();
    const arg = tool[2].trim();
    const sig = kind + " " + arg;
    if (sig === lastTool) {
      answer = stripTool(draft);
      if (!answer) notes.push("نفس الأداة اتكررت. اكتب الرد النهائي دلوقتي بالعربي من غير أي سطر TOOL.");
      break;
    }
    lastTool = sig;
    if (kind === "search") {
      let found = "";
      try { found = await webSearch(arg); } catch (e) { safeLog("search failed", String(e)); }
      if (found) lastFound = found;
      notes.push("نتيجة البحث عن: " + arg + "\n" + (found || "مفيش نتايج") + "\n\nاكتب دلوقتي الرد النهائي للمستخدم بالعربي في كلام عادي من غير أي سطر TOOL.");
    } else if (kind === "open") {
      let page = "";
      try { page = await readPage(arg); } catch (e) { safeLog("open failed", String(e)); }
      notes.push("محتوى الصفحة " + arg + ":\n" + (page || "الصفحة مش راضية تفتح") + "\n\nاكتب دلوقتي الرد النهائي للمستخدم بالعربي في كلام عادي من غير أي سطر TOOL.");
    } else {
      let sent = { ok: false, why: "down" };
      try { sent = await sendFile(env, chatId, arg); } catch (e) { safeLog("file failed", String(e)); }
      if (sent.ok) {
        sentFile = true;
        notes.push("الملف اتبعت للمستخدم خلاص باسم " + sent.label + ". قوله إنه وصل في سطر واحد ومتبعتوش تاني.");
      } else if (sent.why === "big") {
        notes.push("الملف أكبر من ١٥ ميجا فمقدرتش أبعته. قول للمستخدم كده بصراحة في سطر واحد.");
      } else if (sent.why === "page") {
        notes.push("الرابط ده صفحة ويب مش ملف، فمش هينفع يتبعت كملف. دي أهم حاجة فيها:\n" + String(sent.text || "").slice(0, 3000) + "\n\nرد على المستخدم بالعربي: قوله في أول سطر إن الرابط ده صفحة مش ملف، وبعدين قوله اللي فيها. لو اللي فيها قايمة نتايج، اعرضله أول خمسة بنود، كل بند في سطر لوحده بالاسم والرابط. متقولش إنك نزلت الملف.");
      } else if (sent.why === "http") {
        const st = Number(sent.status || 0);
        notes.push("الرابط رجع خطأ " + st + ". قول للمستخدم في سطر واحد إن الرابط مش شغال" + (st >= 400 && st < 500 ? "، وإنه غالباً محتاج تسجيل دخول أو الرابط قديم أو ناقص" : "") + (st >= 500 ? "، وإن السيرفر صاحب الملف وقع دلوقتي" : "") + ". ولو عنده رابط تاني يبعته.");
      } else if (sent.why === "net") {
        notes.push("الاتصال بالرابط فشل خالص من عندي. قول للمستخدم في سطر واحد إن الرابط مش راضي يفتح، واطلب منه يبعت رابط تاني أو يفتحه هو.");
      } else if (sent.why === "tg") {
        notes.push("الملف نزل بس تيليجرام رفض يستقبله. قول للمستخدم في سطر واحد إن تيليجرام رفض الملف ده.");
      } else {
        notes.push("الملف مش راضي ينزل. قول للمستخدم كده في سطر واحد.");
      }
    }
  }
  // ---- he asked for a code change: hold it, show it, and wait for his tap
  if (pending.length) {
    const files = pending.map((path) => ({ path, content: plan[path] }));
    const summary = String(answer || "").slice(0, 1500);
    const id = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
    try {
      await env.STATE.put("pc:" + id, JSON.stringify({ id, files, summary, at: Date.now() }), { expirationTtl: 3600 });
    } catch (e) {
      safeLog("pending write failed", String(e));
      await say(env, chatId, NO_CHANGE);
      return;
    }
    const branch = botBranch();
    const head = "هجهز التغيير ده في المستودع " + env.REPO + ":\n\n" + files.map((f) => f.path).join("\n") + "\n\n" + (summary ? summary + "\n\n" : "") + "الفرع الجديد: " + branch + "\nعدد الملفات: " + files.length + "\n\nلو موافق اضغط ينفّذ. مش هيتكتب أي حاجة غير لما توافق.";
    await say(env, chatId, head.slice(0, 3900), {
      inline_keyboard: [[{ text: "ينفّذ", callback_data: "p:yes:" + id }, { text: "ألغِ", callback_data: "p:no:" + id }]],
    });
    return;
  }

  if (!answer && notes.length) {
    // the model kept calling tools: ask it once, plainly, for the answer in words
    try {
      answer = stripTool(await runChat(env, model.id, history, text, 2048, notes.concat(["اكتب دلوقتي الرد النهائي للمستخدم بالعربي في كلام عادي من غير أي سطر TOOL ومن غير أي أداة."]), memExtra));
    } catch (e) {
      safeLog("final answer failed", String(e));
    }
  }
  if (!answer && lastFound) answer = "دي نتايج البحث:\n" + lastFound;
  if (!answer && sentFile) answer = "بعتلك الملف.";
  if (!answer && model.code !== CHAT_DEFAULT) {
    // the chosen model said nothing: answer with the default one so he always gets a reply
    const fallback = CHAT_MODELS.find((x) => x.code === CHAT_DEFAULT) || CHAT_MODELS[0];
    try {
      answer = stripTool(await runChat(env, fallback.id, history, text, 2048, null, memExtra));
    } catch (e) {
      safeLog("ai fallback failed", fallback.id, String(e));
    }
  }
  answer = stripTool(answer);
  if (!answer) {
    await say(env, chatId, CHAT_DOWN);
    return;
  }

  // the model can spot an app request the word check misses (a follow-up line,
  // or a description spread over several messages): it answers with APP: and the
  // builder takes over from there
  if (APP_REFUSE.test(answer) && APP_WORD.test(normAr(answer + " " + text))) {
    try { await appTakeOver(env, chatId, text); } catch (e) { safeLog("app takeover failed", String(e)); await say(env, chatId, APP_BAD); }
    return;
  }
  const appAsk = /^[ \t]*APP[ \t]*:[ \t]*([\s\S]+)$/i.exec(answer);
  if (appAsk) {
    try {
      await startApp(env, chatId, appAsk[1].trim().slice(0, 1200));
    } catch (e) {
      safeLog("app start failed", String(e));
      await say(env, chatId, APP_BAD);
    }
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
        safeLog("image prompt failed", String(e));
      }
    }
    if (!spoken) await say(env, chatId, IMG_WAIT);
    let bytes = null;
    if (prompt) {
      try {
        bytes = await makeImage(env, prompt);
      } catch (e) {
        safeLog("image failed", String(e));
      }
    }
    if (bytes) await sendPhoto(env, chatId, bytes, spoken || "");
    else await say(env, chatId, IMG_DOWN);
  } else {
    await sayLong(env, chatId, spoken);
  }

  const turn = { role: "user", content: text.slice(0, 4000) };
  const fresh = [...history, turn, { role: "assistant", content: spoken || answer }].slice(-CHAT_TURNS);
  try {
    await env.STATE.put(key, JSON.stringify(fresh), { expirationTtl: 604800 });
  } catch (e) {
    safeLog("chat history write failed", String(e));
  }
  if (fresh.length % 6 === 0) {
    try { await refreshMemory(env, chatId, fresh); } catch (e) { safeLog("memory refresh failed", String(e)); }
  }
}

async function tgCore(env, method, body, opts) {
  const o = opts || {};
  const allowRetry = o.retry === false ? false : true;
  let attempt = 0;
  for (;;) {
    let r = null;
    try {
      const init = { method: "POST", body: body };
      if (typeof body === "string") init.headers = { "content-type": "application/json" };
      r = await fetch("https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/" + method, init);
    } catch (e) {
      return { ok: false, id: 0, status: 0, retry: 0, desc: "network", json: null };
    }
    let j = null;
    try { j = await r.json(); } catch (e) { j = null; }
    if (r.ok && j && j.ok) {
      return { ok: true, id: Number((j.result && j.result.message_id) || 0), status: r.status, retry: 0, desc: "", json: j };
    }
    const desc = String((j && j.description) || "").slice(0, 120);
    const code = Number((j && j.error_code) || r.status || 0);
    const wait = Number((j && j.parameters && j.parameters.retry_after) || 0);
    if (code === 429 && allowRetry && attempt === 0) {
      attempt++;
      const secs = Math.min(Math.max(wait, 1), 3);
      await new Promise(function (res) { setTimeout(res, secs * 1000); });
      continue;
    }
    return { ok: false, id: 0, status: code, retry: wait, desc: desc, json: j };
  }
}

const TG_FAIL = {
  rate: "تيليجرام طالب استنى شوية قبل ما أبعت تاني. جرب بعد دقيقة.",
  net: "مش قادر أوصل لتليجرام دلوقتي. جرب تاني بعد شوية.",
  tg: "تيليجرام رفض الرسالة دلوقتي. جرب تاني بعد شوية."
};

async function failTell(env, chatId, res) {
  try {
    if (!chatId) return;
    const k = "failnote:" + chatId;
    const last = Number(await env.STATE.get(k) || 0);
    if (last && Date.now() - last < 600000) return;
    await env.STATE.put(k, String(Date.now()), { expirationTtl: 900 });
    const kind = res.status === 429 ? "rate" : (res.status === 0 ? "net" : "tg");
    await tgCore(env, "sendMessage", JSON.stringify({ chat_id: chatId, text: TG_FAIL[kind] }), { retry: false });
  } catch (e) {}
}

async function tg(env, method, payload) {
  if (env.__capture) {
    if (method === "deleteMessage") env.__capture.push({ chat: String(payload.chat_id), text: "[delete] " + payload.message_id, bytes: 0, buttons: null });
    return true;
  }
  if (method === "sendMessage" && !String(payload.text || "").trim()) {
    safeLog("tg skip empty text", String(payload.chat_id || ""));
    return true;
  }
  if (method === "sendChatAction") {
    const acts = ["typing", "upload_photo", "record_video", "upload_video", "record_voice", "upload_voice", "upload_document", "choose_sticker", "find_location", "record_video_note", "upload_video_note"];
    if (acts.indexOf(String(payload.action || "")) < 0) payload.action = "typing";
  }
  const res = await tgCore(env, method, JSON.stringify(payload));
  if (!res.ok) {
    safeLog("tg", method, "failed", res.status, res.desc);
    try { await dashErr(env, new Error("tg " + method + " " + res.status + " " + res.desc)); } catch (e) {}
    if (method === "sendMessage") await failTell(env, String(payload.chat_id || ""), res);
  }
  return res.ok;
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
  if (!r.ok) safeLog("dispatch failed", r.status, await r.text());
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

async function getCodePref(env) {
  try {
    const v = await env.STATE.get("kpref");
    return CHAT_MODELS.find((x) => x.code === v && (x.cat || "a") === "p") ? v : null;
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

function chatKeyboard(marked, cat) {
  const c = cat || "a";
  return {
    inline_keyboard: CHAT_MODELS.filter((x) => (x.cat || "a") === c).map((x) => [
      { text: x.label + (x.code === marked ? " الافتراضي" : ""), callback_data: (c === "p" ? "k:" : "a:") + x.code },
    ]),
  };
}

function catKeyboard() {
  return {
    inline_keyboard: CATS.map((c) => [{ text: c.label, callback_data: "c:" + c.code }]),
  };
}

async function catMenu(env, code) {
  if (code === "a" || code === "p") {
    const pref = code === "p" ? ((await getCodePref(env)) || "gc") : ((await getChatPref(env)) || CHAT_DEFAULT);
    return { text: code === "p" ? PICK_CODE : PICK_AI, markup: chatKeyboard(pref, code) };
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

// ---- the keyboard he always has on screen, three buttons, plain labels
const KB = {
  keyboard: [
    [{ text: "تغيير النموذج" }],
    [{ text: "فصل الموسيقى عن الصوت" }],
    [{ text: "تحويل النص إلى كلام" }],
  ],
  resize_keyboard: true,
  is_persistent: true,
};

// ---- text to speech. Google is the only service that answers from this network,
// so it is the only one offered. The steps stay separate so a second service
// can be added without touching the flow.
const TTS_LANGS = [
  { code: "ar", label: "العربية" },
  { code: "en", label: "الإنجليزية" },
  { code: "fr", label: "الفرنسية" },
  { code: "de", label: "الألمانية" },
  { code: "es", label: "الإسبانية" },
  { code: "it", label: "الإيطالية" },
  { code: "tr", label: "التركية" },
  { code: "ru", label: "الروسية" },
  { code: "hi", label: "الهندية" },
  { code: "ur", label: "الأردية" },
  { code: "fa", label: "الفارسية" },
  { code: "pt", label: "البرتغالية" },
];
const TTS_PICK_SVC = "اختار الخدمة.";
const TTS_PICK_LANG = "اختار اللغة.";
const TTS_PICK_VOICE = "اختار الصوت.";
const TTS_ASK = "ابعت النص اللي عايز تحوّله لصوت. لو عايز تخرج اكتب /cancel.";
const TTS_BUSY = "جاري تحويل النص، استنى شوية.";
const TTS_FAILED = "مقدرتش أحوّل النص لصوت دلوقتي. ده النص زي ما هو:";
const GEM_MODEL = "gemini-3.8-flash-tts";
const GEM_PAGE = 10;
const GEM_KEY_ASK = "ابعت مفتاح جيميني هنا في رسالة لوحدها. هحفظه وأمسح رسالتك على طول، ومش هيتكتب في أي رد.";
const GEM_KEY_OK = "تم الحفظ بنجاح.";
const GEM_KEY_BAD = "ده مش شكل مفتاح جيميني. ابعت المفتاح اللي بيبدأ بـ AIza أو AQ. تاني.";
const GEM_KEY_ERR = "مقدرتش أحفظ المفتاح. جرب تاني.";
const GEM_NOKEY = "مفيش مفتاح جيميني محفوظ. اضغط تحويل النص إلى كلام واختار جيميني.";
const GEM_QUOTA = "حد جيميني المجاني خلص النهاردة، وهو 10 مقاطع في اليوم. ده النص زي ما هو:";
const GEM_LONG = "النص طويل على جيميني، هحوّل أول 2000 حرف.";
const GEM_PICK = "اختار صوت جيميني.";
const TTS_CH = "تغيير";
const TTS_CH_LANG = "تغيير اللغة";
const TTS_CH_SVC = "تغيير الخدمة";
const TTS_CH_TONE = "تغيير النبرة";
const TTS_TONE_PICK = "اختار النبرة.";
const TTS_TONE_TYPE = "اكتب النبرة اللي عايزها في رسالة لوحدها، زي: بصوت هادي وحزين شوية.";
const TTS_TONE_SAVED = "تم حفظ النبرة: ";
// the tone step exists only for a service that really takes a style instruction
const TTS_TONE_SVCS = { m: true };
const TTS_TONES = [
  { code: "n", label: "طبيعي" },
  { code: "h", label: "هادي" },
  { code: "e", label: "حماسي" },
  { code: "s", label: "حزين" },
  { code: "g", label: "غاضب" },
  { code: "w", label: "ودود" },
  { code: "f", label: "رسمي" },
  { code: "wh", label: "همس" },
];
// the 30 prebuilt Gemini voices, the real voice name first so it stays visible
const GEM_VOICES = [
  { name: "Zephyr", desc: "مشرق" },
  { name: "Puck", desc: "مرح" },
  { name: "Charon", desc: "معلوماتي" },
  { name: "Kore", desc: "ثابت" },
  { name: "Fenrir", desc: "متحمس" },
  { name: "Leda", desc: "شبابي" },
  { name: "Orus", desc: "ثابت" },
  { name: "Aoede", desc: "خفيف" },
  { name: "Callirrhoe", desc: "هادي" },
  { name: "Autonoe", desc: "مشرق" },
  { name: "Enceladus", desc: "مهموس" },
  { name: "Iapetus", desc: "واضح" },
  { name: "Umbriel", desc: "هادي" },
  { name: "Algieba", desc: "ناعم" },
  { name: "Despina", desc: "ناعم" },
  { name: "Erinome", desc: "واضح" },
  { name: "Algenib", desc: "خشن" },
  { name: "Rasalgethi", desc: "معلوماتي" },
  { name: "Laomedeia", desc: "مرح" },
  { name: "Achernar", desc: "ناعم" },
  { name: "Alnilam", desc: "ثابت" },
  { name: "Schedar", desc: "متوازن" },
  { name: "Gacrux", desc: "ناضج" },
  { name: "Pulcherrima", desc: "جسور" },
  { name: "Achird", desc: "ودود" },
  { name: "Zubenelgenubi", desc: "عادي" },
  { name: "Vindemiatrix", desc: "رقيق" },
  { name: "Sadachbia", desc: "حيوي" },
  { name: "Sadaltager", desc: "مثقف" },
  { name: "Sulafat", desc: "دافي" },
];

function ttsLangLabel(code) {
  const l = TTS_LANGS.find((x) => x.code === code);
  return l ? l.label : "";
}

function ttsSvcKeyboard() {
  return { inline_keyboard: [[{ text: "جوجل", callback_data: "t:sv:g" }, { text: "جيميني", callback_data: "t:sv:m" }]] };
}

function ttsLangKeyboard() {
  return { inline_keyboard: TTS_LANGS.map((l) => [{ text: l.label, callback_data: "t:lg:" + l.code }]) };
}

function ttsSvcKeyboardCh(lang, svc) {
  const rows = [
    [{ text: TTS_CH_LANG, callback_data: "t:ch:lg" }],
    [{ text: "جوجل", callback_data: "t:sv:g" }, { text: "جيميني", callback_data: "t:sv:m" }],
  ];
  if (svcTakesTone(svc)) rows.push([{ text: TTS_CH_TONE, callback_data: "t:ch:tn" }]);
  return { inline_keyboard: rows };
}

function svcTakesTone(svc) {
  return !!TTS_TONE_SVCS[String(svc || "g")];
}

function toneLabel(tone) {
  const t = String(tone || "");
  if (!t) return "طبيعي";
  if (t.indexOf("x:") === 0) return t.slice(2);
  const f = TTS_TONES.find((x) => x.code === t);
  return f ? f.label : "طبيعي";
}

// the style travels as a speech_metadata annotation, never as words in the text:
// Gemini 3.8 TTS reads the text field out loud as a verbatim transcript.
function toneStyle(tone) {
  const t = String(tone || "");
  if (!t || t === "n") return "";
  if (t.indexOf("x:") === 0) return String(t.slice(2)).replace(/\s+/g, " ").trim().slice(0, 120);
  const m = { h: "calm and relaxed", e: "cheerful and excited", s: "sad and subdued", g: "angry and stern", w: "warm and friendly", f: "formal and precise", wh: "whispering softly" };
  return m[t] || "";
}

function toneKeyboard() {
  const rows = [];
  for (let i = 0; i < TTS_TONES.length; i += 2) {
    rows.push(TTS_TONES.slice(i, i + 2).map((t) => ({ text: t.label, callback_data: "t:tn:" + t.code })));
  }
  rows.push([{ text: "اكتب النبرة", callback_data: "t:tn:type" }]);
  return { inline_keyboard: rows };
}

function ttsVoiceKeyboard(lang) {
  return { inline_keyboard: [
    [{ text: TTS_CH_SVC, callback_data: "t:ch:sv" }],
    [{ text: "جوجل " + ttsLangLabel(lang), callback_data: "t:vc:" + lang }],
  ] };
}

function gemVoiceKeyboard(page) {
  const rows = [];
  const start = page * GEM_PAGE;
  const end = Math.min(start + GEM_PAGE, GEM_VOICES.length);
  for (let i = start; i < end; i++) {
    rows.push([{ text: GEM_VOICES[i].name + " - " + GEM_VOICES[i].desc, callback_data: "t:gi:" + i }]);
  }
  const nav = [];
  if (page > 0) nav.push({ text: "السابق", callback_data: "t:gv:" + (page - 1) });
  if (end < GEM_VOICES.length) nav.push({ text: "التالي", callback_data: "t:gv:" + (page + 1) });
  if (nav.length) rows.push(nav);
  rows.unshift([{ text: TTS_CH_SVC, callback_data: "t:ch:sv" }]);
  return { inline_keyboard: rows };
}

async function gemKey(env) {
  try { return await env.STATE.get("gemkey"); } catch (e) { return null; }
}

// the key must never reach a log line, so anything key shaped is replaced first
function scrubKey(s) {
  // Google API keys come in two shapes: the old AIza... form and the newer AQ.<payload> form
  return String(s || "").replace(/AQ\.[0-9A-Za-z_.-]{16,}/g, "[key]").replace(/AIza[0-9A-Za-z_-]+/g, "[key]").slice(0, 200);
}

// a Gemini key is either the old AIza... shape or the newer AQ.<payload> shape
function isGemKey(k) {
  const s = String(k || "").trim();
  if (!s) return false;
  if (/^AIza[0-9A-Za-z_-]{30,60}$/.test(s)) return true;
  return /^AQ\.[0-9A-Za-z_.-]{16,200}$/.test(s);
}

function b64Bytes(b64) {
  const bin = atob(String(b64 || ""));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function gemVoicesPage(env, chatId, page) {
  const total = Math.max(1, Math.ceil(GEM_VOICES.length / GEM_PAGE));
  const p = Math.min(Math.max(0, page), total - 1);
  await say(env, chatId, GEM_PICK + " صفحة " + (p + 1) + " من " + total + ".", gemVoiceKeyboard(p));
}

// one clip per call: the free tier allows 10 calls a day, so the text is capped
async function geminiTts(env, text, voice, tone) {
  const key = await gemKey(env);
  if (!key) return { err: "nokey" };
  const style = toneStyle(tone);
  const p1 = { text: String(text).slice(0, 2000) };
  if (style) p1.speechMetadata = { style: style };
  const body = {
    contents: [{ parts: [p1] }],
    generationConfig: {
      responseModalities: ["AUDIO"],
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } },
    },
  };
  let r = null;
  try {
    r = await fetchRetry("https://generativelanguage.googleapis.com/v1beta/models/" + GEM_MODEL + ":generateContent", {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify(body),
    }, "gemini tts");
  } catch (e) {
    safeLog("gemini fetch failed", scrubKey(e && e.message));
    return { err: "net" };
  }
  if (r.status === 429) return { err: "quota" };
  if (!r.ok && style) {
    // this endpoint may refuse the style annotation: send the plain transcript instead
    let st = "";
    try { st = await r.text(); } catch (e) {}
    safeLog("gemini style refused", r.status, scrubKey(st));
    delete p1.speechMetadata;
    try {
      r = await fetchRetry("https://generativelanguage.googleapis.com/v1beta/models/" + GEM_MODEL + ":generateContent", {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": key },
        body: JSON.stringify(body),
      }, "gemini tts plain");
    } catch (e) {
      safeLog("gemini fetch failed", scrubKey(e && e.message));
      return { err: "net" };
    }
    if (r.status === 429) return { err: "quota" };
  }
  if (!r.ok) {
    let t = "";
    try { t = await r.text(); } catch (e) {}
    safeLog("gemini http", r.status, scrubKey(t));
    return { err: "http" };
  }
  let j = null;
  try { j = await r.json(); } catch (e) { return { err: "parse" }; }
  const parts = (j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts) || [];
  const part = parts.find((x) => x && (x.inlineData || x.inline_data));
  const d = part ? (part.inlineData || part.inline_data) : null;
  if (!d || !d.data) {
    safeLog("gemini no audio");
    return { err: "noaudio" };
  }
  return { ok: true, bytes: b64Bytes(d.data), mime: d.mimeType || d.mime_type || "audio/wav" };
}

async function ttsSaved(env) {
  let lang = null;
  let voice = null;
  let svc = null;
  let gvoice = null;
  try { lang = await env.STATE.get("ttslang"); } catch (e) {}
  try { voice = await env.STATE.get("ttsvoice"); } catch (e) {}
  try { svc = await env.STATE.get("ttssvc"); } catch (e) {}
  try { gvoice = await env.STATE.get("gvoice"); } catch (e) {}
  let tone = null;
  try { tone = await env.STATE.get("tone"); } catch (e) {}
  return { lang: lang || null, voice: voice || null, svc: svc || "g", gvoice: gvoice || null, tone: tone || null };
}

async function ttsArm(env, chatId) {
  try { await env.STATE.put("ttsmode:" + chatId, "1", { expirationTtl: 900 }); } catch (e) {}
}

// his setup is saved per service: switching to the other one never wipes it,
// and the key is never touched by switching
async function ttsEntry(env, chatId) {
  if (!(await flagOn(env, "flag:tts"))) { await say(env, chatId, FLAG_OFF_TTS); return; }
  const s = await ttsSaved(env);
  if (s.svc === "m") {
    if (!(await gemKey(env))) {
      try { await env.STATE.put("gemask:" + chatId, "1", { expirationTtl: 600 }); } catch (e) {}
      await say(env, chatId, GEM_KEY_ASK);
      return;
    }
    if (!s.gvoice) { await gemVoicesPage(env, chatId, 0); return; }
    await ttsArm(env, chatId);
    await say(env, chatId, "الصوت: جيميني " + s.gvoice + ".\n" + TTS_ASK, {
      inline_keyboard: [[{ text: TTS_CH, callback_data: "t:ch" }]],
    });
    return;
  }
  if (s.lang) {
    await ttsArm(env, chatId);
    await say(env, chatId, "الصوت: جوجل " + ttsLangLabel(s.lang) + ".\n" + TTS_ASK, {
      inline_keyboard: [[{ text: TTS_CH, callback_data: "t:ch" }]],
    });
    return;
  }
  await say(env, chatId, TTS_PICK_LANG, ttsLangKeyboard());
}

function ttsChunks(text, max) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  if (!clean) return [];
  const sentences = clean.match(/[^.!?؟\n]+[.!?؟]?/g) || [clean];
  const out = [];
  let cur = "";
  for (const s of sentences) {
    const piece = s.trim();
    if (!piece) continue;
    if (piece.length > max) {
      for (const w of piece.split(" ")) {
        if (!cur) { cur = w; }
        else if ((cur + " " + w).length <= max) { cur += " " + w; }
        else { out.push(cur); cur = w; }
      }
      continue;
    }
    if (!cur) cur = piece;
    else if ((cur + " " + piece).length <= max) cur += " " + piece;
    else { out.push(cur); cur = piece; }
  }
  if (cur) out.push(cur);
  return out.slice(0, 20);
}

async function googleTts(text, lang) {
  const chunks = ttsChunks(text, 180);
  if (!chunks.length) return null;
  const parts = [];
  for (const c of chunks) {
    try {
      const r = await fetchRetry("https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl=" + encodeURIComponent(lang) + "&q=" + encodeURIComponent(c), {
        headers: { "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" },
      }, "google tts");
      if (!r.ok) return null;
      const b = new Uint8Array(await r.arrayBuffer());
      if (!b.length) return null;
      parts.push(b);
    } catch (e) {
      return null;
    }
  }
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

async function sendAudioFile(env, chatId, bytes, title, mime, filename) {
  if (env.__capture) {
    env.__capture.push({ chat: String(chatId), text: "[audio] " + title, bytes: bytes.length, buttons: null });
    return true;
  }
  const send = async (method, field) => {
    try {
      const fd = new FormData();
      fd.append("chat_id", String(chatId));
      fd.append("title", String(title).slice(0, 60));
      fd.append(field, new Blob([bytes], { type: mime }), filename);
      const res = await tgCore(env, method, fd);
      if (!res.ok) safeLog(method, "failed", res.status, res.desc);
      return res.ok;
    } catch (e) {
      safeLog(method, "error", String(e));
      return false;
    }
  };
  if (await send("sendAudio", "audio")) return true;
  return send("sendDocument", "document");
}

async function sendAudioMp3(env, chatId, bytes, title) {
  return sendAudioFile(env, chatId, bytes, title, "audio/mpeg", "voice.mp3");
}

async function ttsConvert(env, chatId, text) {
  await ttsConvertOnce(env, chatId, text);
}

async function ttsConvertOnce(env, chatId, text) {
  const s = await ttsSaved(env);
  await say(env, chatId, TTS_BUSY);
  if (s.svc === "m") {
    const gv = s.gvoice || "Kore";
    let clipped = String(text);
    if (clipped.length > 2000) {
      clipped = clipped.slice(0, 2000);
      await say(env, chatId, GEM_LONG);
    }
    const out = await geminiTts(env, clipped, gv, s.tone);
    if (out.ok) {
      const wav = String(out.mime || "").indexOf("wav") >= 0;
      const sent = await sendAudioFile(env, chatId, out.bytes, "جيميني " + gv, out.mime, wav ? "voice.wav" : "voice.mp3");
      if (sent) return;
      await say(env, chatId, TTS_FAILED + "\n" + clipped.slice(0, 900));
      return;
    }
    if (out.err === "quota") { await say(env, chatId, GEM_QUOTA + "\n" + clipped.slice(0, 900)); return; }
    if (out.err === "nokey") { await say(env, chatId, GEM_NOKEY); return; }
    await say(env, chatId, TTS_FAILED + "\n" + clipped.slice(0, 900));
    return;
  }
  const lang = s.lang || "ar";
  const voice = s.voice || "جوجل " + ttsLangLabel(lang);
  const audio = await googleTts(text, lang);
  if (!audio) {
    await say(env, chatId, TTS_FAILED + "\n" + String(text).slice(0, 900));
    return;
  }
  const ok = await sendAudioMp3(env, chatId, audio, voice);
  if (!ok) await say(env, chatId, TTS_FAILED + "\n" + String(text).slice(0, 900));
}

// ---- what he told the bot about himself: a short summary and a few plain facts
async function refreshMemory(env, chatId, history) {
  const said = history.map((m) => (m.role === "user" ? "هو: " : "انت: ") + String(m.content || "").replace(/\s+/g, " ").slice(0, 300)).join("\n");
  let oldFacts = [];
  try { oldFacts = (await env.STATE.get("facts:" + chatId, "json")) || []; } catch (e) {}
  const ask = "اقرا الكلام ده بين صاحب البوت وانت، وبعدين اكتب:\n" +
    "سطر واحد يبدأ بـ ملخص: فيه ملخص قصير لآخر الكلام في حدود ٤٠٠ حرف.\n" +
    "وبعده سطور تبدأ بـ - لكل حقيقة قالها عن نفسه أو عن شغله أو مشاريعه وتستاهل تفتكرها. " +
    "من غير تكرار، بحد أقصى ٢٠ سطر، وكل سطر قصير. لو مفيش حقيقة جديدة اكتب سطر الملخص بس.\n" +
    "الحقايق القديمة: " + (oldFacts.join(" | ") || "مفيش") + "\n\nالكلام:\n" + said;
  const model = CHAT_MODELS[0];
  let out = "";
  try {
    const r = await aiChat(env, model, { messages: [{ role: "user", content: ask.slice(0, 7000) }], max_tokens: 700, temperature: 0.3 });
    out = String((r && (r.response || (r.choices && r.choices[0] && r.choices[0].message && r.choices[0].message.content))) || "");
  } catch (e) {
    safeLog("memory model failed", String(e));
    return;
  }
  const lines = out.split("\n").map((x) => x.trim()).filter(Boolean);
  let summary = "";
  const facts = [];
  for (const line of lines) {
    if (line.indexOf("ملخص:") === 0) { summary = line.slice(5).trim().slice(0, 600); continue; }
    if (line.indexOf("-") === 0) {
      const f = line.replace(/^[-*]\s*/, "").replace(/\s+/g, " ").trim();
      if (f.length >= 6 && f.length <= 160 && facts.indexOf(f) < 0) facts.push(f);
    }
  }
  for (const f of oldFacts) {
    if (facts.length >= 20) break;
    if (facts.indexOf(f) < 0) facts.push(f);
  }
  try {
    if (summary) await env.STATE.put("sum:" + chatId, JSON.stringify({ text: summary, at: Date.now() }), { expirationTtl: 2592000 });
    if (facts.length) await env.STATE.put("facts:" + chatId, JSON.stringify(facts.slice(0, 20)), { expirationTtl: 2592000 });
  } catch (e) {
    safeLog("memory write failed", String(e));
  }
}

const VOICE_FAIL = "مقدرتش أسمع الرسالة. جرب تبعت الصوت تاني أو اكتبها في رسالة.";

async function tgJson(env, method, payload) {
  const res = await tgCore(env, method, JSON.stringify(payload));
  if (!res.ok) {
    safeLog(method, "failed", res.status, res.desc);
    return null;
  }
  return res.json;
}

// a voice note is a question: transcribe it here, and answer it like typed text.
// an uploaded audio file is still a track to separate, and that path is untouched.
async function transcribeVoice(env, fileId) {
  const g = await tgJson(env, "getFile", { file_id: fileId });
  const p = g && g.result && g.result.file_path;
  if (!p) return "";
  const r = await fetch("https://api.telegram.org/file/bot" + env.TELEGRAM_BOT_TOKEN + "/" + p);
  if (!r.ok) return "";
  const buf = await r.arrayBuffer();
  if (!buf.byteLength || buf.byteLength > 20 * 1024 * 1024) return "";
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 8192) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
  let b64 = "";
  try { b64 = btoa(bin); } catch (e) { return ""; }
  const out = await aiRun(env, "@cf/openai/whisper-large-v3-turbo", { audio: b64, language: "ar", vad_filter: true });
  const res = (out && out.result) || out || {};
  const info = res.transcription_info || {};
  if (Number(info.duration_after_vad || 0) < 0.4) return "";
  return String(res.text || "").replace(/\s+/g, " ").trim();
}

// a transcript that came back empty or with almost no letters is not usable
function cleanHeard(t) {
  const s = String(t || "").replace(/\s+/g, " ").trim();
  const letters = (s.match(/\p{L}|\p{N}/gu) || []).length;
  return letters >= 2;
}

async function onUpdate(env, ctx, update) {
  const t0 = Date.now();
  try {
    const u = update || {};
    const chObj = (u.message || u.edited_message || u.channel_post || {}).chat || (u.callback_query && u.callback_query.message && u.callback_query.message.chat) || {};
    const ch = String(chObj.id || "");
    if (ch) {
      const seen = await env.STATE.get("seen:" + ch);
      if (!seen) await env.STATE.put("seen:" + ch, String(Date.now()));
    }
    let last = 0;
    try { last = Number(await env.STATE.get("lastupd") || 0); } catch (e0) {}
    if (!last || Date.now() - last > 60000) await env.STATE.put("lastupd", String(Date.now()));
  } catch (e) {}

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
    const c = /^c:([sap])$/.exec(data);
    const a = /^a:([a-z0-9]{1,6})$/.exec(data);
    const k = /^k:([a-z0-9]{1,6})$/.exec(data);
    const p2 = /^p:(yes|no):([0-9a-f]{8,16})$/.exec(data);
    const ap = /^ap:(yes|no):([0-9a-f]{8,16})$/.exec(data);
    const pf = /^pf:(yes|no):([0-9a-f]{8,16})$/.exec(data);
    const tsv = /^t:sv:([a-z])$/.exec(data);
    const tlg = /^t:lg:([a-z]{2})$/.exec(data);
    const tvc = /^t:vc:([a-z]{2})$/.exec(data);
    const tgv = /^t:gv:(\d+)$/.exec(data);
    const tgi = /^t:gi:(\d+)$/.exec(data);
    const ttn = /^t:tn:([a-z]{1,4})$/.exec(data);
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
      if (k) {
        const model = CHAT_MODELS.find((x) => x.code === k[1] && (x.cat || "a") === "p");
        if (!model) return;
        await env.STATE.put("kpref", k[1]);
        await say(env, chatId, "تمام، هبني التطبيقات بـ " + model.name + " من دلوقتي.");
        return;
      }
      if (p2) {
        const id = p2[2];
        if (p2[1] === "no") {
          try { await env.STATE.delete("pc:" + id); } catch (e) {}
          await say(env, chatId, "تمام، مفيش أي تغيير.");
          return;
        }
        let rec = null;
        try { rec = await env.STATE.get("pc:" + id, "json"); } catch (e) {}
        if (!rec || !Array.isArray(rec.files) || !rec.files.length) {
          await say(env, chatId, PENDING_GONE);
          return;
        }
        await say(env, chatId, "ماشي، بجهز الفرع.");
        const branch = botBranch();
        const made = await makeBranch(env, branch);
        if (!made) {
          await say(env, chatId, "مقدرتش أعمل الفرع على جيتهب. جرب تاني بعد شوية.");
          return;
        }
        let written = 0;
        for (const f of rec.files) {
          let done = false;
          try { done = await putFile(env, branch, f.path, f.content, "bot: " + String(rec.summary || "").split("\n")[0].slice(0, 60)); } catch (e) { safeLog("put failed", String(e)); }
          if (done) written++;
        }
        if (!written) {
          await say(env, chatId, "الفرع اتعمل بس الملفات مكتوبتش. مش هبعت طلب دمج.");
          return;
        }
        let url = "";
        try {
          url = await openPR(env, branch, "تغيير من البوت: " + String(rec.summary || "").split("\n")[0].slice(0, 80), "طلب من صاحب المستودع عن طريق البوت.\n\n" + String(rec.summary || ""));
        } catch (e) { safeLog("pr failed", String(e)); }
        try { await env.STATE.delete("pc:" + id); } catch (e) {}
        if (url) {
          await say(env, chatId, "خلصت. كتبت " + written + " ملف في الفرع " + branch + " وفتحت طلب دمج.\n" + url + "\nالكود اللي في main زي ما هو، مش هيتغير غير لما تدمج بنفسك.");
        } else {
          await say(env, chatId, "الملفات اتكتبت في الفرع " + branch + " بس طلب الدمج مفتحش. قولي وأنا أحاول تاني.");
        }
        return;
      }
      if (ttn) {
        if (ttn[1] === "type") {
          try { await env.STATE.put("tonemask:" + chatId, "1", { expirationTtl: 600 }); } catch (e) {}
          await say(env, chatId, TTS_TONE_TYPE);
          return;
        }
        const found = TTS_TONES.find((x) => x.code === ttn[1]);
        if (!found) { await say(env, chatId, TTS_TONE_PICK, toneKeyboard()); return; }
        try { await env.STATE.put("tone", found.code); } catch (e) {}
        let pend = null;
        try { pend = await env.STATE.get("ttstext:" + chatId); } catch (e) {}
        if (!pend) { await say(env, chatId, TTS_TONE_SAVED + found.label + "."); return; }
        try { await env.STATE.delete("ttstext:" + chatId); } catch (e) {}
        await ttsConvert(env, chatId, pend);
        return;
      }
      if (data === "t:ch:tn") {
        try { await env.STATE.delete("gemask:" + chatId); } catch (e) {}
        let svc = null;
        try { svc = await env.STATE.get("ttssvc"); } catch (e) {}
        if (!svcTakesTone(svc)) {
          let lang = null;
          try { lang = await env.STATE.get("ttslang"); } catch (e) {}
          if (lang) await say(env, chatId, "اللغة: " + ttsLangLabel(lang) + ".\n" + TTS_PICK_SVC, ttsSvcKeyboardCh(lang, svc));
          else await say(env, chatId, TTS_PICK_SVC, ttsSvcKeyboard());
          return;
        }
        let tone = null;
        try { tone = await env.STATE.get("tone"); } catch (e) {}
        await say(env, chatId, TTS_TONE_PICK + " المحفوظ: " + toneLabel(tone) + ".", toneKeyboard());
        return;
      }
      if (data === "t:ch:lg") {
        try { await env.STATE.delete("gemask:" + chatId); } catch (e) {}
        await say(env, chatId, TTS_PICK_LANG, ttsLangKeyboard());
        return;
      }
      if (data === "t:ch" || data === "t:ch:sv") {
        try { await env.STATE.delete("gemask:" + chatId); } catch (e) {}
        let lang = null;
        let svc = null;
        try { lang = await env.STATE.get("ttslang"); } catch (e) {}
        try { svc = await env.STATE.get("ttssvc"); } catch (e) {}
        if (lang) await say(env, chatId, "اللغة: " + ttsLangLabel(lang) + ".\n" + TTS_PICK_SVC, ttsSvcKeyboardCh(lang, svc));
        else await say(env, chatId, TTS_PICK_SVC, ttsSvcKeyboard());
        return;
      }
      if (tgv) {
        await gemVoicesPage(env, chatId, Number(tgv[1]));
        return;
      }
      if (tgi) {
        try { await env.STATE.delete("gemask:" + chatId); } catch (e) {}
        const v = GEM_VOICES[Number(tgi[1])];
        if (!v) { await gemVoicesPage(env, chatId, 0); return; }
        try { await env.STATE.put("gvoice", v.name); } catch (e) {}
        try { await env.STATE.put("ttssvc", "m"); } catch (e) {}
        await ttsArm(env, chatId);
        await say(env, chatId, "الصوت: جيميني " + v.name + ".\n" + TTS_ASK, {
          inline_keyboard: [[{ text: TTS_CH, callback_data: "t:ch:sv" }]],
        });
        return;
      }
      if (tsv) {
        try { await env.STATE.delete("gemask:" + chatId); } catch (e) {}
        let lang = null;
        try { lang = await env.STATE.get("ttslang"); } catch (e) {}
        if (!lang) { await say(env, chatId, TTS_PICK_LANG, ttsLangKeyboard()); return; }
        try { await env.STATE.put("ttssvc", tsv[1] === "m" ? "m" : "g"); } catch (e) {}
        if (tsv[1] === "m") {
          if (await gemKey(env)) { await gemVoicesPage(env, chatId, 0); return; }
          try { await env.STATE.put("gemask:" + chatId, "1", { expirationTtl: 600 }); } catch (e) {}
          await say(env, chatId, GEM_KEY_ASK);
          return;
        }
        await say(env, chatId, "اللغة: " + ttsLangLabel(lang) + ".\nالخدمة: جوجل.\n" + TTS_PICK_VOICE, ttsVoiceKeyboard(lang));
        return;
      }
      if (tlg) {
        try { await env.STATE.put("ttslang", tlg[1]); } catch (e) {}
        let svc = null;
        try { svc = await env.STATE.get("ttssvc"); } catch (e) {}
        if (svc === "g") {
          await say(env, chatId, "اللغة: " + ttsLangLabel(tlg[1]) + ".\nالخدمة: جوجل.\n" + TTS_PICK_VOICE, ttsVoiceKeyboard(tlg[1]));
          return;
        }
        let svcNow = null;
        try { svcNow = await env.STATE.get("ttssvc"); } catch (e) {}
        await say(env, chatId, "اللغة: " + ttsLangLabel(tlg[1]) + ".\n" + TTS_PICK_SVC, ttsSvcKeyboardCh(tlg[1], svcNow));
        return;
      }
      if (tvc) {
        try { await env.STATE.put("ttslang", tvc[1]); } catch (e) {}
        const voice = "جوجل " + ttsLangLabel(tvc[1]);
        try { await env.STATE.put("ttsvoice", voice); } catch (e) {}
        await ttsArm(env, chatId);
        await say(env, chatId, "الصوت: " + voice + ".\n" + TTS_ASK, {
          inline_keyboard: [[{ text: TTS_CH, callback_data: "t:ch:sv" }]],
        });
        return;
      }
      if (pf) {
        const id = pf[2];
        if (pf[1] === "no") {
          try { await env.STATE.delete("pfd:" + id); } catch (e) {}
          try { await env.STATE.delete("pfcur:" + chatId); } catch (e) {}
          await say(env, chatId, "تمام، مفيش أي تغيير.");
          return;
        }
        let rec = null;
        try { rec = await env.STATE.get("pfd:" + id, "json"); } catch (e) {}
        if (!rec || !rec.content) { await say(env, chatId, FILE_GONE); return; }
        const ok = await sendDocText(env, chatId, rec.name, rec.content);
        try { await env.STATE.delete("pfd:" + id); } catch (e) {}
        try { await env.STATE.delete("pfcur:" + chatId); } catch (e) {}
        await say(env, chatId, ok ? "اتعدل وبعتهولك: " + rec.name : "التعديل جاهز بس تيليجرام رفض يبعت الملف.");
        return;
      }
      if (ap) {
        const id = ap[2];
        if (ap[1] === "no") {
          try { await env.STATE.delete("ap:" + id); } catch (e) {}
          await say(env, chatId, "تمام، مش هبني حاجة.");
          return;
        }
        let rec = null;
        try { rec = await env.STATE.get("ap:" + id, "json"); } catch (e) {}
        if (!rec || !rec.spec) { await say(env, chatId, PENDING_GONE); return; }
        try { await env.STATE.delete("ap:" + id); } catch (e) {}
        await buildApp(env, chatId, rec);
        return;
      }
      if (!m) return;
      let rec = null;
      try {
        rec = await env.STATE.get("f:" + m[2], "json");
      } catch (e) {
        safeLog("state read failed", String(e));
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
  // a bare number is never something he typed to talk to the bot: it is a login code
  // or a code he copied. Answer nothing, and record nothing, so his history stays clean.
  const maybeCode = String(msg.text || "").trim();
  if (/^[0-9]{4,8}$/.test(maybeCode)) {
    let isCode = false;
    try {
      const ch = await dashSign(env, "code:" + maybeCode);
      isCode = !!(ch && (await env.STATE.get("dashc:" + ch)));
    } catch (e) { isCode = false; }
    if (isCode) return new Response("ok", { status: 200, headers: { "x-stems-code": "1" } });
  }

  const text = (msg.text || "").trim().toLowerCase();
  const reply = async (t, markup) => {
    const sent = await say(env, chatId, t, markup);
    return new Response("ok", { status: 200, headers: { "x-stems-ms": String(Date.now() - t0), "x-stems-sent": String(sent) } });
  };

  if (text.startsWith("/start")) return reply(START, KB);
  // the three keyboard buttons, before anything else so a file being open cannot swallow them
  if (text === "تغيير النموذج") return reply(PICK_CAT, catKeyboard());
  if (text === "فصل الموسيقى عن الصوت") return reply(NOT_AUDIO, KB);
  if (text === "تحويل النص إلى كلام") {
    await ttsEntry(env, chatId);
    return new Response("ok", { status: 200, headers: { "x-stems-ms": String(Date.now() - t0), "x-stems-tts": "1" } });
  }
  if (text.startsWith("/memory")) {
    const facts = (await env.STATE.get("facts:" + chatId, "json")) || [];
    const sum = await env.STATE.get("sum:" + chatId, "json");
    const lines = [];
    if (facts.length) { lines.push("اللي فاكره عنك:"); for (const f of facts.slice(0, 20)) lines.push("- " + f); }
    if (sum && sum.text) lines.push("ملخص آخر الكلام: " + String(sum.text).slice(0, 600));
    if (!lines.length) lines.push("مفيش حاجة محفوظة عنك لسه.");
    return reply(lines.join("\n"));
  }
  if (text.startsWith("/forget")) {
    try { await env.STATE.delete("facts:" + chatId); } catch (e) {}
    try { await env.STATE.delete("sum:" + chatId); } catch (e) {}
    try { await env.STATE.delete("h:" + chatId); } catch (e) {}
    return reply("مسحت كل اللي كنت فاكره عنك.");
  }
  if (text.startsWith("/help")) return reply(HELP);
  if (text.startsWith("/change_model") || text.startsWith("/model") || text.startsWith("/models")) {
    return reply(PICK_CAT, catKeyboard());
  }
  if (text.startsWith("/cancel")) {
    try { await env.STATE.delete("pfcur:" + chatId); } catch (e) {}
    try { await env.STATE.delete("ttsmode:" + chatId); } catch (e) {}
    try { await env.STATE.delete("gemask:" + chatId); } catch (e) {}
    try { await env.STATE.delete("tonemask:" + chatId); } catch (e) {}
    try { await env.STATE.delete("ttstext:" + chatId); } catch (e) {}
    return reply("تمام، اتلغى.");
  }

  // ---- he is sending the Gemini key: take it, delete his message, never echo it
  let gemask = null;
  try { gemask = await env.STATE.get("gemask:" + chatId); } catch (e) {}
  // he sometimes pastes the key without being asked: a message that is only a key
  // shape is taken the same way, so it never reaches the model or the history
  if (!gemask && msg.text && !String(msg.text).trim().startsWith("/") && isGemKey(String(msg.text).trim())) gemask = "1";
  if (gemask && text && !text.startsWith("/")) {
    const rawKey = String(msg.text || "").trim();
    ctx.waitUntil((async () => {
      if (msg.message_id) { try { await tg(env, "deleteMessage", { chat_id: chatId, message_id: msg.message_id }); } catch (e) {} }
      if (!isGemKey(rawKey)) {
        await say(env, chatId, GEM_KEY_BAD);
        return;
      }
      try { await env.STATE.delete("gemask:" + chatId); } catch (e) {}
      try { await env.STATE.put("gemkey", rawKey); } catch (e) { safeLog("gemkey save failed"); await say(env, chatId, GEM_KEY_ERR); return; }
      try { await env.STATE.put("ttssvc", "m"); } catch (e) {}
      await say(env, chatId, GEM_KEY_OK);
      await gemVoicesPage(env, chatId, 0);
    })());
    return new Response("ok", { status: 200, headers: { "x-stems-ms": String(Date.now() - t0), "x-stems-gem": "1" } });
  }

  // ---- he is typing the tone he wants, in his own words
  let tonemask = null;
  try { tonemask = await env.STATE.get("tonemask:" + chatId); } catch (e) {}
  if (tonemask && text && !text.startsWith("/")) {
    const rawTone = String(msg.text || "").replace(/\s+/g, " ").trim().slice(0, 120);
    ctx.waitUntil((async () => {
      try { await env.STATE.delete("tonemask:" + chatId); } catch (e) {}
      try { await env.STATE.put("tone", "x:" + rawTone); } catch (e) {}
      let pend = null;
      try { pend = await env.STATE.get("ttstext:" + chatId); } catch (e) {}
      if (!pend) { await say(env, chatId, TTS_TONE_SAVED + rawTone + "."); return; }
      try { await env.STATE.delete("ttstext:" + chatId); } catch (e) {}
      await ttsConvert(env, chatId, pend);
    })());
    return new Response("ok", { status: 200, headers: { "x-stems-ms": String(Date.now() - t0), "x-stems-tone": "1" } });
  }

  // ---- a voice note is the instruction itself: hear it, then treat it as typed text
  if (msg.voice && msg.voice.file_id) {
    // a voice note is always answered in text, and it cancels any pending one-time TTS
    try { await env.STATE.delete("ttsmode:" + chatId); } catch (e) {}
    ctx.waitUntil((async () => {
      await tg(env, "sendChatAction", { chat_id: chatId, action: "typing" });
      let heard = "";
      try { heard = await transcribeVoice(env, msg.voice.file_id); } catch (e) { safeLog("voice failed", String(e)); }
      if (!cleanHeard(heard)) { await say(env, chatId, VOICE_FAIL); return; }
      let curId = null;
      try { curId = await env.STATE.get("pfcur:" + chatId); } catch (e) {}
      if (curId) { await startFileEdit(env, chatId, curId, heard); return; }
      if (wantsApp(heard)) { await startApp(env, chatId, heard); return; }
      await chatReply(env, chatId, heard);
    })());
    return new Response("ok", { status: 200, headers: { "x-stems-ms": String(Date.now() - t0), "x-stems-voice": "1" } });
  }

  // ---- a text or code file: keep it, then ask what to change
  if (msg.document && msg.document.file_id && looksText(msg.document.file_name, msg.document.mime_type)) {
    ctx.waitUntil((async () => {
      const content = await tgFileText(env, msg.document.file_id);
      if (content === null) { await say(env, chatId, "مقدرتش أقرا الملف ده. ابعته تاني."); return; }
      if (content.length > FILE_EDIT_MAX) { await say(env, chatId, FILE_EDIT_BIG); return; }
      const id = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
      try {
        await env.STATE.put("pf:" + id, JSON.stringify({ name: String(msg.document.file_name || "file.txt"), content, at: Date.now() }), { expirationTtl: 7200 });
        await env.STATE.put("pfcur:" + chatId, id, { expirationTtl: 7200 });
      } catch (e) { safeLog("file store failed", String(e)); }
      await say(env, chatId, FILE_START + "\n" + FILE_ASK);
    })());
    return new Response("ok", { status: 200, headers: { "x-stems-ms": String(Date.now() - t0), "x-stems-file": "1" } });
  }

  // an uploaded audio file stays a track to separate
  let audio = msg.audio || msg.document;
  if (msg.document && !String(msg.document.mime_type || "").startsWith("audio/")) audio = null;

  // ---- plain text with nothing attached: answer as an assistant
  const raw = (msg.text || "").trim();
  if (!audio && raw && (REM_LIST.test(raw) || REM_CANCEL.test(raw) || (REM_ASK.test(raw) && REM_TIME.test(raw)))) {
    ctx.waitUntil((async () => {
      try { await remHandle(env, chatId, raw); } catch (e) { safeLog("reminder failed", String(e)); await say(env, chatId, REM_SET_FAIL); }
    })());
    return new Response("ok", { status: 200, headers: { "x-stems-rem": "1" } });
  }
  if (!audio && raw && (NOTE_ADD.test(raw) || NOTE_LIST.test(raw) || NOTE_DEL.test(raw) || TASK_ADD.test(raw) || TASK_LIST.test(raw) || TASK_DONE.test(raw))) {
    ctx.waitUntil((async () => {
      try { await memHandle(env, chatId, raw); } catch (e) { safeLog("memory failed", String(e)); await say(env, chatId, "مقدرتش أنفذ الطلب دلوقتي. جرب تاني."); }
    })());
    return new Response("ok", { status: 200, headers: { "x-stems-mem": "1" } });
  }
  const clip = TIKTOK.exec(raw);
  if (!audio && clip && !CLIP_TALK.test(raw) && (CLIP_ASK.test(raw) || raw.replace(clip[1], "").trim().length < 3)) {
    ctx.waitUntil((async () => {
      await say(env, chatId, CLIP_WAIT);
      const wantAudio = CLIP_AUDIO.test(raw);
      let got = null;
      try { got = await tiktokFile(clip[1], wantAudio); } catch (e) { safeLog("clip failed", String(e)); }
      if (!got) { await say(env, chatId, CLIP_DOWN); return; }
      const sent = await sendFile(env, chatId, got.url, got.name);
      if (sent.ok) await say(env, chatId, wantAudio ? CLIP_SENT_AUDIO : CLIP_SENT_VIDEO);
      else if (sent.why === "big") await say(env, chatId, FILE_BIG);
      else await say(env, chatId, CLIP_DOWN);
    })());
    return new Response("ok", { status: 200, headers: { "x-stems-ms": String(Date.now() - t0), "x-stems-clip": "1" } });
  }
  if (!audio && raw && wantsApp(raw)) {
    ctx.waitUntil((async () => {
      try { await startApp(env, chatId, raw); } catch (e) { safeLog("app start failed", String(e)); await say(env, chatId, APP_BAD); }
    })());
    return new Response("ok", { status: 200, headers: { "x-stems-ms": String(Date.now() - t0), "x-stems-app": "1" } });
  }

  // a short follow-up line while an app request is still open joins that request
  if (!audio && raw) {
    let openApp = null;
    try { openApp = await appLastGet(env, chatId); } catch (e) {}
    if (openApp && normAr(raw).length <= 300 && APP_CONT.test(normAr(raw))) {
      ctx.waitUntil((async () => {
        try { await appTakeOver(env, chatId, raw); } catch (e) { safeLog("app follow failed", String(e)); await say(env, chatId, APP_BAD); }
      })());
      return new Response("ok", { status: 200, headers: { "x-stems-ms": String(Date.now() - t0), "x-stems-app": "1" } });
    }
  }

  if (!audio && raw) {
    let ttsOn = null;
    try { ttsOn = await env.STATE.get("ttsmode:" + chatId); } catch (e) {}
    if (ttsOn) {
      try { await env.STATE.delete("ttsmode:" + chatId); } catch (e) {}
      ctx.waitUntil((async () => {
        await tg(env, "sendChatAction", { chat_id: chatId, action: "typing" });
        const s = await ttsSaved(env);
        if (svcTakesTone(s.svc) && (await gemKey(env))) {
          try { await env.STATE.put("ttstext:" + chatId, raw.slice(0, 4000), { expirationTtl: 900 }); } catch (e) {}
          await say(env, chatId, TTS_TONE_PICK + " المحفوظ: " + toneLabel(s.tone) + ".", toneKeyboard());
          return;
        }
        if (s.svc === "m") { await say(env, chatId, GEM_NOKEY); return; }
        await ttsConvert(env, chatId, raw);
      })());
      return new Response("ok", { status: 200, headers: { "x-stems-ms": String(Date.now() - t0), "x-stems-tts": "1" } });
    }
    let curId = null;
    try { curId = await env.STATE.get("pfcur:" + chatId); } catch (e) {}
    if (curId) {
      ctx.waitUntil((async () => {
        await startFileEdit(env, chatId, curId, raw);
      })());
      return new Response("ok", { status: 200, headers: { "x-stems-ms": String(Date.now() - t0), "x-stems-edit": "1" } });
    }
    ctx.waitUntil((async () => {
      await tg(env, "sendChatAction", { chat_id: chatId, action: "typing" });
      await chatReply(env, chatId, raw);
    })());
    return new Response("ok", { status: 200, headers: { "x-stems-ms": String(Date.now() - t0), "x-stems-chat": "1" } });
  }

  if (!audio || !audio.file_id) return reply(NOT_AUDIO);
  if (Number(audio.file_size || 0) > MAX_DOWNLOAD) return reply(TOO_BIG);
  if (!(await flagOn(env, "flag:sep"))) return reply(FLAG_OFF_SEP);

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
    safeLog("state write failed", String(e));
  }
  return reply(PICK, keyboard("m", key, DEFAULT));
}

// ---- Dashboard (/dash): owner login with a one-time code sent on Telegram ----
const DASH_PATH = "/dash";
const DASH_MSG = {
  sent: "بعتنا كود على تليجرام. اكتبه تحت واضغط دخول.",
  bad: "الكود غلط أو انتهت صلاحيته. اطلب كود جديد.",
  slow: "استنى دقيقة قبل ما تطلب كود تاني.",
  locked: "محاولات كتير. استنى ربع ساعة وجرب تاني.",
  off: "الدخول مش متاح دلوقتي.",
  out: "خرجت من اللوحة.",
  saved: "تم الحفظ.",
  bcok: "اتبعتت.",
  bcnone: "مفيش حد تتبعتله الرسالة، فما اتبعتش حاجة."
};

function dashHtml(body) {
  const css = 'body{font-family:system-ui,Tahoma,Arial,sans-serif;margin:0;padding:20px;line-height:1.8;background:#fff;color:#111}main{max-width:420px}h1{font-size:22px;margin:0 0 10px}p{font-size:17px;margin:0 0 14px}label{display:block;font-size:17px;margin:16px 0 6px}input,textarea{font-size:18px;padding:10px;width:100%;max-width:340px;border:2px solid #111;border-radius:6px;background:#fff;color:#111}button{font-size:18px;padding:12px 18px;margin:8px 0;border:2px solid #111;border-radius:6px;background:#fff;color:#111}button.go{background:#111;color:#fff}div.msg{font-size:17px;border:2px solid #111;border-radius:6px;padding:10px;margin:0 0 16px}';
  return '<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>لوحة التحكم</title><style>' + css + '</style></head><body><main>' + body + '</main></body></html>';
}

function dashRes(body, status) {
  return new Response(body, { status: status || 200, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

function dashRedirect(m) {
  return new Response(null, { status: 303, headers: { location: DASH_PATH + "?m=" + m, "cache-control": "no-store" } });
}

async function dashSign(env, data) {
  const s = String(env.DASH_SESSION_KEY || "");
  if (!s) return null;
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(s), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(data));
  return [...new Uint8Array(sig)].map(function (b) { return b.toString(16).padStart(2, "0"); }).join("");
}

async function dashSessionOk(request, env) {
  const c = request.headers.get("cookie") || "";
  const m = c.match(/(?:^|; )stems_dash=([^;]+)/);
  if (!m) return false;
  const v = decodeURIComponent(m[1]);
  const dot = v.indexOf(".");
  if (dot < 1) return false;
  const exp = v.slice(0, dot);
  const sig = v.slice(dot + 1);
  if (!exp || exp.replace(/[^0-9]/g, "") !== exp) return false;
  if (Number(exp) < Date.now()) return false;
  const want = await dashSign(env, "dash:" + exp);
  if (!want || want.length !== sig.length) return false;
  let diff = 0;
  for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ sig.charCodeAt(i);
  return diff === 0;
}

// ---- Dashboard read-only screens ----
function dashEsc(s) {
  return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function dashWhen(ts) {
  const n = Number(ts || 0);
  if (!n) return "";
  const d = new Date(n + 7200000);
  const p = function (x) { return (x < 10 ? "0" : "") + x; };
  return d.getUTCFullYear() + "-" + p(d.getUTCMonth() + 1) + "-" + p(d.getUTCDate()) + " " + p(d.getUTCHours()) + ":" + p(d.getUTCMinutes());
}

async function dashErr(env, e) {
  try {
    const name = String((e && e.name) || "Error").slice(0, 40);
    const msg = String((e && e.message) || "").slice(0, 160);
    let list = [];
    try { list = (await env.STATE.get("errlog", "json")) || []; } catch (e2) { list = []; }
    if (!Array.isArray(list)) list = [];
    list.unshift({ at: Date.now(), t: name + ": " + msg });
    await env.STATE.put("errlog", JSON.stringify(list.slice(0, 20)));
  } catch (e3) {}
}

function dashNav(active) {
  const items = [["status", "الحالة"], ["users", "المستخدمين"], ["models", "الموديلات"], ["toggles", "التحكم"], ["broadcast", "الرسالة الجماعية"], ["errors", "الأخطاء"]];
  let h = '<nav><ul>';
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    h += "<li>" + (it[0] === active ? "<strong>" + it[1] + "</strong>" : '<a href="' + DASH_PATH + "?p=" + it[0] + '">' + it[1] + "</a>") + "</li>";
  }
  h += "</ul></nav>";
  h += '<form method="post" action="' + DASH_PATH + '/out"><button type="submit">خروج</button></form>';
  return h;
}

async function dashStatus(env) {
  let hook = null;
  let hookErr = "";
  try {
    const r = await fetch("https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/getWebhookInfo");
    const j = await r.json();
    if (j && j.ok) hook = j.result;
    else hookErr = String((j && j.description) || "");
  } catch (e) { hookErr = "تعذر الاتصال بتليجرام"; }
  let last = 0;
  try { last = Number(await env.STATE.get("lastupd") || 0); } catch (e) {}
  let out = "<h1>الحالة</h1>" + dashNav("status");
  out += "<h2>الويبهوك</h2>";
  if (hook) {
    out += "<p>الويبهوك متصل: " + (hook.url ? "أيوه" : "لأ") + "</p>";
    out += "<p>تحديثات مستنية عند تليجرام: " + String(hook.pending_update_count || 0) + "</p>";
    if (hook.last_error_date) {
      out += "<p>آخر خطأ من تليجرام: " + dashWhen(Number(hook.last_error_date) * 1000) + " بتوقيت القاهرة، " + dashEsc(String(hook.last_error_message || "")) + "</p>";
    } else {
      out += "<p>آخر خطأ من تليجرام: مفيش</p>";
    }
  } else {
    out += "<p>حالة الويبهوك مش متاحة دلوقتي" + (hookErr ? ": " + dashEsc(hookErr) : "") + "</p>";
  }
  out += "<h2>آخر رسالة وصلت للبوت</h2>";
  out += "<p>" + (last ? dashWhen(last) + " بتوقيت القاهرة" : "مفيش رسايل متسجلة من ٢٦ ديسمبر ٢٠٢٦") + "</p>";
  out += "<h2>النسخة اللي شغالة</h2>";
  out += "<p>مش متاحة من جوه السيرفر. عشان تظهر محتاجة صلاحية قراءة من كلاودفلير أو ربط بيانات النسخة، والاتنين مش موجودين دلوقتي.</p>";
  return out;
}

async function dashUsers(env) {
  let total = 0;
  let more = false;
  try {
    let cursor = undefined;
    for (let i = 0; i < 10; i++) {
      const res = await env.STATE.list({ prefix: "seen:", cursor: cursor });
      total += res.keys.length;
      if (res.list_complete) { more = false; break; }
      cursor = res.cursor;
      more = true;
    }
  } catch (e) {
    return "<h1>المستخدمين</h1>" + dashNav("users") + "<p>العدد مش متاح دلوقتي.</p>";
  }
  let out = "<h1>المستخدمين</h1>" + dashNav("users");
  out += "<p>عدد المحادثات اللي البوت شافها من ٢٦ ديسمبر ٢٠٢٦: " + String(total) + "</p>";
  if (more) out += "<p>العدد أكبر من ١٠٠٠٠ والعد وقف عند ١٠٠٠٠.</p>";
  out += "<p>العد بيبدأ من ٢٦ ديسمبر ٢٠٢٦ لأن البوت ما كانش بيسجل المحادثات قبل التاريخ ده، فمش بيشمل أي حد كلم البوت قبل كده.</p>";
  return out;
}

async function dashModels(env) {
  const get = async function (k) { try { return await env.STATE.get(k); } catch (e) { return null; } };
  const pref = await get("pref");
  const cpref = await get("cpref");
  const kpref = await get("kpref");
  const sepDefault = MODELS.find(function (x) { return x.code === DEFAULT; });
  const block = function (title, list, cat, marked, fallback) {
    let h = "<h2>" + title + "</h2>";
    h += "<p>المختار دلوقتي: " + dashEsc(marked ? marked.label : fallback) + "</p>";
    for (let i = 0; i < list.length; i++) {
      h += '<form method="post" action="' + DASH_PATH + '/model"><input type="hidden" name="cat" value="' + cat + '"><input type="hidden" name="code" value="' + list[i].code + '"><button type="submit">' + dashEsc(list[i].label) + "</button></form>";
    }
    return h;
  };
  let out = "<h1>الموديلات</h1>" + dashNav("models");
  out += block("موديل فصل الموسيقى", MODELS, "s", MODELS.find(function (x) { return x.code === pref; }), sepDefault ? sepDefault.label + " (الافتراضي)" : "مفيش اختيار محفوظ");
  out += block("موديل المحادثة", CHAT_MODELS.filter(function (x) { return (x.cat || "a") === "a"; }), "a", CHAT_MODELS.find(function (x) { return x.code === cpref; }), "مفيش اختيار محفوظ");
  out += block("موديل البرمجة", CHAT_MODELS.filter(function (x) { return (x.cat || "a") === "p"; }), "p", CHAT_MODELS.find(function (x) { return x.code === kpref; }), "مفيش اختيار محفوظ");
  return out;
}

async function dashErrors(env) {
  let list = [];
  try { list = (await env.STATE.get("errlog", "json")) || []; } catch (e) { list = []; }
  if (!Array.isArray(list)) list = [];
  let out = "<h1>الأخطاء</h1>" + dashNav("errors");
  if (list.length) {
    out += "<p>آخر الأخطاء غير المتوقعة، الأحدث الأول.</p><ol>";
    for (let i = 0; i < list.length; i++) {
      out += "<li>" + dashWhen(list[i] && list[i].at) + " بتوقيت القاهرة، " + dashEsc(list[i] && list[i].t) + "</li>";
    }
    out += "</ol>";
  } else {
    out += "<p>مفيش أخطاء مسجلة من ٢٦ ديسمبر ٢٠٢٦. البوت ما كانش بيسجل الأخطاء قبل التاريخ ده.</p>";
  }
  out += "<p>اللي بيتسجل هنا اسم الخطأ ورسالته بس، من غير أي نص من رسايل الناس.</p>";
  return out;
}

const FLAG_OFF_SEP = "فصل الموسيقى مقفول دلوقتي من لوحة التحكم.";
const FLAG_OFF_APP = "بناء التطبيقات مقفول دلوقتي من لوحة التحكم.";
const FLAG_OFF_TTS = "تحويل النص إلى كلام مقفول دلوقتي من لوحة التحكم.";

async function flagOn(env, k) {
  try {
    const v = await env.STATE.get(k);
    return v === "0" ? false : true;
  } catch (e) { return true; }
}

async function dashSeenList(env, cap) {
  const out = [];
  try {
    let cursor = undefined;
    for (let i = 0; i < 10; i++) {
      const res = await env.STATE.list({ prefix: "seen:", cursor: cursor });
      for (let k = 0; k < res.keys.length; k++) {
        const id = String(res.keys[k].name || "").slice(5);
        if (id && out.indexOf(id) === -1) out.push(id);
        if (out.length >= cap) return out;
      }
      if (res.list_complete) break;
      cursor = res.cursor;
    }
  } catch (e) {}
  return out;
}

async function dashBroadcast(env, url) {
  let out = "<h1>الرسالة الجماعية</h1>" + dashNav("broadcast");
  let last = null;
  try { last = await env.STATE.get("bclast", "json"); } catch (e) { last = null; }
  if (last) {
    out += "<h2>آخر رسالة جماعية</h2>";
    out += "<p>" + dashWhen(last.at) + " بتوقيت القاهرة، اتبعتت لـ " + String(last.sent || 0) + " وفشلت لـ " + String(last.failed || 0) + ".</p>";
  }
  const list = await dashSeenList(env, 201);
  const count = list.length > 200 ? 200 : list.length;
  out += "<h2>رسالة جديدة</h2>";
  out += "<p>" + (count === 0 ? "مفيش محادثات مسجلة عند البوت لسه، فمفيش حد تتبعتله الرسالة." : (count === 1 ? "هتتبعت لمحادثة واحدة." : "هتتبعت لـ " + String(count) + " محادثة مسجلة عند البوت.")) + "</p>";
  out += '<form method="post" action="' + DASH_PATH + '/bc-prev"><label for="bc">نص الرسالة</label><textarea id="bc" name="text" rows="6" required></textarea><button class="go" type="submit">مراجعة</button></form>';
  return out;
}

async function dashBcConfirm(env, url) {
  const id = String(url.searchParams.get("id") || "");
  let text = null;
  try { text = await env.STATE.get("bc:" + id); } catch (e) { text = null; }
  if (!text) return "<h1>الرسالة الجماعية</h1>" + dashNav("broadcast") + "<p>المراجعة دي انتهت صلاحيتها. اكتب الرسالة من الأول.</p>";
  const list = await dashSeenList(env, 201);
  const count = list.length > 200 ? 200 : list.length;
  let out = "<h1>مراجعة الرسالة</h1>" + dashNav("broadcast");
  out += "<h2>النص اللي هيتبعت</h2>";
  out += "<p>" + dashEsc(text).split(String.fromCharCode(10)).join("<br>") + "</p>";
  out += "<h2>عدد المستلمين</h2>";
  if (count === 0) {
    out += "<p>مفيش حد تتبعتله الرسالة دلوقتي، فمش هتتبعت.</p>";
  } else {
    out += "<p>" + (count === 1 ? "هتتبعت لمحادثة واحدة." : "هتتبعت لـ " + String(count) + " محادثة.") + "</p>";
    out += '<form method="post" action="' + DASH_PATH + '/bc-send"><input type="hidden" name="id" value="' + dashEsc(id) + '"><button class="go" type="submit">ابعت دلوقتي</button></form>';
  }
  return out;
}

async function dashToggles(env) {
  const items = [["flag:sep", "فصل الموسيقى"], ["flag:app", "بناء التطبيقات"], ["flag:tts", "تحويل النص إلى كلام"]];
  let out = "<h1>التحكم</h1>" + dashNav("toggles");
  for (let i = 0; i < items.length; i++) {
    const on = await flagOn(env, items[i][0]);
    out += "<h2>" + items[i][1] + "</h2>";
    out += "<p>دلوقتي: " + (on ? "شغال" : "مقفول") + "</p>";
    out += '<form method="post" action="' + DASH_PATH + '/flag"><input type="hidden" name="name" value="' + items[i][0] + '"><input type="hidden" name="value" value="' + (on ? "0" : "1") + '"><button type="submit">' + (on ? "اقفله" : "شغله") + "</button></form>";
  }
  return out;
}

async function dashScreens(env, url) {
  const p = String(url.searchParams.get("p") || "status");
  const m = String(url.searchParams.get("m") || "");
  const note = DASH_MSG[m] ? '<div class="msg" role="status">' + DASH_MSG[m] + "</div>" : "";
  let body;
  if (p === "users") body = await dashUsers(env);
  else if (p === "models") body = await dashModels(env);
  else if (p === "toggles") body = await dashToggles(env);
  else if (p === "broadcast") body = await dashBroadcast(env, url);
  else if (p === "bc") body = await dashBcConfirm(env, url);
  else if (p === "errors") body = await dashErrors(env);
  else body = await dashStatus(env);
  return dashHtml(note + body);
}
async function dashFetch(request, env, url) {
  const p = url.pathname;
  if (!String(env.DASH_SESSION_KEY || "")) return dashRes(dashHtml('<h1>لوحة التحكم</h1><div class="msg">' + DASH_MSG.off + '</div>'), 503);
  if (p === DASH_PATH) {
    if (request.method !== "GET") return dashRes(dashHtml('<h1>لوحة التحكم</h1><div class="msg">' + DASH_MSG.off + '</div>'), 405);
    if (await dashSessionOk(request, env)) {
      return dashRes(await dashScreens(env, url));
    }
    const m = String(url.searchParams.get("m") || "");
    const msg = DASH_MSG[m] ? '<div class="msg" role="status" aria-live="polite">' + DASH_MSG[m] + '</div>' : "";
    const body = '<h1>لوحة التحكم</h1><p>الدخول بكود بيتبعت على تليجرام صاحب البوت.</p>' + msg +
      '<form method="post" action="' + DASH_PATH + '/send"><button type="submit">ابعت كود الدخول</button></form>' +
      '<form method="post" action="' + DASH_PATH + '/verify"><label for="code">كود الدخول</label>' +
      '<input id="code" name="code" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="6" required>' +
      '<button class="go" type="submit">دخول</button></form>';
    return dashRes(dashHtml(body));
  }
  if (p !== DASH_PATH + "/send" && p !== DASH_PATH + "/verify") {
    if (!(await dashSessionOk(request, env))) return new Response("no", { status: 403 });
  }
  if (p === DASH_PATH + "/remtest") {
    const chat = "test:" + String(url.searchParams.get("chat") || "one");
    const text = String(url.searchParams.get("text") || "");
    const out = {};
    if (text === "dump") {
      out.list = await remCall(env, chat, { op: "list" });
      return dashRes(dashHtml("<pre>" + dashEsc(JSON.stringify(out, null, 1)) + "</pre>"));
    }
    let cap = null;
    try { cap = []; env.__capture = cap; } catch (e) { cap = null; }
    try { await remHandle(env, chat, text); out.ran = true; } catch (e) { out.err = String(e); }
    out.said = cap ? cap.map((x) => x.text) : null;
    try { delete env.__capture; } catch (e) {}
    return dashRes(dashHtml("<pre>" + dashEsc(JSON.stringify(out, null, 1)) + "</pre>"));
  }
  if (p === DASH_PATH + "/memtest") {
    const chat = "test:" + String(url.searchParams.get("chat") || "one");
    const text = String(url.searchParams.get("text") || "");
    const out = {};
    let cap = null;
    try { cap = []; env.__capture = cap; } catch (e) { cap = null; }
    try { await memHandle(env, chat, text); out.ran = true; } catch (e) { out.err = String(e); }
    out.said = cap ? cap.map((x) => x.text) : null;
    try { delete env.__capture; } catch (e) {}
    return dashRes(dashHtml("<pre>" + dashEsc(JSON.stringify(out, null, 1)) + "</pre>"));
  }
  if (p === DASH_PATH + "/cliptest") {
    const u = String(url.searchParams.get("u") || "");
    const out = { url: u };
    try {
      const r = await fetch("https://www.tikwm.com/api/?url=" + encodeURIComponent(u), { headers: { "user-agent": UA, accept: "application/json" } });
      out.status = r.status;
      const body = await r.text();
      out.body = body.slice(0, 300);
    } catch (e) { out.threw = String(e); }
    return dashRes(dashHtml("<pre>" + dashEsc(JSON.stringify(out, null, 1)) + "</pre>"));
  }
  if (p === DASH_PATH + "/send" && request.method === "POST") {
    let last = 0;
    try { last = Number(await env.STATE.get("dashlast") || 0); } catch (e) {}
    if (last && Date.now() - last < 60000) return dashRedirect("slow");
    const rnd = new Uint32Array(1);
    crypto.getRandomValues(rnd);
    const code = String(100000 + (rnd[0] % 900000));
    const h = await dashSign(env, "code:" + code);
    try { await env.STATE.put("dashlast", String(Date.now()), { expirationTtl: 3600 }); } catch (e) {}
    try { await env.STATE.put("dashc:" + h, "1", { expirationTtl: 300 }); } catch (e) {}
    const res = await tgCore(env, "sendMessage", JSON.stringify({ chat_id: String(env.OWNER_CHAT_ID), text: "كود الدخول للوحة التحكم: " + code + " (صالح خمس دقايق)" }), { retry: false });
    const sent = res.ok;
    return dashRedirect(sent ? "sent" : "off");
  }
  if (p === DASH_PATH + "/verify" && request.method === "POST") {
    const ip = String(request.headers.get("CF-Connecting-IP") || "?");
    let fails = 0;
    try { fails = Number(await env.STATE.get("dashf:" + ip) || 0); } catch (e) {}
    if (fails >= 5) return dashRedirect("locked");
    let code = "";
    try { const f = await request.formData(); code = String(f.get("code") || "").replace(/[^0-9]/g, "").slice(0, 6); } catch (e) { code = ""; }
    let ok = false;
    if (code.length === 6) {
      const h = await dashSign(env, "code:" + code);
      try { ok = !!(await env.STATE.get("dashc:" + h)); } catch (e) { ok = false; }
      if (ok) { try { await env.STATE.delete("dashc:" + h); } catch (e) {} }
    }
    if (!ok) {
      try { await env.STATE.put("dashf:" + ip, String(fails + 1), { expirationTtl: 900 }); } catch (e) {}
      return dashRedirect("bad");
    }
    try { await env.STATE.delete("dashf:" + ip); } catch (e) {}
    const exp = String(Date.now() + 43200000);
    const sig = await dashSign(env, "dash:" + exp);
    return new Response(null, { status: 303, headers: {
      location: DASH_PATH,
      "cache-control": "no-store",
      "set-cookie": "stems_dash=" + exp + "." + sig + "; Path=" + DASH_PATH + "; HttpOnly; Secure; SameSite=Strict; Max-Age=43200"
    }});
  }
  if (p === DASH_PATH + "/selftest") {
    const res = await tgCore(env, "getMe", "{}", { retry: false });
    const line = res.ok ? "الإرسال شغال. تيليجرام رد على الفحص." : "الإرسال مش شغال دلوقتي. كود " + String(res.status) + " " + dashEsc(res.desc);
    const clk = qtClock("Africa/Cairo");
    const clkLine = clk ? clk : "الوقت مش متاح في السيرفر.";
    const calcLine = qtCalc("7*(3+2)") || "الحساب مش شغال.";
    let deep = "";
    if (url.searchParams.get("deep") === "1") {
      const w = await qtWeather("القاهرة");
      const tr = await qtTranslate("hello", "ar");
    }
    return dashRes(dashHtml("<h1>فحص الإرسال</h1>" + dashNav("status") + "<p>" + line + "</p><p>الوقت: " + dashEsc(clkLine) + "</p><p>الحساب: " + dashEsc(calcLine) + "</p>" + deep));
  }
  if (p === DASH_PATH + "/model" && request.method === "POST") {
    let f = null;
    try { f = await request.formData(); } catch (e) { f = null; }
    const cat = String((f && f.get("cat")) || "");
    const code = String((f && f.get("code")) || "");
    let ok = false;
    if (cat === "s") {
      ok = MODELS.some(function (x) { return x.code === code; });
      if (ok) { try { await env.STATE.put("pref", code); } catch (e) { ok = false; } }
    } else if (cat === "a") {
      ok = CHAT_MODELS.some(function (x) { return x.code === code && (x.cat || "a") === "a"; });
      if (ok) { try { await env.STATE.put("cpref", code); } catch (e) { ok = false; } }
    } else if (cat === "p") {
      ok = CHAT_MODELS.some(function (x) { return x.code === code && (x.cat || "a") === "p"; });
      if (ok) { try { await env.STATE.put("kpref", code); } catch (e) { ok = false; } }
    }
    return new Response(null, { status: 303, headers: { location: DASH_PATH + "?p=models&m=" + (ok ? "saved" : "bad"), "cache-control": "no-store" } });
  }
  if (p === DASH_PATH + "/flag" && request.method === "POST") {
    let f = null;
    try { f = await request.formData(); } catch (e) { f = null; }
    const name = String((f && f.get("name")) || "");
    const value = String((f && f.get("value")) || "");
    const allowed = ["flag:sep", "flag:app", "flag:tts"];
    let ok = allowed.indexOf(name) > -1 && (value === "0" || value === "1");
    if (ok) { try { await env.STATE.put(name, value); } catch (e) { ok = false; } }
    return new Response(null, { status: 303, headers: { location: DASH_PATH + "?p=toggles&m=" + (ok ? "saved" : "bad"), "cache-control": "no-store" } });
  }
  if (p === DASH_PATH + "/bc-prev" && request.method === "POST") {
    let f = null;
    try { f = await request.formData(); } catch (e) { f = null; }
    const text = String((f && f.get("text")) || "").trim().slice(0, 3000);
    if (!text) return new Response(null, { status: 303, headers: { location: DASH_PATH + "?p=broadcast&m=bad", "cache-control": "no-store" } });
    const id = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
    try { await env.STATE.put("bc:" + id, text, { expirationTtl: 600 }); } catch (e) {}
    return new Response(null, { status: 303, headers: { location: DASH_PATH + "?p=bc&id=" + id, "cache-control": "no-store" } });
  }
  if (p === DASH_PATH + "/bc-send" && request.method === "POST") {
    let f = null;
    try { f = await request.formData(); } catch (e) { f = null; }
    const id = String((f && f.get("id")) || "");
    let text = null;
    try { text = await env.STATE.get("bc:" + id); } catch (e) { text = null; }
    if (!text) return new Response(null, { status: 303, headers: { location: DASH_PATH + "?p=broadcast&m=bad", "cache-control": "no-store" } });
    try { await env.STATE.delete("bc:" + id); } catch (e) {}
    const list = await dashSeenList(env, 200);
    if (!list.length) return new Response(null, { status: 303, headers: { location: DASH_PATH + "?p=broadcast&m=bcnone", "cache-control": "no-store" } });
    let sent = 0;
    let failed = 0;
    for (let i = 0; i < list.length; i++) {
      let ok = false;
      let stop = false;
      const res = await tgCore(env, "sendMessage", JSON.stringify({ chat_id: list[i], text: text }), { retry: false });
      ok = res.ok;
      if (!ok && res.status === 429) stop = true;
      if (ok) sent++; else failed++;
      if (stop) break;
      if (i % 20 === 19) await new Promise(function (res) { setTimeout(res, 1000); });
    }
    const rec = { at: Date.now(), total: list.length, sent: sent, failed: failed, text: text.slice(0, 300) };
    try { await env.STATE.put("bclast", JSON.stringify(rec)); } catch (e) {}
    let log = [];
    try { log = (await env.STATE.get("bclog", "json")) || []; } catch (e) { log = []; }
    if (!Array.isArray(log)) log = [];
    log.unshift(rec);
    try { await env.STATE.put("bclog", JSON.stringify(log.slice(0, 20))); } catch (e) {}
    return new Response(null, { status: 303, headers: { location: DASH_PATH + "?p=broadcast&m=bcok", "cache-control": "no-store" } });
  }
  if (p === DASH_PATH + "/out" && request.method === "POST") {
    return new Response(null, { status: 303, headers: {
      location: DASH_PATH + "?m=out",
      "cache-control": "no-store",
      "set-cookie": "stems_dash=; Path=" + DASH_PATH + "; HttpOnly; Secure; SameSite=Strict; Max-Age=0"
    }});
  }
  return new Response("no", { status: 404 });
}
// ---- reminders: one durable object per chat, an alarm wakes it and it sends.
// He books, lists and cancels in plain Arabic; nothing is stored outside his chat.
const REM_MAX = 20;
const REM_BAD = "مقدرتش أفهم الميعاد. قول مثلا: فكرني بعد ١٠ دقايق أشرب مياه، أو فكرني الساعة ٥ أروح الجيم.";
const REM_NONE = "مفيش تذكيرات متسجلة دلوقتي.";
const REM_MANY = "عندك تذكيرات كتير مسجلة. امسح واحد الأول وبعدين سجل التاني.";
const REM_SET_FAIL = "مقدرتش أسجل التذكير دلوقتي. جرب تاني بعد شوية.";
const REM_ASK = /^(فكرني|فكرنى|ذكرني|ذكرنى|نبهني|نبهنى)/;
const REM_TIME = /(بعد|الساعة|الساعه|بكرة|دقايق|دقائق|دقيقه|دقيقة|دقيقتين|ساعات|ساعتين|ساعة|ساعه|الصبح|الفجر|بالليل|الليل|الضهر|يومين|يوم|ايام|أيام)/;
const REM_LIST = /^(المنبهات|التذكيرات|فكرني بإيه|فكرني بايه|مواعيدي)\s*[.؟!]*$/;
const REM_CANCEL = /^(الغي|ألغي|الغى|امسح|شيل)\s+(التذكير|المنبه|تذكير|منبه)\s+([0-9٠-٩]+)/;

function remArNum(n) {
  const d = ["٠", "١", "٢", "٣", "٤", "٥", "٦", "٧", "٨", "٩"];
  return String(n).split("").map((c) => (c >= "0" && c <= "9" ? d[Number(c)] : c)).join("");
}

function remLatin(s) {
  const m = { "٠": "0", "١": "1", "٢": "2", "٣": "3", "٤": "4", "٥": "5", "٦": "6", "٧": "7", "٨": "8", "٩": "9" };
  return String(s || "").replace(/[٠-٩]/g, (c) => m[c]);
}

function remOffset(ms) {
  const p = new Intl.DateTimeFormat("en-US", {
    timeZone: "Africa/Cairo", hour12: false,
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(new Date(ms));
  const o = {};
  for (const x of p) o[x.type] = x.value;
  const asUtc = Date.UTC(Number(o.year), Number(o.month) - 1, Number(o.day), Number(o.hour) % 24, Number(o.minute), Number(o.second));
  return asUtc - Math.floor(ms / 1000) * 1000;
}

function remCairoToUtc(y, mo, d, h, mi) {
  let guess = Date.UTC(y, mo - 1, d, h, mi, 0);
  for (let k = 0; k < 2; k++) guess = Date.UTC(y, mo - 1, d, h, mi, 0) - remOffset(guess);
  return guess;
}

function remParts(ms) {
  const p = new Intl.DateTimeFormat("en-US", {
    timeZone: "Africa/Cairo", hour12: false,
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit",
  }).formatToParts(new Date(ms));
  const o = {};
  for (const x of p) o[x.type] = x.value;
  return { y: Number(o.year), mo: Number(o.month), d: Number(o.day), h: Number(o.hour) % 24, mi: Number(o.minute) };
}

function remClock(ms) {
  const p = remParts(ms);
  const h12 = p.h % 12 === 0 ? 12 : p.h % 12;
  const mm = p.mi < 10 ? "0" + p.mi : String(p.mi);
  return remArNum(h12) + ":" + remArNum(mm) + " " + (p.h < 12 ? "ص" : "م");
}

function remParse(text) {
  const t = remLatin(String(text || "")).trim();
  const frac = /بعد\s+(نص|نصف|ربع|تلت)\s*(ساعة|ساعه)\s*(.*)$/.exec(t);
  if (frac) {
    const fmins = frac[1] === "ربع" ? 15 : (frac[1] === "تلت" ? 20 : 30);
    const fwhat = (frac[3] || "").trim();
    return { at: Date.now() + fmins * 60000, what: fwhat, label: "بعد " + frac[1] + " ساعة" };
  }
  const rel = /بعد\s+([0-9]+)?\s*(\S+)\s*(.*)$/.exec(t);
  if (rel) {
    const unit = rel[2] || "";
    const what = (rel[3] || "").trim();
    const given = rel[1] === undefined ? 0 : Number(rel[1]);
    let n = given;
    let mins = 0;
    if (unit.indexOf("دق") > -1) mins = given || (unit.indexOf("دقيقتين") === 0 ? 2 : 0);
    else if (unit.indexOf("ساع") > -1) { if (!n && unit.indexOf("ساعتين") === 0) n = 2; mins = n * 60; }
    else if (unit.indexOf("يوم") > -1 || unit.indexOf("يام") > -1) { if (!n && unit.indexOf("يومين") === 0) n = 2; mins = n * 1440; }
    if (mins >= 1 && mins <= 60 * 24 * 30) {
      const label = "بعد " + (given ? remArNum(given) + " " : "") + unit;
      return { at: Date.now() + mins * 60000, what, label };
    }
  }
  const clk = /(بكرة\s+)?(?:الساعة|الساعه)\s+([0-9]{1,2})(?::([0-9]{2}))?\s*(بعد الضهر|الصبح|الفجر|بالليل|العشاء|العشا|العصر|الظهر|الضهر|ص|م)?\s*(.*)$/.exec(t);
  if (clk) {
    const tomorrow = !!clk[1];
    let h = Number(clk[2]);
    let mi = clk[3] ? Number(clk[3]) : 0;
    const mark = clk[4] || "";
    let what = (clk[5] || "").trim();
    const half = /^(?:و\s*النص|والنص|ونص|و\s*الربع|والربع|وربع)\s*/.exec(what);
    if (half) { if (mi === 0) mi = (half[0].indexOf("ربع") > -1 ? 15 : 30); what = what.slice(half[0].length).trim(); }
    if (h > 23 || mi > 59) return null;
    const amMark = (mark === "الصبح" || mark === "الفجر" || mark === "ص");
    const pmMark = (mark === "بالليل" || mark === "العشاء" || mark === "العشا" || mark === "م");
    if (amMark) { if (h === 12) h = 0; }
    else if (pmMark) { if (h === 12) h = 0; else if (h < 12) h += 12; }
    else if (mark) { if (h < 12) h += 12; }
    else if (h >= 1 && h <= 11) { h += 12; }
    const now = remParts(Date.now());
    let at = remCairoToUtc(now.y, now.mo, now.d, h, mi);
    if (tomorrow) at += 86400000;
    if (at <= Date.now() + 60000) at += 86400000;
    const atp = remParts(at);
    const dayPart = (atp.y !== now.y || atp.mo !== now.mo || atp.d !== now.d) ? "بكرة " : "";
    return { at, what, label: dayPart + "الساعة " + remClock(at) };
  }
  return null;
}

async function remCall(env, chatId, body) {
  const id = env.REMINDERS.idFromName("chat:" + String(chatId));
  const stub = env.REMINDERS.get(id);
  const r = await stub.fetch("https://reminder.internal/op", { method: "POST", body: JSON.stringify(body) });
  let j = null;
  try { j = await r.json(); } catch (e) { j = null; }
  return j || { ok: false, why: "bad" };
}

async function remHandle(env, chatId, raw) {
  const text = String(raw || "").trim();
  if (REM_LIST.test(text)) {
    const got = await remCall(env, chatId, { op: "list" });
    const list = (got && got.list) || [];
    if (!list.length) { await say(env, chatId, REM_NONE); return; }
    let out = "التذكيرات المتسجلة:";
    for (let i = 0; i < list.length; i++) out += "\n" + remArNum(i + 1) + ". " + list[i].label + ": " + list[i].what;
    out += "\nعايز تمسح واحد؟ اكتب: الغي التذكير " + remArNum(1) + ".";
    await say(env, chatId, out);
    return;
  }
  const can = REM_CANCEL.exec(text);
  if (can) {
    const n = Number(remLatin(can[3]));
    const got = await remCall(env, chatId, { op: "del", n });
    if (got && got.ok) await say(env, chatId, "مسحت التذكير.");
    else await say(env, chatId, "مفيش تذكير بالرقم ده.");
    return;
  }
  const p = remParse(text);
  if (!p) {
    const vague = /(بكرة|النهاردة)\s+(الصبح|بالليل|الفجر)/.test(text) || /(السبت|الاحد|الأحد|الاثنين|الثلاثاء|الاربعاء|الأربعاء|الخميس|الجمعة)/.test(text);
    if (vague) await say(env, chatId, "الساعة كام بالظبط؟ اكتب مثلا: فكرني بكرة الساعة ٩ الصبح أروح الشغل.");
    else await say(env, chatId, REM_BAD);
    return;
  }
  const got = await remCall(env, chatId, { op: "add", at: p.at, what: p.what, label: p.label, chat: String(chatId) });
  if (!got || !got.ok) {
    await say(env, chatId, (got && got.why === "many") ? REM_MANY : REM_SET_FAIL);
    return;
  }
  const tail = p.label.indexOf("بعد") === 0 ? "، يعني حوالي " + remClock(p.at) : "";
  await say(env, chatId, "تمام، هفكرك " + p.label + tail + " بتوقيت القاهرة.");
}

export class Reminders {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }

  async load() {
    let list = null;
    try { list = await this.state.storage.get("list"); } catch (e) { list = null; }
    return Array.isArray(list) ? list : [];
  }

  async reschedule(list) {
    const now = Date.now();
    let next = null;
    for (const r of list) {
      if (r.done) continue;
      if (r.at <= now) continue;
      if (next === null || r.at < next) next = r.at;
    }
    const cur = await this.state.storage.getAlarm();
    if (next === null) {
      if (cur) await this.state.storage.deleteAlarm();
      return;
    }
    if (cur === null || Math.abs(cur - next) > 1000) await this.state.storage.setAlarm(next);
  }

  async fetch(req) {
    let body = null;
    try { body = await req.json(); } catch (e) { body = null; }
    if (!body) return Response.json({ ok: false, why: "bad" });
    const op = String(body.op || "");
    let list = await this.load();
    if (op === "add") {
      if (list.filter((r) => !r.done).length >= REM_MAX) return Response.json({ ok: false, why: "many" });
      const at = Number(body.at || 0);
      if (!at || at <= Date.now()) return Response.json({ ok: false, why: "past" });
      const id = String(Date.now()) + "-" + String(Math.floor(Math.random() * 10000));
      list.push({ id, at, what: String(body.what || "").slice(0, 300), label: String(body.label || ""), chat: String(body.chat || ""), done: false });
      await this.state.storage.put("list", list);
      try { await this.reschedule(list); } catch (e) {
        await dashErr(this.env, new Error("reminder alarm failed: " + String(e)));
        return Response.json({ ok: false, why: "alarm" });
      }
      return Response.json({ ok: true, id, n: list.length });
    }
    if (op === "list") {
      return Response.json({ ok: true, list: list.filter((r) => !r.done).map((r) => ({ at: r.at, what: r.what, label: r.label })) });
    }
    if (op === "del") {
      const live = list.filter((r) => !r.done);
      const n = Number(body.n || 0);
      if (!n || n < 1 || n > live.length) return Response.json({ ok: false });
      const target = live[n - 1];
      list = list.filter((r) => r.id !== target.id);
      await this.state.storage.put("list", list);
      await this.reschedule(list);
      return Response.json({ ok: true });
    }
    return Response.json({ ok: false, why: "op" });
  }

  async alarm() {
    let list = await this.load();
    const now = Date.now();
    const due = list.filter((r) => !r.done && r.at <= now + 60000);
    if (!due.length) {
      await this.reschedule(list);
      return;
    }
    for (const r of due) { r.done = true; r.doneAt = now; }
    await this.state.storage.put("list", list);
    for (const r of due) {
      const text = (r.what ? ("تذكير: " + r.what + "\n") : "تذكير.\n") + "الوقت اللي طلبته: " + r.label;
      let sent = false;
      for (let k = 0; k < 2 && !sent; k++) {
        try {
          const res = await tg(this.env, "sendMessage", { chat_id: r.chat, text });
          sent = !!(res && res.ok);
        } catch (e) { sent = false; }
        if (!sent && k === 0) await new Promise((z) => setTimeout(z, 2000));
      }
      if (!sent) await dashErr(this.env, new Error("reminder send failed " + r.id));
    }
    const keep = list.filter((r) => !r.done || now - (r.doneAt || 0) < 86400000);
    await this.state.storage.put("list", keep.slice(-REM_MAX));
    await this.reschedule(keep);
  }
}

// ---- notes and a task list, kept in KV and scoped to the chat that wrote them.
const MEM_MAX = 50;
const MEM_NONE = "مفيش حاجة مسجلة دلوقتي.";
const MEM_FULL = "المساحة امتلت. امسح حاجة قديمة الأول.";
const NOTE_ADD = /^(?:احفظ ملاحظة|احفظ ملاحظه|اكتب ملاحظة|اكتب ملاحظه|ملاحظة|ملاحظه)\s*[:：]?\s*([\s\S]+)$/;
const NOTE_LIST = /^(?:ملاحظاتي|ملاحظاتى|الملاحظات)\s*[.؟!]*$/;
const NOTE_DEL = /^(?:امسح|شيل|الغي|ألغي)\s+(?:ملاحظة|ملاحظه)\s+([0-9٠-٩]+)$/;
const TASK_ADD = /^(?:ضيف مهمة|ضيف مهمه|اضف مهمة|أضف مهمة|سجل مهمة|سجل مهمه|اكتب مهمة|اكتب مهمه|مهمة جديدة|مهمه جديده)\s*[:：]?\s*([\s\S]+)$/;
const TASK_LIST = /^(?:مهامي|مهامى|المهام|قائمة المهام)\s*[.؟!]*$/;
const TASK_DONE = /^(?:خلصت|أنجزت|انجزت)\s+(?:مهمة|مهمه)\s+([0-9٠-٩]+)$/;

async function memGet(env, kind, chatId) {
  let list = null;
  try { list = await env.STATE.get(kind + ":" + String(chatId), "json"); } catch (e) { list = null; }
  return Array.isArray(list) ? list : [];
}

async function memPut(env, kind, chatId, list) {
  await env.STATE.put(kind + ":" + String(chatId), JSON.stringify(list.slice(-MEM_MAX)));
}

async function memHandle(env, chatId, raw) {
  const text = String(raw || "").trim();
  let m = NOTE_ADD.exec(text);
  if (m) {
    const body = String(m[1] || "").trim();
    if (!body) { await say(env, chatId, "اكتب الملاحظة بعد كلمة ملاحظة."); return; }
    const list = await memGet(env, "notes", chatId);
    if (list.length >= MEM_MAX) { await say(env, chatId, MEM_FULL); return; }
    list.push({ t: body.slice(0, 500), at: Date.now() });
    await memPut(env, "notes", chatId, list);
    await say(env, chatId, "حفظت الملاحظة. عندك " + remArNum(list.length) + " ملاحظة.");
    return;
  }
  if (NOTE_LIST.test(text)) {
    const list = await memGet(env, "notes", chatId);
    if (!list.length) { await say(env, chatId, MEM_NONE); return; }
    let out = "ملاحظاتك:";
    for (let i = 0; i < list.length; i++) out += "\n" + remArNum(i + 1) + ". " + list[i].t;
    out += "\nعايز تمسح واحدة؟ اكتب: امسح ملاحظة " + remArNum(1) + ".";
    await say(env, chatId, out);
    return;
  }
  m = NOTE_DEL.exec(text);
  if (m) {
    const n = Number(remLatin(m[1]));
    const list = await memGet(env, "notes", chatId);
    if (!n || n < 1 || n > list.length) { await say(env, chatId, "مفيش ملاحظة بالرقم ده."); return; }
    list.splice(n - 1, 1);
    await memPut(env, "notes", chatId, list);
    await say(env, chatId, "مسحت الملاحظة.");
    return;
  }
  m = TASK_ADD.exec(text);
  if (m) {
    const body = String(m[1] || "").trim();
    if (!body) { await say(env, chatId, "اكتب المهمة بعد كلمة مهمة."); return; }
    const list = await memGet(env, "tasks", chatId);
    if (list.filter((x) => !x.done).length >= MEM_MAX) { await say(env, chatId, MEM_FULL); return; }
    list.push({ t: body.slice(0, 500), at: Date.now(), done: false });
    await memPut(env, "tasks", chatId, list);
    const open = list.filter((x) => !x.done).length;
    await say(env, chatId, "ضفت المهمة. عندك " + remArNum(open) + " مهمة مفتوحة.");
    return;
  }
  if (TASK_LIST.test(text)) {
    const list = await memGet(env, "tasks", chatId);
    const open = list.filter((x) => !x.done);
    if (!open.length) { await say(env, chatId, "مفيش مهام مفتوحة دلوقتي."); return; }
    let out = "مهامك المفتوحة:";
    for (let i = 0; i < open.length; i++) out += "\n" + remArNum(i + 1) + ". " + open[i].t;
    out += "\nخلصت واحدة؟ اكتب: خلصت مهمة " + remArNum(1) + ".";
    await say(env, chatId, out);
    return;
  }
  m = TASK_DONE.exec(text);
  if (m) {
    const n = Number(remLatin(m[1]));
    const list = await memGet(env, "tasks", chatId);
    const open = list.filter((x) => !x.done);
    if (!n || n < 1 || n > open.length) { await say(env, chatId, "مفيش مهمة بالرقم ده."); return; }
    const target = open[n - 1];
    for (const x of list) if (x.at === target.at && x.t === target.t) x.done = true;
    await memPut(env, "tasks", chatId, list);
    const left = list.filter((x) => !x.done).length;
    await say(env, chatId, left ? ("تمام، فضل عندك " + remArNum(left) + " مهمة.") : "تمام، مفيش مهام فاضلة.");
    return;
  }
  await say(env, chatId, "مقدرتش أفهم الطلب.");
}
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === DASH_PATH || url.pathname.indexOf(DASH_PATH + "/") === 0) return dashFetch(request, env, url);
    if (request.method !== "POST") return new Response("stems front desk ok", { status: 200 });
    if (url.pathname === "/apk") {
      if (request.method !== "POST") return new Response("no", { status: 405 });
      const tok = String(request.headers.get("x-build-token") || "");
      let rec = null;
      if (tok) { try { rec = await env.STATE.get("u:" + tok, "json"); } catch (e) {} }
      if (!rec || !rec.chat) return new Response("no", { status: 403 });
      const ct = String(request.headers.get("content-type") || "").toLowerCase();
      if (ct.indexOf("application/json") >= 0) {
        let reason = "";
        try {
          const j = await request.json();
          reason = String((j && j.reason) || "").replace(/\s+/g, " ").trim().slice(0, 1600);
        } catch (e) {}
        const attempt = Number(rec.attempt || 1);
        if (rec.plan && rec.code && attempt < 3) {
          let fixed = null;
          try { fixed = await appCode(env, rec.slug, rec.plan, rec.code, reason); } catch (e) { safeLog("app fix failed", String(e)); }
          if (fixed && fixed.length) {
            let wrote = 0;
            for (const f of fixed) {
              let done = false;
              try { done = await appsPut(env, "bot/" + rec.slug, f.path, f.content, "fix: " + reason.slice(0, 60)); } catch (e) { safeLog("app fix put failed", f.path, String(e)); }
              if (done) wrote++;
            }
            if (wrote) {
              try { await env.STATE.put("u:" + tok, JSON.stringify({ chat: rec.chat, slug: rec.slug, name: rec.name, plan: rec.plan, code: fixed, attempt: attempt + 1 }), { expirationTtl: 7200 }); } catch (e) {}
              const again = await appsDispatch(env, "bot/" + rec.slug, { slug: rec.slug, token: tok, hook: WORKER_ORIGIN });
              if (again) {
                await say(env, rec.chat, "البناء طلع فيه خطأ، صلحته وبعيد البناء تاني. هستناك.");
                return new Response("ok", { status: 200 });
              }
            }
          }
        }
        try { await env.STATE.delete("u:" + tok); } catch (e) {}
        await say(env, rec.chat, APP_UP_FAIL + (await appFailLine(env, reason)));
        return new Response("ok", { status: 200 });
      }
      try { await env.STATE.delete("u:" + tok); } catch (e) {}
      let buf = null;
      try { buf = await request.arrayBuffer(); } catch (e) {}
      if (!buf || !buf.byteLength) {
        await say(env, rec.chat, APP_UP_FAIL + "الملف وصل فاضي.");
        return new Response("ok", { status: 200 });
      }
      const fd = new FormData();
      fd.append("chat_id", String(rec.chat));
      fd.append("document", new Blob([buf], { type: "application/vnd.android.package-archive" }), (rec.slug || "app") + ".apk");
      const res = await tgCore(env, "sendDocument", fd);
      if (!res.ok) {
        safeLog("apk send failed", res.status, res.desc);
        await say(env, rec.chat, "التطبيق اتبنى بس تيليجرام رفض الملف. جرب تاني.");
        return new Response("ok", { status: 200 });
      }
      await say(env, rec.chat, "التطبيق جاهز. الملف اللي فوق ده التطبيق اللي طلبته، نزله وثبته على الموبايل.");
      return new Response("ok", { status: 200 });
    }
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

    try { return await onUpdate(env, ctx, update); } catch (e) { try { await dashErr(env, e); } catch (e2) {} throw e; }
  },
};
