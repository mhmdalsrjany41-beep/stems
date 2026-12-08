#!/usr/bin/env python3
"""One message, handed over by the Cloudflare Worker.

The Worker is the bot's Telegram webhook. It holds no Telegram credential: it
only starts this workflow and passes the message along. Every reply - /start,
/help, the "not audio" answer, the ack, and the two stems - is sent from here,
where the bot token already lives in the repo secrets.
"""

import os
import pathlib
import sys
import time

import bot

START_TEXT = (
    "أهلاً 👋\n"
    "أنا بفصل صوت المغني عن الموسيقى.\n\n"
    "ابعتلي ملف الأغنية (MP3 أو M4A) وأنا أبعتلك ملفين: الصوت لوحده، والموسيقى لوحدها.\n\n"
    "الحكاية بتاخد حوالي ١٢ دقيقة لأغنية ٤ دقايق.\n"
    "تلجرام بيقبل ملفات لحد ٢٠ ميجا، فلو الملف WAV كبير حوّله MP3 الأول.\n\n"
    "اكتب /help لو عايز التفاصيل."
)

HELP_TEXT = (
    "إزاي تستعملني:\n"
    "١. ابعت الأغنية كملف صوت: MP3 أو M4A. الحد الأقصى ٢٠ ميجا، لأن تلجرام مش بيسمحلي أسحب أكبر من كده.\n"
    "٢. أول ما توصل، برد عليك إنها وصلت.\n"
    "٣. أفصل الصوت عن الموسيقى وأبعتلك ملفين: الصوت لوحده، والموسيقى لوحدها.\n"
    "٤. الوقت: حوالي ١٢ دقيقة لأغنية ٤ دقايق بالجودة العالية. لو عايز أسرع، اكتب كلمة سريع مع الملف، بس الجودة أقل.\n\n"
    "مش لازم تسيب التطبيق مفتوح، الملفات هتوصلك عادي."
)


def build_update():
    chat_id = os.environ.get("JOB_CHAT_ID", "").strip()
    if not chat_id:
        return None
    file_id = os.environ.get("JOB_FILE_ID", "").strip()
    link = os.environ.get("JOB_LINK", "").strip()
    message = {
        "chat": {"id": int(chat_id)},
        "text": os.environ.get("JOB_TEXT", ""),
    }
    if link:
        message["link"] = link
    if file_id:
        message["audio"] = {
            "file_id": file_id,
            "file_size": int(os.environ.get("JOB_FILE_SIZE") or 0),
            "mime_type": os.environ.get("JOB_MIME", "audio/mpeg"),
        }
    return {
        "update_id": int(os.environ.get("JOB_UPDATE_ID") or 0),
        "message": message,
    }


def main():
    if not bot.BOT_TOKEN:
        print("TELEGRAM_BOT_TOKEN is not set")
        return 1
    if os.environ.get("JOB_CHAT_ID", "").strip() == "0":
        print("webhook-only run, nothing to answer")
        return 0
    update = build_update()
    if update is None:
        print("no job in the environment (JOB_CHAT_ID missing)")
        return 0

    chat_id = str(update["message"]["chat"]["id"])
    text = (update["message"].get("text") or "").strip().lower()

    # test runs: a song fetched from a URL, so a dry run needs no Telegram file
    if os.environ.get("JOB_SAMPLE", "").strip():
        src = pathlib.Path("/tmp/stems/test.wav")
        if not src.exists():
            print("test song missing:", src)
            return 1
        model = bot.pick_model(text)
        started = time.time()
        print("test run: %s with %s" % (src, model), flush=True)
        bot.separate_and_send(chat_id, src, model, started)
        print("test run finished in %.0f s" % (time.time() - started), flush=True)
        return 0

    # commands are answered here, before any audio logic
    if "audio" not in update["message"] and not update["message"].get("link"):
        if text.startswith("/start"):
            bot.say(chat_id, START_TEXT)
            print("answered /start", flush=True)
        elif text.startswith("/help"):
            bot.say(chat_id, HELP_TEXT)
            print("answered /help", flush=True)
        else:
            bot.say(chat_id, bot.NOT_AUDIO)
            print("answered not-audio", flush=True)
        return 0

    state = bot.load_state()
    try:
        bot.handle(update, state)
    except Exception as exc:                    # noqa: BLE001 - never wedge on one song
        print("separation failed:", repr(exc))
        try:
            bot.say(chat_id, bot.FAILED)
        except Exception as inner:              # noqa: BLE001
            print("failure notice failed:", inner)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
