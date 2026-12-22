#!/usr/bin/env bash
# Runs the built image as a person would and checks it from outside: the health check, HTTPS, sign-in, the frontend, the
# signed-in browsers and a real split (which downloads the model the first time).
#   docker build -f build/tauri/server/Dockerfile -t majestictab-server .
#   build/tauri/server/smoke-test.sh majestictab-server
set -euo pipefail
export MSYS_NO_PATHCONV=1
image=${1:-majestictab-server}
name=mt-smoke-$$
port=${SMOKE_PORT:-47890}
work=$(mktemp -d)
# Git Bash on Windows: the programs here need the path as Windows writes it
if command -v cygpath >/dev/null; then work=$(cygpath -m "$work"); fi
cleanup() {
    docker rm -f "$name" >/dev/null 2>&1 || true
    docker volume rm "$name-library" "$name-config" >/dev/null 2>&1 || true
    rm -rf "$work"
}
trap cleanup EXIT
fail() { echo "FAILED: $*" >&2; docker logs "$name" >&2 || true; exit 1; }

# A library of one recording, made with the image's own FFmpeg, in a volume it can write
docker run --rm -u 0 -v "$name-library:/library" --entrypoint sh "$image" -c '
    mkdir -p "/library/Test Artist/Test Song" /library/_library
    ffmpeg -v error -f lavfi -i "sine=frequency=110:duration=20" -f lavfi -i "anoisesrc=duration=20:amplitude=0.3" \
        -filter_complex amix=inputs=2 -ac 2 "/library/Test Artist/Test Song/Test Song.wav"
    chown -R 1000:1000 /library'
docker run -d --name "$name" -p "127.0.0.1:$port:47814" -e MT_PASSWORD=smoke-password -e MT_ALLOW_CHANGES=1 \
    -v "$name-library:/library" -v "$name-config:/config" "$image" >/dev/null

base="https://127.0.0.1:$port"
web() { curl -sk --max-time 60 -b "$work/cookies" -c "$work/cookies" -H 'x-mt: 1' "$@"; }
status() { web -o /dev/null -w '%{http_code}' "$@"; }

for _ in $(seq 60); do curl -sk --max-time 2 "$base/__web/health" 2>/dev/null | grep -q '"ok":true' && break; sleep 1; done
[ "$(status "$base/__web/health")" = 200 ] || fail "the health check"
docker exec "$name" majestictab-server health || fail "the health command"
# Plain HTTP, as a proxy that ends HTTPS speaks it
[ "$(curl -s -o /dev/null -w '%{http_code}' -H 'x-mt: 1' -H 'Origin: https://localhost' -H 'Host: localhost' \
    -H 'X-Forwarded-Proto: https' -d '{"password":"smoke-password","name":"proxy"}' "http://127.0.0.1:$port/__web/pair")" = 200 ] || fail "sign-in through a proxy"
[ "$(status "$base/__web/can")" = 401 ] || fail "an endpoint answers without sign-in"
[[ $(web "$base/") == *'type="password"'* ]] || fail "no sign-in page"
[ "$(status -d '{"password":"wrong"}' "$base/__web/pair")" = 403 ] || fail "a wrong password is taken"
[ "$(status -d '{"password":"smoke-password","name":"smoke"}' "$base/__web/pair")" = 200 ] || fail "sign-in"
[[ $(web "$base/__web/can") == *'"split":"server"'* ]] || fail "what the server can do"
[[ $(web "$base/") == *main.js* ]] || fail "no frontend"
[ "$(status "$base/main.js")" = 200 ] || fail "no scripts"
[[ $(docker exec "$name" majestictab-server devices) == *smoke* ]] || fail "the browser is not listed"

song='{"songs":[{"id":"Test Artist/Test Song","mixAudioId":"smoke","name":"Test Song.wav",
  "path":"/library/Test Artist/Test Song/Test Song.wav","origin":"/library/Test Artist/Test Song/Test Song.wav"}]}'
[ "$(status -d "$song" "$base/__web/split_run")" = 200 ] || fail "the split was not taken"
results='[]'
for _ in $(seq 180); do
    results=$(web "$base/__web/split_results")
    [ "$results" != '[]' ] && break
    said=$(web "$base/__web/split")
    [[ $said != *'"state":"failed"'* ]] || fail "the split: $said"
    sleep 5
done
[ "$results" != '[]' ] || fail "the split did not finish"
job=$(printf '%s' "$results" | sed -n 's/.*"job":"\([0-9a-f]*\)".*/\1/p')
part=$(printf '%s' "$results" | sed -n 's/.*"source":"\([a-z]*\)".*/\1/p')
[ "$(web "$base/__web/split_claim" -d "{\"job\":\"$job\",\"claimant\":\"5e5e5e5e\"}")" = '{"claimed":true}' ] || fail "the claim"
web -o "$work/part.m4a" "$base/__web/split_file?job=$job&part=$part&start=0&len=16777216"
[ "$(wc -c < "$work/part.m4a")" -gt 1000 ] || fail "no stem audio"
[ "$(status -d "{\"job\":\"$job\",\"claimant\":\"5e5e5e5e\"}" "$base/__web/split_done")" = 200 ] || fail "done"
[ "$(web "$base/__web/split_results")" = '[]' ] || fail "the result is still held"

docker stop -t 10 "$name" >/dev/null
[ "$(docker inspect "$name" --format '{{.State.ExitCode}}')" = 0 ] || fail "the server did not stop cleanly"
echo "The image passes."
