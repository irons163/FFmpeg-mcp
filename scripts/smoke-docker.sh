#!/usr/bin/env bash
# Starts an image with the same hardening as compose.yaml and checks that it works.
set -euo pipefail

image="${1:?usage: smoke-docker.sh <image>}"
name="ffmpeg-mcp-smoke-$$"
token="$(openssl rand -hex 32)"
trap 'docker rm -f "$name" >/dev/null 2>&1 || true' EXIT

docker run -d --name "$name" --init -p 127.0.0.1::3000 \
  --read-only --tmpfs /tmp:size=512m,mode=1777 --cap-drop ALL --security-opt no-new-privileges:true \
  -e FFMPEG_MCP_AUTH_TOKENS="$token" -e FFMPEG_MCP_ALLOWED_HOSTS=127.0.0.1 \
  -e FFMPEG_MCP_MIN_FREE_BYTES=0 "$image" >/dev/null
base="http://$(docker port "$name" 3000/tcp | head -n 1)"

for _ in $(seq 30); do
  curl -fsS "$base/readyz" >/dev/null 2>&1 && break
  sleep 1
done
curl -fsS "$base/readyz"
echo

status="$(curl -sS -o /dev/null -w '%{http_code}' -X POST "$base/mcp")"
[ "$status" = 401 ] || { echo "expected 401 without a token, got $status"; exit 1; }

response="$(curl -fsS -X POST "$base/mcp" \
  -H "Authorization: Bearer $token" \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"smoke","version":"1"}}}')"
grep -q '"serverInfo"' <<<"$response" || { echo "unexpected response: $response"; exit 1; }

report="$(docker exec "$name" node /app/dist/index.js --check)"
grep -q '"add_text": true' <<<"$report" && grep -q '"burn_subtitles": true' <<<"$report" \
  || { echo "the image's FFmpeg is missing filters: $report"; exit 1; }
[ "$(docker exec "$name" id -u)" != 0 ] || { echo "the container runs as root"; exit 1; }

docker stop -t 15 "$name" >/dev/null
code="$(docker inspect -f '{{.State.ExitCode}}' "$name")"
[ "$code" = 0 ] || { echo "expected a clean shutdown, got exit code $code"; exit 1; }
echo "Docker smoke test passed"
