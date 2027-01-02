#!/bin/sh
# 只读校验，参数是本地记录的清单摘要、回滚版本摘要及原项目名。
set -eu
test "$#" -eq 3
case "$PWD" in /opt/accthub-*) ;; *) exit 2;; esac
project=$(basename "$PWD")
printf '%s\n' "$project" | grep -Eq '^accthub-[a-f0-9]{10}$'
printf '%s\n' "$3" | grep -Eq '^accthub-[a-f0-9]{10}$'
test "$project" != "$3"
envfile="/opt/accthub-config/$project.env"
test -L .env
test "$(readlink -f .env)" = "$envfile"
test "$(stat -c %a /opt/accthub-config)" = 700
test "$(stat -c %a "$envfile")" = 600
for key in DB_ADMIN DB_RUNTIME EDGE_KEY; do
  test "$(grep -Ec "^$key=[0-9a-f]{64}$" "$envfile")" = 1
done
test "$(wc -l < "$envfile")" = 6
grep -Fxq "ORIGIN_ALIAS=accthub-shop-${project#accthub-}" "$envfile"
grep -Fxq 'ORIGIN_NETWORK=accthub-demo_ingress' "$envfile"
previous=$(sed -n 's|^PREVIOUS_PUBLIC=\(/opt/accthub-[0-9a-f]\{10\}\)/public$|\1|p' "$envfile")
test -n "$previous"
test "$previous" != "$PWD"
test "$(readlink -f "$previous/public")" = "$previous/public"
test "$(readlink -f "$previous/.env")" = "/opt/accthub-config/$3.env"
test "$(stat -c %a "$previous/.env" -L)" = 600
grep -Fxq "ORIGIN_ALIAS=accthub-shop-${3#accthub-}" "$previous/.env"
test "$(grep '^EDGE_KEY=' "$previous/.env")" = "$(grep '^EDGE_KEY=' "$envfile")"
verify() {
  printf '%s\n' "$1" | grep -Eq '^[a-f0-9]{64}$'
  printf '%s  SHA256SUMS\n' "$1" | sha256sum -c -
  sha256sum -c --quiet SHA256SUMS
  grep -Eq '"local":false' revision.json
  grep -Eq "\"build\":\"${2#accthub-}[a-f0-9]{30}\"" revision.json
  test -s public/index.html
}
verify "$1" "$project"
(cd "$previous" && verify "$2" "$(basename "$previous")")
printf '候选及回滚清单和独立配置校验通过 %s %s\n' "$project" "$3"
