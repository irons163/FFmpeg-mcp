#!/usr/bin/env bash
# Starts an image with the same hardening as compose.yaml and checks that it works.
set -euo pipefail

image="${1:?usage: smoke-docker.sh <image>}"
name="ffmpeg-mcp-smoke-$$"
token="$(openssl rand -hex 32)"
trap 'docker rm -f "$name" >/dev/null 2>&1 || true' EXIT

docker run -d --name "$name" --init -p 127.0.0.1::3000 \
  --read-only --tmpfs /tmp:size=512m,mode=1777 --tmpfs /media:size=64m,mode=1777 --cap-drop ALL --security-opt no-new-privileges:true \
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

# rpc <method> <params>
rpc() {
  curl -fsS --max-time 90 -X POST "$base/mcp" \
    -H "Authorization: Bearer $token" \
    -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
    -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$1\",\"params\":$2}"
}

response="$(rpc initialize '{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"smoke","version":"1"}}')"
grep -q '"serverInfo"' <<<"$response" || { echo "unexpected response: $response"; exit 1; }

report="$(docker exec "$name" node /app/dist/index.js --check)"
grep -q '"add_text": true' <<<"$report" && grep -q '"burn_subtitles": true' <<<"$report" \
  || { echo "the image's FFmpeg is missing filters: $report"; exit 1; }
[ "$(docker exec "$name" id -u)" != 0 ] || { echo "the container runs as root"; exit 1; }

# run_tool <tool> <arguments>: fails unless the job completes.
run_tool() {
  local result
  result="$(rpc tools/call "{\"name\":\"$1\",\"arguments\":$2}")"
  grep -q '"status":"completed"' <<<"$result" || { echo "$1 did not complete: $result"; exit 1; }
}

stats='signalstats,metadata=mode=print:key=lavfi.signalstats.YMAX:file=-'
highest() {
  awk -F= '/YMAX/ { seen = 1; if ($2 + 0 > max) max = $2 + 0 } END { if (!seen) exit 1; print max + 0 }'
}

# Decodes the whole file and prints its brightest pixel value: about 16 for black, 235 for white.
brightest() {
  docker exec "$name" ffmpeg -v error -nostdin -xerror -i "/media/$1" -vf "$stats" -f null - | highest
}

# Prints the largest brightness difference between two videos: 0 if they look the same.
difference() {
  docker exec "$name" ffmpeg -v error -nostdin -xerror -i "/media/$1" -i "/media/$2" \
    -filter_complex "[0:v][1:v]blend=all_mode=difference,$stats" -an -f null - | highest
}

# write_subtitles <file> <text>
write_subtitles() {
  printf '1\n00:00:00,000 --> 00:00:03,000\n%s\n' "$2" \
    | docker exec -i "$name" sh -c "cat > /media/$1"
}

# The clips are black, so anything bright was drawn by a tool. Without a usable font, FFmpeg can
# succeed and still draw no subtitles.
docker exec "$name" ffmpeg -v error -nostdin \
  -f lavfi -i color=black:d=2:s=320x240:r=25 -f lavfi -i sine=frequency=440:d=2 \
  -c:v libx264 -preset ultrafast -pix_fmt yuv420p -c:a aac /media/clip.mp4
write_subtitles subtitles.srt 'Smoke test'

run_tool concat_media '{"input_paths":["clip.mp4","clip.mp4"],"crossfade_seconds":0.5,"output_path":"joined.mp4","wait_seconds":60}'
run_tool add_text '{"input_path":"joined.mp4","text":"Smoke test","output_path":"text.mp4","wait_seconds":60}'
run_tool add_subtitles '{"input_path":"joined.mp4","subtitle_path":"subtitles.srt","mode":"burn","output_path":"subtitled.mp4","wait_seconds":60}'

for file in joined.mp4 text.mp4 subtitled.mp4; do
  streams="$(docker exec "$name" ffprobe -v error -show_entries stream=codec_name -of csv=p=0 "/media/$file" | sort | xargs)"
  [ "$streams" = "aac h264" ] || { echo "$file has unexpected streams: $streams"; exit 1; }
  # Two 2-second clips with a 0.5-second crossfade.
  duration="$(docker exec "$name" ffprobe -v error -show_entries format=duration -of csv=p=0 "/media/$file")"
  awk -v d="$duration" 'BEGIN { exit !(d > 3.3 && d < 3.7) }' \
    || { echo "$file should last about 3.5 seconds, got $duration"; exit 1; }
  luma="$(brightest "$file")" || { echo "$file could not be decoded"; exit 1; }
  echo "$file: $streams, $duration seconds, brightest pixel $luma"
  if [ "$file" = joined.mp4 ]; then
    [ "$luma" -lt 50 ] || { echo "$file should be black"; exit 1; }
  else
    [ "$luma" -gt 150 ] || { echo "nothing was drawn on $file"; exit 1; }
  fi
done

# Without a suitable font, every character becomes the same empty box. Boxes are bright too, so
# draw two characters with the default font and check that they look different. The subtitles are
# large because thin strokes are dim at the default size.
# check_font <language> <language code> <character> <character>
fonts=ok
check_font() {
  local language="$1" code="$2" i=0 character tool first second changed
  shift 2
  for character in "$@"; do
    i=$((i + 1))
    write_subtitles "$code$i.srt" "$character"
    run_tool add_text "{\"input_path\":\"joined.mp4\",\"text\":\"$character\",\"output_path\":\"add_text-$code$i.mp4\",\"wait_seconds\":60}"
    run_tool add_subtitles "{\"input_path\":\"joined.mp4\",\"subtitle_path\":\"$code$i.srt\",\"mode\":\"burn\",\"font_size\":40,\"output_path\":\"add_subtitles-$code$i.mp4\",\"wait_seconds\":60}"
  done
  for tool in add_text add_subtitles; do
    first="$(brightest "$tool-${code}1.mp4")"
    second="$(brightest "$tool-${code}2.mp4")"
    changed="$(difference "$tool-${code}1.mp4" "$tool-${code}2.mp4")"
    echo "$tool in $language: brightest pixels $first and $second, difference $changed"
    [ "$first" -gt 150 ] && [ "$second" -gt 150 ] && [ "$changed" -gt 100 ] && continue
    echo "$tool did not draw $language characters"
    echo "Default font for $language: $(docker exec "$name" fc-match "sans:lang=$code")"
    fonts=failed
  done
}

check_font Chinese zh-tw 體 國
# Kana, because a Chinese font can draw kanji.
check_font Japanese ja あ カ
check_font Korean ko 한 글
[ "$fonts" = ok ] || { echo "Default font: $(docker exec "$name" fc-match sans)"; exit 1; }

docker stop -t 15 "$name" >/dev/null
code="$(docker inspect -f '{{.State.ExitCode}}' "$name")"
[ "$code" = 0 ] || { echo "expected a clean shutdown, got exit code $code"; exit 1; }
echo "Docker smoke test passed"
