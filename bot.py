#!/usr/bin/env python3
"""Stem separator bot - one pass per run.

Takes at most one queued Telegram message, separates it, sends back two files,
exits. State lives in state.json and is committed back to the repo, so the next
run resumes where this one stopped.

Crash safety
------------
* The message is claimed and the claim is pushed BEFORE any work, so a second
  run can never pick up the same message and reply twice.
* A claim still open after ORPHAN_MINUTES is reported to the owner once and then
  closed, so a killed job can never leave a message stuck silently.
"""

import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import time
import uuid
import urllib.error
import urllib.request

BOT_TOKEN = os.environ.get("TELEGRAM_BOT_TOKEN", "").strip()
OWNER_CHAT_ID = os.environ.get("OWNER_CHAT_ID", "").strip()
API = "https://api.telegram.org/bot" + BOT_TOKEN

STATE_PATH = pathlib.Path(os.environ.get("STATE_PATH", "state.json"))
WORK = pathlib.Path("/tmp/stems")
MODEL_CACHE = pathlib.Path.home() / ".cache" / "asmodels"   # audio-separator checkpoints, cached between runs
MAX_DOWNLOAD = 20 * 1024 * 1024      # Bot API getFile cap
MAX_UPLOAD = 50 * 1024 * 1024        # Bot API send cap
ORPHAN_MINUTES = 45
RUN_ID = uuid.uuid4().hex[:8]
DRY = os.environ.get("JOB_DRY", "").strip() == "1"   # test runs: print instead of messaging him

ACK = "الأغنية وصلت للسيرفر وبفصلها دلوقتي."
TOO_BIG = "الملف أكبر من ٢٠ ميجا، وتليجرام مش بيسمحلي أسحبه. ابعته MP3 أو M4A."
NOT_AUDIO = "ابعتلي الأغنية كملف صوت (MP3 أو M4A)، أو لينك يوتيوب، وأنا أفصلك الصوت عن الموسيقى."
LINK_FETCHING = "بجيب اللينك دلوقتي، استنى شوية."
LINK_BAD = "اللينك ده مش راضي يفتح عندي. اتأكد منه، أو ابعت الملف نفسه."
LINK_DOWNLOAD_FAILED = ("التحميل فشل. المشكلة في اللينك مش في الأغنية: يوتيوب بيرفض سيرفرات زي اللي شغال "
                        "عليها البوت. ابعت الملف نفسه بدل اللينك وأنا هفصله عادي.")
LINK_TOO_LONG = "الأغنية أطول من ١٥ دقيقة، وده هياخد وقت طويل أوي. جرب حاجة أقصر أو ابعت الملف."
LINK_CHOOSE = "لقيت: %s. المدة: %s.\nاختار واحد من التلاتة:"
LINK_NO_MENU = "اللينك ده مافيهوش حاجة أقدر أنزّلها. جرب لينك تاني أو ابعت الملف."
LINK_CHOICE_BIG = ("الاختيار ده أكبر من ٥٠ ميجا، وتلجرام مش هيقبله. جرب اختيار أصغر، "
                   "أو ابعت لينك أغنية أقصر.")
LINK_CHOICE_FAILED = ("التحميل فشل. المشكلة في اللينك مش في الأغنية. "
                      "ابعت الملف نفسه بدل اللينك وأنا هفصله عادي.")
LINK_MENU_TTL = 3600
MAX_LINK_SECONDS = 15 * 60
URL_RE = re.compile(r"https?://\S+")
YDL_CLIENTS = ("tv,web_safari", "default")   # datacenter-friendly first, plain default second
ORPHAN_MSG = ("حاولت أفصل اللي بعتّه قبل كده ومكمّلتش. لو الملفين وصلوك، تجاهل الرسالة دي. "
              "لو مجوش، ابعتهالي تاني.")
FAILED = "حصلت مشكلة وأنا بفصل الأغنية. ابعتهالي تاني."
CAPTION_VOCALS = "🎤 الصوت لوحده"
CAPTION_MUSIC = "🎵 الموسيقى لوحدها"
CAPTION_VIDEO = "🎬 الملف زي ما طلبته"
STEM_ORDER = (("vocals", "🎤 الصوت"), ("drums", "🥁 الدرامز"), ("bass", "🎸 الباص"),
              ("guitar", "🎸 الجيتار"), ("piano", "🎹 البيانو"), ("other", "🎼 الباقي"))

