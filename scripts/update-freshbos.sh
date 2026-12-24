#!/usr/bin/env bash
# Brings the latest Freshbos changes into your copy of the repository (for example the one the
# "Deploy to Cloudflare" button made) as one commit on the current branch. Push it, and Workers
# Builds deploys the update. The weekly "Update Freshbos" GitHub Action runs this for you and opens
# a pull request; run it by hand with `pnpm run update:freshbos`.
#
# Works whether or not your copy shares git history with the upstream repository:
#  - shared history (a fork or a clone): a normal merge;
#  - no shared history (the deploy button's copy): the upstream changes since the version you
#    started from are applied as a three-way patch, and the upstream commit is recorded in
#    .github/freshbos-upstream so the next update knows where it left off.
#
# Your own changes are kept. Exit codes: 0 updated or already up to date, 2 conflicts to resolve
# (the conflicting files have conflict markers; fix them, then `git add` and `git commit`), 1 error.
set -euo pipefail

# BOSBOOKS_UPSTREAM_URL and BOSBOOKS_UPSTREAM_BRANCH were FRESHBOS_* before the rename; both work.
UPSTREAM_URL="${BOSBOOKS_UPSTREAM_URL:-${FRESHBOS_UPSTREAM_URL:-https://github.com/wesbos/freshbos.git}}"
# Update to the latest release (the newest vX.Y.Z tag). BOSBOOKS_UPSTREAM_BRANCH=main follows every
# commit instead; with no releases yet, main is used.
REQUESTED_BRANCH="${BOSBOOKS_UPSTREAM_BRANCH:-${FRESHBOS_UPSTREAM_BRANCH:-}}"
if [ -n "$REQUESTED_BRANCH" ]; then
  UPSTREAM_BRANCH="$REQUESTED_BRANCH"
else
  LATEST_TAG=$(git ls-remote --tags --refs "$UPSTREAM_URL" 'v*' 2>/dev/null | sed 's#.*refs/tags/##' | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' | sort -V | tail -n 1 || true)
  UPSTREAM_BRANCH="${LATEST_TAG:-main}"
fi
STATE_FILE=".github/freshbos-upstream"

cd "$(git rev-parse --show-toplevel)"

if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  echo "Commit or stash your changes first." >&2
  exit 1
fi

git fetch --quiet "$UPSTREAM_URL" "$UPSTREAM_BRANCH"
UPSTREAM=$(git rev-parse FETCH_HEAD^{commit})
SHORT=$(git rev-parse --short "$UPSTREAM")
case "$UPSTREAM_BRANCH" in v*) SHORT="$UPSTREAM_BRANCH" ;; esac

if git merge-base --is-ancestor "$UPSTREAM" HEAD 2>/dev/null; then
  echo "Already up to date with Freshbos $SHORT."
  exit 0
fi

BASE=""
if [ -f "$STATE_FILE" ]; then
  BASE=$(tr -d '[:space:]' < "$STATE_FILE")
elif ! git merge-base HEAD "$UPSTREAM" > /dev/null 2>&1; then
  # No shared history and no record yet: start from the last upstream commit made before this
  # repository's first commit, the version the copy was made from.
  FIRST=$(git rev-list --max-parents=0 HEAD | tail -n 1)
  BASE=$(git rev-list -1 --before="$(git show -s --format=%cI "$FIRST")" "$UPSTREAM")
  if [ -z "$BASE" ]; then
    echo "Could not work out which Freshbos version this copy started from." >&2
    echo "Write that upstream commit to $STATE_FILE and run this again." >&2
    exit 1
  fi
fi

if [ -z "$BASE" ]; then
  # Shared history: always create a merge commit so HEAD carries the update subject.
  if git merge --no-ff --no-edit -m "Update Freshbos to $SHORT" "$UPSTREAM"; then
    echo "Updated to Freshbos $SHORT."
    exit 0
  fi
  # Failing without conflicts (an untracked file in the way, say) is an error, not a conflict.
  CONFLICTS=$(git diff --name-only --diff-filter=U)
  if [ -z "$CONFLICTS" ]; then
    echo "Could not merge Freshbos $SHORT." >&2
    exit 1
  fi
  echo "The update conflicts with your changes in:" >&2
  printf '%s\n' "$CONFLICTS" >&2
  exit 2
fi

if [ "$BASE" = "$UPSTREAM" ]; then
  echo "Already up to date with Freshbos $SHORT."
  exit 0
fi

echo "Applying Freshbos changes $(git rev-parse --short "$BASE")..$SHORT"
PATCH=$(mktemp)
trap 'rm -f "$PATCH"' EXIT
if ! git diff --binary "$BASE" "$UPSTREAM" -- . ":(exclude)$STATE_FILE" > "$PATCH"; then
  echo "Could not compute Freshbos changes." >&2
  exit 1
fi
STATUS=0
if [ -s "$PATCH" ]; then
  git apply --3way --index --whitespace=nowarn "$PATCH" || STATUS=$?
fi
if [ "$STATUS" -ne 0 ]; then
  CONFLICTS=$(git diff --name-only --diff-filter=U)
  if [ -z "$CONFLICTS" ]; then
    echo "Could not apply Freshbos changes." >&2
    exit 1
  fi
  mkdir -p "$(dirname "$STATE_FILE")"
  echo "$UPSTREAM" > "$STATE_FILE"
  git add "$STATE_FILE"
  echo "The update conflicts with your changes in:" >&2
  printf '%s\n' "$CONFLICTS" >&2
  exit 2
fi
mkdir -p "$(dirname "$STATE_FILE")"
echo "$UPSTREAM" > "$STATE_FILE"
git add "$STATE_FILE"

git commit --quiet -m "Update Freshbos to $SHORT"
echo "Updated to Freshbos $SHORT."
