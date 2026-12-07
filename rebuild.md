# Rebuild list - fresh GitHub account for the stems bot

Prepared 2:25 AM, Dec 7 2026. Not sent anywhere. Everything here is mechanical.

## What was lost
Alsrgni was suspended between 1:05 and 2:20 AM. Repo Alsrgni/stems, all Actions
history, the fine-grained PAT, and two bench runs (MDX23C, Mel-Band Roformer) that
were mid-separation. alsrgni.github.io is also 404. The Cloudflare Worker and the
Telegram bot token are untouched and still deployed.

## Files that make up the bot (copies in /downloads/stems-rebuild/)
| file | role |
| bot.py | all separation, packaging, Telegram sending, model table |
| job.py | turns the workflow env into one bot.handle() call |
| worker.js | the deployed Worker (front desk: /start, picker, dispatch) |
| state.json | {"offset": 0, "pending": {}, "done": {}} |
| SETUP.md | the setup notes he already has on Telegram |
| .github/workflows/stems.yml | the dispatch workflow (inputs below) |
| .github/workflows/modelbench.yml | manual bench, optional |
| tests/sample.mp3 | 30 s clip, only for dry runs |

stems.yml inputs: chat_id, file_id, update_id, file_size, mime, choice, dry, link,
text, set_webhook. Job timeout 300 min. audio-separator installs only when
text is model:k, model:x or model:b.

## Repo settings
- public (free Actions minutes)
- Secrets -> Actions, three, names only:
  - TELEGRAM_BOT_TOKEN   (value in the vault: "Telegram bot token (stems bot)")
  - OWNER_CHAT_ID        (his Telegram id, already known: 6173723207)
  - HOOK_SECRET          (must equal the Worker's HOOK_SECRET; the Worker secret
                          cannot be read back, so set a new one in the Worker and
                          use the same new value here)
- No other secrets.

## GitHub token
- fine-grained PAT on the new account: Actions read/write on this repo, Contents read.
- paste it into the Worker secret GITHUB_TOKEN.

## Worker (unchanged, already live)
- script stems, account db15ff66fe614a1f5af9bd4f087383ce
- https://stems.cbbbbbbbbb111.workers.dev/telegram
- secrets: TELEGRAM_BOT_TOKEN, HOOK_SECRET, GITHUB_TOKEN, REPO, WORKFLOW,
  OWNER_CHAT_ID, SETUP_KEY
- KV binding STATE, namespace 5058a5c6cd3845feaef37310b98d0329
- every deploy must pass keep_bindings:['secret_text'] or the secrets are wiped
- REPO must change to <new-owner>/stems, WORKFLOW stays stems.yml

## Telegram
- setWebhook url above, allowed_updates ["message","callback_query"],
  secret_token = HOOK_SECRET
- callback_query is mandatory or the picker buttons never arrive

## Order of work when he says yes
1. he creates the account, tells me the username
2. I push the eight files above
3. add the three secrets
4. he makes the PAT, I put it in the Worker and change REPO
5. set the webhook with the new HOOK_SECRET
6. dry run (dispatch stems.yml dry=1) and read the log
7. one real song from his phone: ack, two files, finish line with model + time

## Measured numbers to keep (4 CPUs each)
- htdemucs        (الأسرع)      101 s
- htdemucs_ft     (المتوازن)    387 s
- BS-Roformer turbo (الأقوى)    983 s   (Xeon 6975P-C; 1083 s on an earlier run)
- htdemucs_6s     (ستة مسارات)   87 s
- Kim Vocal 2     (كيم)         120 s   (EPYC 9V45, whole job 179 s)
- BS-Roformer via audio-separator 2459 s (EPYC 9V74) - same checkpoint as الأقوى,
  slower engine: exclude from the picker
- MDX23C, Mel-Band Roformer: never measured. Killed by the suspension after about
  80 minutes of separation. Unknown, and they were the reason for the long bench.

## Picker plan (code ready, never deployed)
- codes f, m, q, s as today; new k (kim), x (mdx23c), b (melband)
- label shape: Arabic name + real model name + measured time as a range + what it
  is good for; fastest first so the quick ones stay easy to reach
- bot.py already carries MODEL_KIM/MODEL_MDX/MODEL_MEL and
  separate_audio_separator(); stems.yml installs audio-separator only for k/x/b
- the torchvision lesson: torchvision must come from download.pytorch.org/whl/cpu,
  same as torch, or Kim dies with "operator torchvision::nms does not exist"

## Worker failure line (deployed 2:24 AM)
"البوت مش شغال دلوقتي، فيه مشكلة في حساب جيتهب بتاعك. مش هقدر أفصلك أغاني لحد ما
تتحل، وهتوصلك رسالة مني فيها التفاصيل."