# the three tiers the Worker's picker offers
MODEL_ROFORMER = "roformer"      # BS-Roformer resurrection - best quality
MODEL_FT = "htdemucs_ft"         # demucs fine-tuned - middle
MODEL_FAST = "htdemucs"          # demucs - fastest
MODEL_SIX = "htdemucs_6s"        # demucs six stems - vocals plus each instrument
MODEL_KIM = "kim"                # Kim Vocal 2 - MDX-Net, clean vocal, quick
MODEL_MDX = "mdx23c"             # MDX23C-8KFFT-InstVoc_HQ
MODEL_MEL = "melband"            # Mel-Band Roformer kim_ft_unwa
MODEL_SW = "roformer6"           # BS-Roformer SW - six stems in one pass, newer and better than htdemucs_6s
MODEL_FOUR_FAST = "fourfast"     # htdemucs without --two-stems: vocals, drums, bass, other
MODEL_FOUR_FT = "fourft"         # htdemucs_ft the same way: the same four, cleaner
MODEL_LABELS = {
    MODEL_FAST: "الأسرع",
    MODEL_FT: "المتوازن",
    MODEL_ROFORMER: "الأقوى",
    MODEL_SIX: "ستة مسارات",
    MODEL_KIM: "كيم",
    MODEL_MDX: "MDX23C",
    MODEL_MEL: "ميل باند",
    MODEL_SW: "ستة مسارات أعلى جودة",
    MODEL_FOUR_FAST: "أربع مسارات سريع",
    MODEL_FOUR_FT: "أربع مسارات أنضف",
}
# the three that run through audio-separator instead of demucs or turbo-roformer
MODEL_AS_FILES = {
    MODEL_KIM: "Kim_Vocal_2.onnx",
    MODEL_MDX: "MDX23C-8KFFT-InstVoc_HQ.ckpt",
    MODEL_MEL: "mel_band_roformer_kim_ft_unwa.ckpt",
}
# BS-Roformer SW writes six instruments in one pass. audio-separator downloads the
# checkpoint and its config together; both are in its own model list.
MODEL_SW_FILE = "BS-Roformer-SW.ckpt"


# ---------------------------------------------------------------- telegram io

def api(method, params=None, files=None, timeout=180, retries=3):
    """Call the Bot API. File sends are not retried, to avoid double delivery."""
    if files:
        retries = 1
    last = None
    for attempt in range(retries):
        try:
            if files:
                body, ctype = _multipart(params or {}, files)
                req = urllib.request.Request(API + "/" + method, data=body,
                                             headers={"Content-Type": ctype})
            else:
                req = urllib.request.Request(
                    API + "/" + method,
                    data=json.dumps(params or {}).encode(),
                    headers={"Content-Type": "application/json"})
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                payload = json.loads(resp.read().decode())
            if not payload.get("ok"):
                raise RuntimeError(payload.get("description", "telegram error"))
            return payload.get("result")
        except Exception as exc:            # noqa: BLE001 - retry any transport error
            last = _sanitize(method, exc)
            if attempt + 1 < retries:
                time.sleep(3 * (attempt + 1))
    raise last


def _sanitize(method, exc):
    """Keep the bot token out of the logs - Telegram puts it in the request URL."""
    if isinstance(exc, urllib.error.HTTPError):
        try:
            detail = json.loads(exc.read().decode()).get("description", "")
        except Exception:                   # noqa: BLE001
            detail = "HTTP %s" % exc.code
    else:
        detail = exc.__class__.__name__
    return RuntimeError("%s failed: %s" % (method, detail))


def _multipart(fields, files):
    boundary = "----stems" + uuid.uuid4().hex
    body = bytearray()
    for key, value in fields.items():
        body += ("--%s\r\nContent-Disposition: form-data; name=\"%s\"\r\n\r\n%s\r\n"
                 % (boundary, key, value)).encode()
    for key, path in files.items():
        body += ("--%s\r\nContent-Disposition: form-data; name=\"%s\"; filename=\"%s\"\r\n"
                 "Content-Type: application/octet-stream\r\n\r\n"
                 % (boundary, key, pathlib.Path(path).name)).encode()
        body += pathlib.Path(path).read_bytes() + b"\r\n"
    body += ("--%s--\r\n" % boundary).encode()
    return bytes(body), "multipart/form-data; boundary=" + boundary


def say(chat_id, text):
    if DRY:
        print("DRY say: " + text, flush=True)
        return
    api("sendMessage", {"chat_id": chat_id, "text": text})


