#!/usr/bin/env bash
# Commit and push a published file only when its content (per a jq filter) changed, ignoring timestamps.
# usage: publish.sh <file> <jq filter> <commit message>
f=$1 filter=$2 msg=$3
cd "$(git rev-parse --show-toplevel)" || exit 0
[ -f "$f" ] || exit 0
if git show HEAD:"$f" >/dev/null 2>&1 && \
   [ "$(git show HEAD:"$f" | jq -c "$filter")" = "$(jq -c "$filter" "$f")" ]; then
  git checkout -q -- "$f"; exit 0
fi
git add "$f" && git commit -q -m "$msg" -- "$f" || exit 0
for i in 1 2 3; do git pull --rebase -q && git push -q && exit 0; sleep 5; done
echo "push of $f failed"
