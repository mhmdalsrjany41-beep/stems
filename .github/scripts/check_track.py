"""Decide whether a downloaded file may be sent to the chat.

Two jobs:
  wrong - the title we searched for is not in the file name, so it is a different song
  dup   - the same track was already sent in this run

Prints one word: ok, wrong or dup.
"""
import json
import os
import re
import sys

ARTISTS = "جورج وسوف حسن الاسمر مصطفى كامل هاني شاكر عمرو دياب فيروز ام كلثوم عبد الحليم محمد منير"


def norm(s):
    s = re.sub("[\u064B-\u0652\u0640]", "", s)
    for a, b in [("أ", "ا"), ("إ", "ا"), ("آ", "ا"), ("ة", "ه"), ("ى", "ي"), ("ئ", "ي"), ("ؤ", "و")]:
        s = s.replace(a, b)
    s = re.sub("[^0-9A-Za-z\u0621-\u064A]+", " ", s)
    return re.sub(" +", " ", s).strip().lower()


def main():
    path, want, state = sys.argv[1], sys.argv[2], sys.argv[3]
    base = os.path.basename(path).rsplit(".", 1)[0]
    nb = norm(base)
    have = set(nb.split())
    arts = set(norm(ARTISTS).split())

    if want:
        toks = [t for t in norm(want).split() if len(t) > 2 and t not in arts]
        if [t for t in toks if t not in have]:
            print("wrong")
            return

    seen = []
    if os.path.exists(state):
        try:
            with open(state) as fh:
                seen = json.load(fh)
        except Exception:
            seen = []

    words = have - arts
    for old in seen:
        ow = set(old) - arts
        if not words or not ow:
            continue
        if len(words & ow) >= 0.7 * min(len(words), len(ow)):
            print("dup")
            return

    seen.append(sorted(words))
    with open(state, "w") as fh:
        json.dump(seen, fh)
    print("ok")


if __name__ == "__main__":
    main()