def send_file(chat_id, path, caption):
    if DRY:
        print("DRY send_file: %s (%d bytes) %s" % (path, os.path.getsize(path), caption), flush=True)
        return
    api("sendDocument", {"chat_id": chat_id, "caption": caption},
        files={"document": str(path)})


# --------------------------------------------------------------------- state

def load_state():
    if STATE_PATH.exists():
        try:
            state = json.loads(STATE_PATH.read_text())
        except Exception:                   # noqa: BLE001 - corrupt state must not wedge the bot
            state = {}
    else:
        state = {}
    state.setdefault("offset", 0)
    state.setdefault("pending", {})
    state.setdefault("done", {})
    return state


def push_state(state, message):
    """Commit and push state.json. Returns True when it landed."""
    state["done"] = dict(list(state["done"].items())[-50:])
    STATE_PATH.write_text(json.dumps(state, indent=2, sort_keys=True) + "\n")
    branch = os.environ.get("GITHUB_REF_NAME", "main")
    subprocess.run(["git", "config", "user.name", "stems-bot"], check=False)
    subprocess.run(["git", "config", "user.email", "stems-bot@users.noreply.github.com"], check=False)
    subprocess.run(["git", "add", str(STATE_PATH)], check=False)
    commit = subprocess.run(["git", "commit", "-m", message], capture_output=True, text=True)
    if commit.returncode != 0 and "nothing to commit" not in (commit.stdout + commit.stderr):
        print("commit failed:", commit.stdout, commit.stderr)
        return False
    for attempt in range(2):
        push = subprocess.run(["git", "push", "origin", "HEAD:" + branch],
                              capture_output=True, text=True)
        if push.returncode == 0:
            return True
        print("push failed:", push.stdout, push.stderr)
        subprocess.run(["git", "pull", "--rebase", "origin", branch], check=False)
        time.sleep(2 + attempt * 3)
    return False


# ------------------------------------------------------------------ separate

def ffmpeg_to(src, dst, codec_args):
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-i", str(src)] + codec_args + [str(dst)],
                   check=True)


def separate_quality(src, out_dir):
    """BS-RoFormer via turbo-roformer. Returns (vocals_path, instrumental_path)."""
    from turbo_roformer import Separator

    threads = max(1, (os.cpu_count() or 4))
    sep = Separator(model="resurrection", precision="bf16", threads=threads)
    res = sep.separate_file(str(src), str(out_dir), formats=("flac",))
    print("turbo-roformer rtf:", res.get("rtf"), "threads:", threads, flush=True)
    vocals = res.get("vocals") or res.get("vocal")
    if not vocals or not res.get("instrumental"):
        raise RuntimeError("unexpected turbo-roformer result keys: %s" % sorted(res))
    return pathlib.Path(vocals), pathlib.Path(res["instrumental"])


def separate_demucs(src, out_dir, model):
    """htdemucs or htdemucs_ft, two stems. Returns (vocals_path, instrumental_path)."""
    subprocess.run([sys.executable, "-m", "demucs", "--two-stems=vocals",
                    "-n", model, "--shifts", "0",
                    "-o", str(out_dir), str(src)], check=True)
    vocals = next(out_dir.rglob("vocals.wav"), None)
    music = next(out_dir.rglob("no_vocals.wav"), None)
    if not vocals or not music:
        raise RuntimeError("demucs wrote no stems under %s" % out_dir)
    return vocals, music


def separate_audio_separator(src, out_dir, model):
    """Kim Vocal 2, MDX23C or Mel-Band Roformer, through audio-separator.

    The stem names differ per model - some write (Vocals)/(Instrumental), others
    write (vocals)/(other) - so the files are matched by their stem marker and
    never by "contains vocal", because the model name itself can contain it.
    """
    out_dir.mkdir(parents=True, exist_ok=True)
    cmd = ["audio-separator", str(src), "--model_filename", MODEL_AS_FILES[model],
           "--output_dir", str(out_dir), "--model_file_dir", str(MODEL_CACHE)]
    print("audio-separator:", " ".join(cmd), flush=True)
    done = subprocess.run(cmd, capture_output=True, text=True)
    print(done.stdout[-3000:], flush=True)
    if done.returncode != 0:
        print(done.stderr[-2000:], flush=True)
        raise RuntimeError("audio-separator failed rc=%s" % done.returncode)

    found = [p for p in out_dir.rglob("*") if p.suffix.lower() in (".flac", ".wav", ".mp3")]
    vocals = next((p for p in found if re.search(r"\((vocals|vocal)\)|_(vocals|vocal)\b", p.name, re.I)), None)
    music = next((p for p in found if re.search(r"\((instrumental|other)\)|_(instrumental|other)\b", p.name, re.I)), None)
    if music is None:
        music = next((p for p in found if p is not vocals), None)
    if not vocals or not music:
        raise RuntimeError("audio-separator wrote no stems under %s: %s" % (out_dir, [p.name for p in found]))
    return vocals, music


