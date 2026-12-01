#!/usr/bin/env bash
# Scans a local image. Fails on high or critical vulnerabilities that have a fix, or if the scan
# can't finish.
set -euo pipefail

image="${1:?usage: scan-image.sh <image>}"
root="$(cd "$(dirname "$0")/.." && pwd)"
scanner="$(sed -n 's/^FROM //p' "$root/.github/grype/Dockerfile")"
[[ "$scanner" =~ @sha256:[0-9a-f]{64}$ ]] || { echo "the scanner is not pinned to a digest: $scanner"; exit 1; }

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
# The scanner only gets a copy of the image, with no Docker socket or credentials. The redirect
# keeps the file readable for it, unlike docker save -o.
docker save "$image" > "$work/image.tar"

code=0
docker run --rm --read-only --cap-drop ALL --security-opt no-new-privileges:true \
  -v "$work/image.tar:/image.tar:ro" -v /tmp -v /db \
  -e GRYPE_DB_CACHE_DIR=/db -e GRYPE_DB_REQUIRE_UPDATE_CHECK=true -e GRYPE_CHECK_FOR_APP_UPDATE=false \
  "$scanner" docker-archive:/image.tar --only-fixed --fail-on high || code=$?

case "$code" in
  0) echo "No high or critical vulnerabilities with a fix" ;;
  2) echo "::error::Found high or critical vulnerabilities with a fix"; exit 1 ;;
  *) echo "::error::The scan did not finish (exit code $code)"; exit 1 ;;
esac
