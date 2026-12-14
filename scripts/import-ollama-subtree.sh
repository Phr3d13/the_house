#!/usr/bin/env bash
set -Eeuo pipefail

readonly EXPECTED_BRANCH="work/house-inference-system"
readonly REMOTE_NAME="ollama-upstream"
readonly REMOTE_URL="https://github.com/ollama/ollama.git"
readonly UPSTREAM_TAG="v0.40.22"
readonly EXPECTED_COMMIT="e6d2dbc2842c67bbb5d5c3fa84139e7c226fe694"
readonly PREFIX="inference/daemon"

fail() {
  printf 'ERROR: %s\n' "$*" >&2
  exit 1
}

command -v git >/dev/null 2>&1 || fail "git is required."
subtree_help="$(git subtree -h 2>&1 || true)"
[[ "$subtree_help" == *"usage: git subtree"* ]] || fail "git subtree is required. Install/enable the git-subtree command and retry."

root="$(git rev-parse --show-toplevel 2>/dev/null)" || fail "Run this script from inside a House Git checkout."
cd "$root"

branch="$(git symbolic-ref --quiet --short HEAD 2>/dev/null || true)"
[[ -n "$branch" ]] || fail "Detached HEAD is not supported."
[[ "$branch" == "$EXPECTED_BRANCH" ]] || fail "Expected branch '$EXPECTED_BRANCH'; current branch is '$branch'."
[[ -z "$(git status --porcelain)" ]] || fail "The worktree must be clean before importing upstream."
[[ ! -e "$PREFIX" ]] || fail "'$PREFIX' already exists; refusing to overwrite it."

if git remote get-url "$REMOTE_NAME" >/dev/null 2>&1; then
  configured_url="$(git remote get-url "$REMOTE_NAME")"
  [[ "$configured_url" == "$REMOTE_URL" ]] || fail "Remote '$REMOTE_NAME' points to '$configured_url', not '$REMOTE_URL'."
else
  git remote add "$REMOTE_NAME" "$REMOTE_URL"
fi

if git rev-parse --verify --quiet "refs/tags/$UPSTREAM_TAG" >/dev/null; then
  tag_commit="$(git rev-parse "$UPSTREAM_TAG^{commit}")"
else
  git fetch --no-tags "$REMOTE_NAME" "refs/tags/$UPSTREAM_TAG:refs/tags/$UPSTREAM_TAG"
  tag_commit="$(git rev-parse "$UPSTREAM_TAG^{commit}")"
fi

[[ "$tag_commit" == "$EXPECTED_COMMIT" ]] || fail "Tag '$UPSTREAM_TAG' resolved to '$tag_commit'; expected '$EXPECTED_COMMIT'. Refusing an unreviewed source revision."

printf 'Importing Ollama %s (%s) into %s.\n' "$UPSTREAM_TAG" "$tag_commit" "$PREFIX"
printf 'This creates a Git subtree commit. It does not change the House runtime or model store.\n'
git subtree add --prefix="$PREFIX" "$REMOTE_NAME" "$UPSTREAM_TAG" --squash

printf '\nImported Ollama %s into %s.\n' "$UPSTREAM_TAG" "$PREFIX"
printf 'Next: build the untouched upstream daemon from that directory and record the exact local toolchain.\n'