def pick_model(text):
    """The Worker sends "model:f", "model:m" or "model:q". The old "سريع" hint still works."""
    for code, name in (("model:f", MODEL_FAST), ("model:m", MODEL_FT),
                       ("model:q", MODEL_ROFORMER), ("model:s", MODEL_SIX),
                       ("model:k", MODEL_KIM), ("model:x", MODEL_MDX),
                       ("model:b", MODEL_MEL), ("model:w", MODEL_SW),
                       ("model:d", MODEL_FOUR_FAST), ("model:e", MODEL_FOUR_FT)):
        if code in text:
            return name
    if "fast" in text or "سريع" in text:
        return MODEL_FT
    return MODEL_FT


def arabic_span(seconds):
    """Minutes and seconds in words that read right by ear: 3-10 take the plural."""
    seconds = max(0, int(round(seconds)))
    minutes, secs = divmod(seconds, 60)

    def unit(n, one, two, few, many):
        if n == 1:
            return one
        if n == 2:
            return two
        if 3 <= n <= 10:
            return "%d %s" % (n, few)
        return "%d %s" % (n, many)

    parts = []
    if minutes:
        parts.append(unit(minutes, "دقيقة", "دقيقتين", "دقايق", "دقيقة"))
    if secs or not minutes:
        parts.append(unit(secs, "ثانية", "ثانيتين", "ثواني", "ثانية"))
    return " و".join(parts)


def tap_start(update_id):
    """The Worker stamps update_id with the moment the song was sent, in ms."""
    try:
        value = int(update_id)
    except (TypeError, ValueError):
        return None
    now = time.time()
    if 1_600_000_000_000 <= value <= 2_000_000_000_000:
        when = value / 1000.0
        if now - 4 * 3600 <= when <= now + 60:
            return when
    return None


def package(path, out_path):
    """Lossless FLAC, downgraded to 320k MP3 only if Telegram would refuse it."""
    path = pathlib.Path(path)
    if path.suffix.lower() == ".flac" and path.stat().st_size <= MAX_UPLOAD - 2 * 1024 * 1024:
        return path
    ffmpeg_to(path, out_path, ["-c:a", "flac", "-sample_fmt", "s16"])
    if out_path.stat().st_size <= MAX_UPLOAD - 2 * 1024 * 1024:
        return out_path
    mp3 = out_path.with_suffix(".mp3")
    ffmpeg_to(path, mp3, ["-c:a", "libmp3lame", "-b:a", "320k"])
    return mp3


# ---------------------------------------------------------------------- main

def find_link(text):
    match = URL_RE.search(text or "")
    return match.group(0) if match else None


def clock(seconds):
    minutes, secs = divmod(max(0, int(seconds or 0)), 60)
    return "%d:%02d" % (minutes, secs)


def yt_probe(link):
    """Title and duration, without downloading. One client, then a plain retry."""
    cmd = [sys.executable, "-m", "yt_dlp", "--no-warnings", "--no-playlist",
           "--skip-download", "--print", "%(title)s\t%(duration)s"]
    for client in YDL_CLIENTS:
        try:
            run = subprocess.run(cmd + ["--extractor-args", "youtube:player_client=" + client, link],
                                 capture_output=True, text=True, timeout=180)
        except subprocess.TimeoutExpired:
            continue
        if run.returncode == 0 and (run.stdout or "").strip():
            line = (run.stdout or "").strip().splitlines()[-1]
            parts = line.split("\t")
            title = parts[0].strip()
            try:
                seconds = float(parts[1]) if len(parts) > 1 and parts[1] not in ("NA", "None", "") else 0
            except ValueError:
                seconds = 0
            return title, seconds
        print("yt-dlp probe failed:", (run.stderr or "")[-300:], flush=True)
    return None


def mb(size):
    return int(round((size or 0) / (1024.0 * 1024.0)))


