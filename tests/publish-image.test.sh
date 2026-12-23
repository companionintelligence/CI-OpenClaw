#!/usr/bin/env bash
# Unit tests for scripts/publish-image.sh, with skopeo and docker replaced by stubs
# that record their calls. What matters is what happens to the release tags when
# something is wrong: they must not move.
set -euo pipefail

SCRIPT="$(cd "$(dirname "$0")/.." && pwd)/scripts/publish-image.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "${TMP}"' EXIT

AMD="sha256:$(printf 'a%.0s' {1..64})"
ARM="sha256:$(printf 'b%.0s' {1..64})"
IMAGE="ghcr.io/example/app"

PASS=0
FAIL=0

mkdir -p "${TMP}/bin"

# `skopeo inspect --config oci:<dir>` prints the platform the fixture recorded.
# `skopeo copy` fails while FAIL_PUSHES (a number in a file) is above zero, for the
# architecture named in FAIL_ARCH.
cat > "${TMP}/bin/skopeo" <<'STUB'
#!/usr/bin/env bash
echo "skopeo $*" >> "${CALLS}"
if [[ "$1" == "inspect" ]]; then cat "${3#oci:}/config.json"; exit 0; fi
left="$(cat "${FAIL_PUSHES}")"
if [[ "$*" == *"buildcache-${FAIL_ARCH:-none}"* && "${left}" -gt 0 ]]; then
  echo $((left - 1)) > "${FAIL_PUSHES}"
  echo "unknown blob" >&2
  exit 1
fi
STUB

# `docker buildx imagetools create` succeeds; `inspect` prints READBACK.
cat > "${TMP}/bin/docker" <<'STUB'
#!/usr/bin/env bash
echo "docker $*" >> "${CALLS}"
if [[ "$3" == "inspect" ]]; then cat "${READBACK}"; fi
STUB
chmod +x "${TMP}/bin/skopeo" "${TMP}/bin/docker"

# image <dir> <arch the folder claims> <arch in the image> <digest>
image() {
  mkdir -p "$1/image-$2"
  echo "{\"manifests\":[{\"digest\":\"$4\"}]}" > "$1/image-$2/index.json"
  echo "{\"os\":\"linux\",\"architecture\":\"$3\"}" > "$1/image-$2/config.json"
}

readback() {
  echo "{\"manifests\":[{\"digest\":\"$1\",\"platform\":{\"os\":\"linux\",\"architecture\":\"amd64\"}},
    {\"digest\":\"$2\",\"platform\":{\"os\":\"linux\",\"architecture\":\"arm64\"}}]}" > "${TMP}/readback"
}

# run <images-dir> <push-latest> [failing arch] [how many failures]
run() {
  : > "${TMP}/calls"
  echo "${4:-0}" > "${TMP}/fail-pushes"
  set +e
  OUT="$(PATH="${TMP}/bin:${PATH}" CALLS="${TMP}/calls" READBACK="${TMP}/readback" \
    FAIL_ARCH="${3:-}" FAIL_PUSHES="${TMP}/fail-pushes" RETRY_DELAY=0 \
    IMAGE_NAME="${IMAGE}" TAG=2026.8.1 PUSH_LATEST="$2" bash "${SCRIPT}" "$1" 2>&1)"
  STATUS=$?
  set -e
}

# expect <name> <ok|fails> <lines that must be in the calls> <text that must not be>
expect() {
  local name="$1" want="$2" present="$3" absent="$4" got=ok
  if [[ ${STATUS} -ne 0 ]]; then got=fails; fi
  if [[ "${got}" != "${want}" ]] \
    || { [[ -n "${present}" ]] && ! grep -qxF -- "${present}" "${TMP}/calls"; } \
    || { [[ -n "${absent}" ]] && grep -qF -- "${absent}" "${TMP}/calls"; }; then
    echo "  FAIL ${name} (${got})" >&2
    printf '%s\n' "${OUT}" "calls:" "$(cat "${TMP}/calls")" >&2
    FAIL=$((FAIL + 1))
  else
    echo "  ok   ${name}"
    PASS=$((PASS + 1))
  fi
}

image "${TMP}/good" amd64 amd64 "${AMD}"
image "${TMP}/good" arm64 arm64 "${ARM}"
image "${TMP}/swapped" amd64 arm64 "${ARM}"
image "${TMP}/swapped" arm64 amd64 "${AMD}"
image "${TMP}/half" amd64 amd64 "${AMD}"
readback "${AMD}" "${ARM}"

SOURCES="${IMAGE}@${AMD} ${IMAGE}@${ARM}"
CREATE="docker buildx imagetools create"

run "${TMP}/good" true
expect "newest release: both tags, from the two digests" ok \
  "${CREATE} -t ${IMAGE}:2026.8.1 -t ${IMAGE}:latest ${SOURCES}" ""
run "${TMP}/good" false
expect "older release: :latest is left alone" ok \
  "${CREATE} -t ${IMAGE}:2026.8.1 ${SOURCES}" ":latest"
run "${TMP}/half" true
expect "one image missing: nothing is pushed or tagged" fails "" "skopeo copy"
run "${TMP}/swapped" true
expect "images swapped: nothing is pushed or tagged" fails "" "skopeo copy"
run "${TMP}/good" true arm64 2
expect "a push that fails twice is retried" ok \
  "${CREATE} -t ${IMAGE}:2026.8.1 -t ${IMAGE}:latest ${SOURCES}" ""
run "${TMP}/good" true arm64 3
expect "a push that keeps failing: no tag moves" fails "" "${CREATE}"
readback "${AMD}" "${AMD}"
run "${TMP}/good" true
expect "a tag that reads back wrong fails the run" fails "" ""

echo "publish-image: ${PASS} passed, ${FAIL} failed"
[[ ${FAIL} -eq 0 ]]
