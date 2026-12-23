#!/usr/bin/env bash
# Push the two images docker-publish.yml built, then point the release tags at the pair.
#
#   IMAGE_NAME=ghcr.io/owner/name TAG=2026.8.1 PUSH_LATEST=true \
#     scripts/publish-image.sh <images-dir>
#
# <images-dir> holds one OCI layout per architecture: image-amd64/ and image-arm64/.
#
# The order is the point:
#   1. Check both images are here and are what they claim to be.
#   2. Push both. Each goes under :buildcache-<arch>, which is also where the next
#      build looks for reusable layers.
#   3. Write :<TAG> (and :latest) from the two digests. Not from the :buildcache-<arch>
#      tags: another release may have moved those in the meantime.
#   4. Read every tag back and check it names exactly those two digests.
# So a failure before step 3 leaves every release tag where it was.
#
# Needs skopeo, jq and docker buildx, all on GitHub's Ubuntu runners, and a registry login.
set -euo pipefail

IMAGE_NAME="${IMAGE_NAME:?IMAGE_NAME is required}"
TAG="${TAG:?TAG is required}"
PUSH_LATEST="${PUSH_LATEST:-false}"
IMAGES_DIR="${1:?usage: publish-image.sh <images-dir>}"
RETRY_DELAY="${RETRY_DELAY:-30}"
ARCHES=(amd64 arm64)

# Where `docker login` leaves its credentials. skopeo looks in other places first.
export REGISTRY_AUTH_FILE="${DOCKER_CONFIG:-${HOME}/.docker}/config.json"

fail() {
  echo "::error::$*" >&2
  exit 1
}

# GHCR fails a call now and then for reasons on its side. Repeating these is safe:
# layers already there are skipped and a tag ends up on the same digest.
retry() {
  local attempt
  for attempt in 1 2 3; do
    if "$@"; then return 0; fi
    if [[ ${attempt} -lt 3 ]]; then
      echo "attempt ${attempt} of 3 failed, trying again in $((RETRY_DELAY * attempt))s" >&2
      sleep "$((RETRY_DELAY * attempt))"
    fi
  done
  return 1
}

# ── 1. Check ────────────────────────────────────────────────────────────
digests=()
for arch in "${ARCHES[@]}"; do
  layout="${IMAGES_DIR}/image-${arch}"
  [[ -f "${layout}/index.json" ]] || fail "no ${arch} image in ${layout}"
  digest="$(jq -r '.manifests | if length == 1 then .[0].digest else empty end' "${layout}/index.json")"
  [[ "${digest}" =~ ^sha256:[0-9a-f]{64}$ ]] || fail "${layout} does not hold exactly one image"
  platform="$(skopeo inspect --config "oci:${layout}" | jq -r '"\(.os)/\(.architecture)"')"
  [[ "${platform}" == "linux/${arch}" ]] || fail "${layout} holds a ${platform} image, not linux/${arch}"
  digests+=("${digest}")
done

# ── 2. Push ─────────────────────────────────────────────────────────────
sources=()
for i in "${!ARCHES[@]}"; do
  arch="${ARCHES[$i]}"
  echo "Pushing linux/${arch} ${digests[$i]}"
  # --preserve-digests: fail rather than rewrite the image into a different one.
  retry skopeo copy --preserve-digests \
    "oci:${IMAGES_DIR}/image-${arch}" "docker://${IMAGE_NAME}:buildcache-${arch}" \
    || fail "could not push the ${arch} image; no release tag was touched"
  sources+=("${IMAGE_NAME}@${digests[$i]}")
done

# ── 3. Tag ──────────────────────────────────────────────────────────────
tags=("${IMAGE_NAME}:${TAG}")
if [[ "${PUSH_LATEST}" == "true" ]]; then tags+=("${IMAGE_NAME}:latest"); fi

tag_args=()
for ref in "${tags[@]}"; do tag_args+=(-t "${ref}"); done
retry docker buildx imagetools create "${tag_args[@]}" "${sources[@]}" \
  || fail "could not write ${tags[*]}"

# ── 4. Verify ───────────────────────────────────────────────────────────
want="$(for i in "${!ARCHES[@]}"; do echo "linux/${ARCHES[$i]} ${digests[$i]}"; done | sort)"
for ref in "${tags[@]}"; do
  manifest="$(retry docker buildx imagetools inspect --raw "${ref}")" || fail "could not read ${ref} back"
  got="$(jq -r '.manifests[]? | "\(.platform.os)/\(.platform.architecture) \(.digest)"' <<<"${manifest}" | sort)"
  [[ "${got}" == "${want}" ]] || fail "${ref} does not name the two images just pushed. Got: ${got:-nothing}"
  echo "${ref} -> ${got//$'\n'/, }"
done