def yt_formats(link):
    """Title, duration and the three choices that link actually offers."""
    cmd = [sys.executable, "-m", "yt_dlp", "--no-warnings", "--no-playlist", "--dump-single-json"]
    for client in YDL_CLIENTS:
        try:
            run = subprocess.run(cmd + ["--extractor-args", "youtube:player_client=" + client, link],
                                 capture_output=True, text=True, timeout=240)
        except subprocess.TimeoutExpired:
            continue
        if run.returncode == 0 and (run.stdout or "").strip():
            try:
                import json as _json
                info = _json.loads(run.stdout)
            except ValueError:
                continue
            return info
        print("yt-dlp formats failed:", (run.stderr or "")[-300:], flush=True)
    return None


def pick_choices(info):
    """At most three spoken choices, each with the size in the same breath."""
    formats = info.get("formats") or []
    duration = float(info.get("duration") or 0)
    limit = MAX_UPLOAD - 2 * 1024 * 1024

    def size_of(fmt):
        size = fmt.get("filesize") or fmt.get("filesize_approx")
        if not size and duration and fmt.get("abr"):
            size = float(fmt["abr"]) * 1000.0 / 8.0 * duration
        if not size and duration and fmt.get("tbr"):
            size = float(fmt["tbr"]) * 1000.0 / 8.0 * duration
        return int(size or 0)

    def best(cands, prefer_mp4=False):
        cands = [f for f in cands if size_of(f) and size_of(f) <= limit]
        if not cands:
            return None
        if prefer_mp4:
            mp4 = [f for f in cands if str(f.get("ext")) == "mp4"]
            if mp4:
                cands = mp4
        return max(cands, key=lambda f: (f.get("height") or 0, f.get("abr") or 0, size_of(f)))

    audio = best([f for f in formats if f.get("vcodec") == "none" and f.get("acodec") not in (None, "none")])
    with_video = best([f for f in formats if f.get("vcodec") not in (None, "none") and f.get("acodec") not in (None, "none")], prefer_mp4=True)
    video_only = best([f for f in formats if f.get("vcodec") not in (None, "none") and f.get("acodec") in (None, "none")], prefer_mp4=True)

    choices = []
    if audio:
        choices.append(("١ صوت فقط", audio, "%s، حوالي %d ميجا" % (str(audio.get("ext") or "").upper(), mb(size_of(audio)))))
    if with_video:
        label = "%s" % (("%sp" % with_video["height"]) if with_video.get("height") else str(with_video.get("ext") or "").upper())
        choices.append(("٢ فيديو مع الصوت", with_video, "%s، حوالي %d ميجا" % (label, mb(size_of(with_video)))))
    if video_only:
        label = "%s" % (("%sp" % video_only["height"]) if video_only.get("height") else str(video_only.get("ext") or "").upper())
        choices.append(("٣ فيديو بس", video_only, "%s، حوالي %d ميجا" % (label, mb(size_of(video_only)))))
    return choices


def yt_pick(link, work, format_id):
    """Download exactly the chosen format."""
    cmd = [sys.executable, "-m", "yt_dlp", "--no-warnings", "--no-progress", "--no-playlist",
           "--retries", "3", "--fragment-retries", "3", "--socket-timeout", "30",
           "-f", format_id, "-o", str(work / "pick.%(ext)s")]
    for client in YDL_CLIENTS:
        try:
            run = subprocess.run(cmd + ["--extractor-args", "youtube:player_client=" + client, link],
                                 capture_output=True, text=True, timeout=1800)
        except subprocess.TimeoutExpired:
            continue
        if run.returncode == 0:
            found = sorted(work.glob("pick.*"))
            if found:
                return found[0]
        print("yt-dlp pick failed:", (run.stderr or "")[-400:], flush=True)
    return None


def yt_download(link, work):
    """Best audio the link offers, into work/in.<ext>. Returns the path or None."""
    cmd = [sys.executable, "-m", "yt_dlp", "--no-warnings", "--no-progress", "--no-playlist",
           "--retries", "3", "--fragment-retries", "3", "--socket-timeout", "30",
           "-f", "bestaudio/best", "-o", str(work / "in.%(ext)s")]
    for client in YDL_CLIENTS:
        try:
            run = subprocess.run(cmd + ["--extractor-args", "youtube:player_client=" + client, link],
                                 capture_output=True, text=True, timeout=1500)
        except subprocess.TimeoutExpired:
            continue
        if run.returncode == 0:
            found = sorted(work.glob("in.*"))
            if found:
                return found[0]
        print("yt-dlp download failed:", (run.stderr or "")[-400:], flush=True)
    return None


