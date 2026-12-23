# Docker Publish Workflow Setup

This repository publishes container images with:
- workflow file: `.github/workflows/docker-publish.yml`
- image registry: `ghcr.io`
- tags pushed: the release tag, plus `latest` when that tag is the newest release

## Cut a Release (runbook)

Releases are cut by hand — merging to `master` publishes nothing. Tags are date-based and
**un-prefixed**: `YYYY.M.D` (e.g. `2026.6.20`), with `YYYY.M.D.N` for a second release on the
same day.

1. **Tag the release** from an up-to-date `master`. Pushing the tag starts nothing by itself.
   `scripts/next-release-tag.sh` prints the next free tag for today, so you never have to
   check which suffixes are taken:
   ```bash
   git fetch origin --tags
   TAG="$(scripts/next-release-tag.sh)"
   git tag "$TAG" origin/master    # tag the commit you want to ship
   git push origin "$TAG"
   ```
2. **Start the build** by hand: `Actions` → `Docker Build and Push` → `Run workflow` on
   `master`, with the tag in the `tag` input. Or:
   ```bash
   gh workflow run docker-publish.yml --repo companionintelligence/CI-OpenClaw --ref master -f tag="$TAG"
   ```
   It runs the full test suite while it builds the `amd64` and `arm64` images, then pushes
   `ghcr.io/companionintelligence/ci-openclaw:<TAG>` (plus `:latest` if `<TAG>` is the newest
   release tag), and publishes a GitHub Release. Wait for it to go green before step 3 (the
   marketplace must not point at an image that does not exist yet).
3. **Bump the marketplace** in `CI-Marketplace` so the appliance installs the new image:
   - `apps/ci-openclaw/config.json` → set `"version": "<TAG>"` (un-prefixed) and
     `"updated_at"` to the current time in **epoch milliseconds**
     (`echo "$(date +%s)000"`).
   - `apps/ci-openclaw/docker-compose.json` → set the `image:` tag to
     `ghcr.io/companionintelligence/ci-openclaw:<TAG>`.
   - Validate: `bun test && bun run scripts/audit-apps.ts` (expect `ERR=0` and no new
     `ci-openclaw` findings).
   - Open a PR against the marketplace default branch (`dev`) and merge it once the
     image from step 2 is published.
4. **Deploy the catalog.** After the PR lands on `dev`, fast-forward `main` to it and push:
   ```bash
   git push origin origin/dev:main
   ```
   That triggers `Deploy App Catalog` (ships every valid `config.json` to R2/D1, then
   `reconcile.js` prunes). CI-Hub picks up the new version on its next hourly pull of
   `/api/store`.

> The marketplace `version` and the image tag for **ci-openclaw** are both **un-prefixed**
> (`2026.6.20`) and must match exactly. (ci-hermes uses the `v`-prefixed form — see its
> own README-docker-publish.md.)

## Upstream OpenClaw bumps

`openclaw-release-pr.yml` runs daily, compares the `openclaw@` pin in the `Dockerfile` against
npm's `latest` dist-tag, and opens a PR when they differ. Merging that PR updates the pin;
it does **not** cut a release. Ship it with the runbook above when you want it out.

