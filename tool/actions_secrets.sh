#!/bin/zsh
# Mac mini 에 있는 키를 GitHub Actions 비밀값으로 넣는다 (값은 화면에 나오지 않음, 채팅에 붙여넣지 않음).
#   fishing-tide-app/server/weather-grid/tool/actions_secrets.sh
# 필요: gh (brew install gh → gh auth login). 읽는 곳: ~/.config/weather-grid/env (기상청), r2.env (R2)
set -e
REPO="${1:-pty3096/multtae-wx-data}"
command -v gh >/dev/null || { print "gh 가 없어요: brew install gh && gh auth login"; exit 1; }
for f in "$HOME/.config/weather-grid/env" "$HOME/.config/weather-grid/r2.env"; do
  [ -f "$f" ] && source "$f"
done
n=0
for name in KMA_APIHUB_KEY R2_ACCOUNT_ID R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY R2_BUCKET; do
  val="${(P)name}"
  if [ -z "$val" ]; then print "  ✗ $name 없음 (env 파일 확인)"; continue; fi
  printf %s "$val" | gh secret set "$name" -R "$REPO" >/dev/null
  print "  ✓ $name (${#val}자)"
  n=$((n+1))
done
print "넣음: $n개 → https://github.com/$REPO/settings/secrets/actions"