def separate_six(chat_id, src, started):
    """htdemucs_6s: every instrument on its own file, then the finished line."""
    out_dir = WORK / "out"
    out_dir.mkdir(parents=True, exist_ok=True)
    subprocess.run([sys.executable, "-m", "demucs", "-n", MODEL_SIX, "--shifts", "0",
                    "-o", str(out_dir), str(src)], check=True)
    print("six stems in %.0f s" % (time.time() - started), flush=True)
    sent = 0
    for stem, caption in STEM_ORDER:
        found = next(out_dir.rglob(stem + ".wav"), None)
        if not found:
            continue
        send_file(chat_id, package(found, WORK / (stem + ".flac")), caption)
        sent += 1
    print("six stems sent: %d" % sent, flush=True)
    say(chat_id, "خلصت. الموديل: %s. المدة الفعلية: %s." % (MODEL_LABELS[MODEL_SIX], arabic_span(time.time() - started)))


def probe(path):
    """Log duration and mean volume of a stem, so a silent or broken stem shows in the log."""
    run = subprocess.run(["ffmpeg", "-hide_banner", "-i", str(path), "-af", "volumedetect",
                          "-f", "null", "-"], capture_output=True, text=True)
    keep = [line.strip() for line in (run.stderr or "").splitlines()
            if "Duration" in line or "mean_volume" in line]
    print("probe %s: %s" % (pathlib.Path(path).name, " | ".join(keep)), flush=True)


def separate_sw_six(chat_id, src, started):
    """BS-Roformer SW: six instruments in one pass, then one file per instrument.

    The same six stems htdemucs_6s writes, from a newer and much heavier model: every
    stem scores higher (bass 14.6 against 10.0, drums 14.1 against 8.5, vocals 11.3
    against 9.7 on the published SDR numbers), and guitar and piano are the reason to
    reach for it. Overlap is pinned to 2 because every extra window is another full
    forward pass, and this runs on a CPU runner.
    """
    out_dir = WORK / "out"
    out_dir.mkdir(parents=True, exist_ok=True)
    cmd = ["audio-separator", str(src), "--model_filename", MODEL_SW_FILE,
           "--output_dir", str(out_dir), "--model_file_dir", str(MODEL_CACHE),
           "--mdxc_overlap", "2"]
    print("audio-separator:", " ".join(cmd), flush=True)
    done = subprocess.run(cmd, capture_output=True, text=True)
    print(done.stdout[-3000:], flush=True)
    if done.returncode != 0:
        print(done.stderr[-2000:], flush=True)
        raise RuntimeError("audio-separator failed rc=%s" % done.returncode)

    found = [p for p in out_dir.rglob("*") if p.suffix.lower() in (".flac", ".wav", ".mp3")]
    print("sw stems on disk: %s" % [p.name for p in found], flush=True)
    print("sw separated in %.0f s" % (time.time() - started), flush=True)
    sent = 0
    for stem, caption in STEM_ORDER:
        hit = next((p for p in found if re.search(r"\(%s\)" % stem, p.name, re.I)), None)
        if not hit:
            continue
        probe(hit)
        send_file(chat_id, package(hit, WORK / (stem + ".flac")), caption)
        sent += 1
    print("sw stems sent: %d" % sent, flush=True)
    if sent < 2:
        raise RuntimeError("BS-Roformer SW wrote no usable stems under %s" % out_dir)
    say(chat_id, "خلصت. الموديل: %s. المدة الفعلية: %s."
        % (MODEL_LABELS[MODEL_SW], arabic_span(time.time() - started)))


def separate_four(chat_id, src, started, model):
    """htdemucs or htdemucs_ft with all four sources: vocals, drums, bass, other.

    Same run as the two-stem choice, so it costs the same time; the only difference is
    that demucs is not told to fold everything but the vocals into one file.
    """
    out_dir = WORK / "out"
    out_dir.mkdir(parents=True, exist_ok=True)
    demucs_model = MODEL_FAST if model == MODEL_FOUR_FAST else MODEL_FT
    subprocess.run([sys.executable, "-m", "demucs", "-n", demucs_model, "--shifts", "0",
                    "-o", str(out_dir), str(src)], check=True)
    print("four stems in %.0f s" % (time.time() - started), flush=True)
    sent = 0
    for stem, caption in STEM_ORDER:
        found = next(out_dir.rglob(stem + ".wav"), None)
        if not found:
            continue
        probe(found)
        send_file(chat_id, package(found, WORK / (stem + ".flac")), caption)
        sent += 1
    print("four stems sent: %d" % sent, flush=True)
    if sent < 2:
        raise RuntimeError("demucs wrote no usable stems under %s" % out_dir)
    say(chat_id, "خلصت. الموديل: %s. المدة الفعلية: %s."
        % (MODEL_LABELS[model], arabic_span(time.time() - started)))