The pin is read by `scripts/openclaw-pin.sh` everywhere — workflows, docs, and the schema
gate. Do not re-inline the grep: the pattern it replaced stopped at a hyphen, so a pin of
`2026.7.1-2` (upstream's own same-day patch form) read back as `2026.7.1`.

## What The Workflow Does

The workflow runs only when someone starts it (`workflow_dispatch`). It takes a `tag` input
naming an existing tag, and an optional `dry_run` that builds without pushing. The tag-push
trigger was removed; it is kept in a comment at the top of the workflow file.

| Job | What it does | Registry access |
| --- | --- | --- |
| `plan` | Resolves the tag to a commit, and reads the openclaw pin | none |
| `test` | Runs `ci.yml` on that commit | none |
| `build` | Builds that commit twice, side by side: `amd64` on an x64 runner, `arm64` on an ARM one | read |
| `publish` | Pushes both images, then points the tags at them | write |

`test` and `build` run at the same time. Nothing reaches the registry before the tests pass:
`build` cannot write to it and leaves its images as workflow artifacts (kept for a day), and
`publish` waits for the tests and both builds. This repository is public, so anyone signed in
to GitHub can download those artifacts, including the images of a run whose tests failed.

`publish` runs on an x64 machine for both images. Pushing to GHCR from an ARM runner kept
failing with "unknown blob" in CI-Server.

`scripts/publish-image.sh` does the pushing. It writes the tags last, from the two images'
digests, and then checks them:
- `${IMAGE_NAME}:${TAG}`
- `${IMAGE_NAME}:latest` — **only** when `${TAG}` is the newest release tag, so republishing
  an older tag cannot regress `latest`

It also creates or updates a published GitHub Release for `${TAG}`, and labels the image with
the bundled openclaw version (`io.companionintelligence.openclaw.version`).

The tests and both builds check out the one commit `plan` found behind the tag, so the tested
tree, the built tree, and the tagged commit are always the same.

The `:latest` rule lives in `scripts/newest-release-tag.sh` rather than inline in the
workflow, so it is covered by `npm test`. It accepts exactly the shape
`scripts/next-release-tag.sh` allocates and prints nothing when no release tag exists — a tag
that does not match publishes its own tag and leaves `:latest` alone.

Each build reuses layers from the last published image of its architecture, tagged
`<IMAGE_NAME>:buildcache-amd64` and `<IMAGE_NAME>:buildcache-arm64`. Those tags move on every
publish and are not releases; do not install from them. This covers every layer only while the
`Dockerfile` has a single stage. The Actions cache is not used: at about 2&nbsp;GB per
architecture, the layers would crowd out everything else in the repo's shared 10&nbsp;GB quota.

## Required GitHub Settings

### 1) Repository Action Permissions

In GitHub repository settings:
- `Settings` -> `Actions` -> `General`
- Ensure actions are enabled.
- Under workflow permissions, allow write access to packages.

The workflow itself already requests these, for the `publish` job only:
- `contents: write`
- `packages: write`

### 2) Repository Variables

Set these in:
- `Settings` -> `Secrets and variables` -> `Actions` -> `Variables`

Optional variables:
- `IMAGE_NAME`
  - Default: `ghcr.io/${{ github.repository }}`
  - Recommended value: `ghcr.io/companionintelligence/ci-openclaw`

### 3) Repository Secrets

No custom secret is required for same-repo GHCR publishing — the workflow uses the default
`GITHUB_TOKEN` for `docker login ghcr.io`.

`openclaw-release-pr.yml` uses `CI_HUB_SYNC_TOKEN` to open its bump PR, so that PR gets
PR-time CI (PRs opened with `GITHUB_TOKEN` do not trigger workflows).

## Quick Verification

Use a dry run against an existing tag — it exercises the test gate, tag resolution,
both builds and the handover of the images, without writing to the registry or touching a
Release. It skips the `publish` job, so it does not cover the push or the `:latest` decision;
`tests/publish-image.test.sh` and `tests/newest-release-tag.test.sh` do.

1. `Actions` -> `Docker Build and Push` -> `Run workflow`
2. `tag`: an existing older release (e.g. `2026.7.13`); `dry_run`: checked
3. Expect: `plan`, `test` and both `build` jobs green, and `publish` skipped.

Do **not** verify by publishing a throwaway tag: it puts a real image in the registry.

## Notes

- If this repository is moved/forked, set `IMAGE_NAME` explicitly.
- Known oddity: git tag `2026.7.1` exists but has no image. It was created by the old
  merge-tagger, whose publish run built the pre-merge branch tip and failed. Left in place
  rather than deleted; a date-based tag can never reuse that name.
- Known limitation: `:latest` is decided at the start of the `publish` job, from the tags that
  exist then. A release tagged and published while an older one is in that job can be overtaken
  by it, leaving `:latest` on the older of the two. Wait for one release to go green before
  starting the next.
- If `publish` fails, use "Re-run failed jobs" within a day, while the images still exist. After
  that, start the workflow again.