def separate_and_send(chat_id, src, model, started):
    out_dir = WORK / "out"
    out_dir.mkdir(parents=True, exist_ok=True)
    if model == MODEL_SIX:
        separate_six(chat_id, src, started)
        return
    if model == MODEL_SW:
        separate_sw_six(chat_id, src, started)
        return
    if model in (MODEL_FOUR_FAST, MODEL_FOUR_FT):
        separate_four(chat_id, src, started, model)
        return
    if model == MODEL_ROFORMER:
        vocals, music = separate_quality(src, out_dir)
    elif model in MODEL_AS_FILES:
        vocals, music = separate_audio_separator(src, out_dir, model)
    else:
        vocals, music = separate_demucs(src, out_dir, model)
    print("separated in %.0f s" % (time.time() - started), flush=True)

    send_file(chat_id, package(vocals, WORK / "vocals.flac"), CAPTION_VOCALS)
    send_file(chat_id, package(music, WORK / "music.flac"), CAPTION_MUSIC)
    took = time.time() - started
    say(chat_id, "خلصت. الموديل: %s. المدة الفعلية: %s." % (MODEL_LABELS[model], arabic_span(took)))


def handle(update, state):
    update_id = update["update_id"]
    message = update.get("message") or {}
    chat_id = str((message.get("chat") or {}).get("id", ""))
    text = (message.get("text") or "").strip().lower()

    if not chat_id:
        state["done"][str(update_id)] = "ignored"
        return

    if not OWNER_CHAT_ID:
        say(chat_id, "شات الآي دي بتاعك: %s\nحطّه في سيكرت اسمه OWNER_CHAT_ID في الريبو وأنا هبدأ أشتغل." % chat_id)
        state["done"][str(update_id)] = "no-owner"
        return

    if chat_id != OWNER_CHAT_ID:
        state["done"][str(update_id)] = "not-owner"
        return

    link = (message.get("link") or "").strip() or find_link(message.get("text") or "")
    if link:
        model = pick_model(text)
        choice = os.environ.get("JOB_CHOICE", "").strip()
        say(chat_id, LINK_FETCHING)
        info = yt_formats(link)
        if not info:
            say(chat_id, LINK_BAD)
            state["done"][str(update_id)] = "link-bad"
            return
        title = (info.get("title") or "أغنية").strip()
        seconds = float(info.get("duration") or 0)
        if seconds and seconds > MAX_LINK_SECONDS:
            say(chat_id, LINK_TOO_LONG)
            state["done"][str(update_id)] = "link-too-long"
            return
        choices = pick_choices(info)
        if not choices:
            say(chat_id, LINK_NO_MENU)
            state["done"][str(update_id)] = "link-no-menu"
            return
        if not choice:
            lines = [LINK_CHOOSE % (title, clock(seconds))]
            for label, _fmt, desc in choices:
                lines.append("%s، %s" % (label, desc))
            markup = {"inline_keyboard": [[{"text": "%s، %s" % (lbl, desc), "callback_data": "d:%d" % (i + 1)}]
                                          for i, (lbl, _f, desc) in enumerate(choices)]}
            if DRY:
                print("DRY menu:\n" + "\n".join(lines), flush=True)
                for lbl, _f, desc in choices:
                    print("DRY button: %s، %s" % (lbl, desc), flush=True)
            else:
                api("sendMessage", {"chat_id": chat_id, "text": "\n".join(lines), "reply_markup": markup})
            print("menu sent: %d choices" % len(choices), flush=True)
            state["done"][str(update_id)] = "link-menu"
            return
        index = int(choice) - 1 if choice.isdigit() else 0
        if index < 0 or index >= len(choices):
            index = 0
        label, fmt, desc = choices[index]
        say(chat_id, "تمام، بنزّل %s، %s." % (label, desc))
        WORK.mkdir(parents=True, exist_ok=True)
        got = yt_pick(link, WORK, str(fmt.get("format_id") or "best"))
        if not got:
            say(chat_id, LINK_CHOICE_FAILED)
            state["done"][str(update_id)] = "link-download-failed"
            return
        if got.stat().st_size > MAX_UPLOAD:
            say(chat_id, LINK_CHOICE_BIG)
            state["done"][str(update_id)] = "link-too-big"
            return
        is_video = str(fmt.get("vcodec") or "none") != "none"
        if is_video:
            send_file(chat_id, got, CAPTION_VIDEO)
            say(chat_id, "خلصت. الملف: %s. المدة الفعلية: %s." % (label, arabic_span(time.time() - (tap_start(update_id) or time.time()))))
            state["done"][str(update_id)] = "video"
            return
        src = WORK / "in.wav"
        ffmpeg_to(got, src, ["-ar", "44100", "-ac", "2"])
        print("link ready: %s (%s)" % (title, clock(seconds)), flush=True)
        separate_and_send(chat_id, src, model, tap_start(update_id) or time.time())
        state["done"][str(update_id)] = model
        return

    document = message.get("document")
    if document and not str(document.get("mime_type", "")).startswith(("audio/", "video/")):
        document = None
    audio = message.get("audio") or message.get("voice") or document
    if not audio:
        say(chat_id, NOT_AUDIO)
        state["done"][str(update_id)] = "not-audio"
        return

    if int(audio.get("file_size") or 0) > MAX_DOWNLOAD:
        say(chat_id, TOO_BIG)
        state["done"][str(update_id)] = "too-big"
        return

    model = pick_model(text)
    say(chat_id, ACK)

    info = api("getFile", {"file_id": audio["file_id"]})
    if int(info.get("file_size") or 0) > MAX_DOWNLOAD:
        say(chat_id, TOO_BIG)
        state["done"][str(update_id)] = "too-big"
        return

    WORK.mkdir(parents=True, exist_ok=True)
    suffix = pathlib.Path(info["file_path"]).suffix or ".mp3"
    src = WORK / ("in" + suffix)
    url = "https://api.telegram.org/file/bot" + BOT_TOKEN + "/" + info["file_path"]
    try:
        with urllib.request.urlopen(url, timeout=300) as resp, open(src, "wb") as fh:
            shutil.copyfileobj(resp, fh)
    except Exception as exc:                # noqa: BLE001 - keep the token out of the logs
        raise RuntimeError("download failed: %s" % exc.__class__.__name__)

    separate_and_send(chat_id, src, model, tap_start(update_id) or time.time())
    state["done"][str(update_id)] = model


def main():
    if not BOT_TOKEN:
        print("TELEGRAM_BOT_TOKEN is not set")
        return 1

    state = load_state()

    # close claims left open by a killed run
    now = time.time()
    for key, claim in list(state["pending"].items()):
        if now - float(claim.get("started", 0)) > ORPHAN_MINUTES * 60:
            try:
                say(claim.get("chat_id", OWNER_CHAT_ID), ORPHAN_MSG)
            except Exception as exc:        # noqa: BLE001
                print("orphan notice failed:", exc)
            state["pending"].pop(key, None)
            state["done"][key] = "orphan"

    offset = int(state["offset"])
    if offset == 0:
        # first ever run: skip whatever backlog is sitting in the chat
        seed = api("getUpdates", {"offset": -1, "limit": 1, "allowed_updates": ["message"]})
        if seed:
            offset = int(seed[-1]["update_id"]) + 1
        state["offset"] = offset

    updates = api("getUpdates", {"offset": offset, "limit": 1, "timeout": 0,
                                 "allowed_updates": ["message"]})
    if not updates:
        push_state(state, "state: idle")
        return 0

    update = updates[0]
    update_id = int(update["update_id"])
    chat_id = str(((update.get("message") or {}).get("chat") or {}).get("id", ""))

    # claim before working: a second run can no longer pick this message up
    state["offset"] = update_id + 1
    state["pending"][str(update_id)] = {"run_id": RUN_ID, "started": time.time(), "chat_id": chat_id}
    if not push_state(state, "state: claim %d" % update_id):
        print("could not claim update %d, leaving it for the next run" % update_id)
        return 0

    try:
        handle(update, state)
    except Exception as exc:                # noqa: BLE001 - one bad song must not wedge the bot
        print("separation failed:", repr(exc))
        if chat_id:
            try:
                say(chat_id, FAILED)
            except Exception as inner:      # noqa: BLE001
                print("failure notice failed:", inner)
        state["done"][str(update_id)] = "failed"
    finally:
        state["pending"].pop(str(update_id), None)
        push_state(state, "state: done %d" % update_id)
    return 0


if __name__ == "__main__":
    sys.exit(main())
