#!/usr/bin/env bash
set -Eeuo pipefail

# Historical filename retained so the documented bootstrap command stays stable.
# This imports a verified source snapshot, not a Git subtree.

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
command -v tar >/dev/null 2>&1 || fail "tar is required."
command -v mktemp >/dev/null 2>&1 || fail "mktemp is required."

root="$(git rev-parse --show-toplevel 2>/dev/null)" || fail "Run this script from inside a House Git checkout."
cd "$root"

branch="$(git symbolic-ref --quiet --short HEAD 2>/dev/null || true)"
[[ -n "$branch" ]] || fail "Detached HEAD is not supported."
[[ "$branch" == "$EXPECTED_BRANCH" ]] || fail "Expected branch '$EXPECTED_BRANCH'; current branch is '$branch'."
[[ -z "$(git status --porcelain)" ]] || fail "The worktree must be clean before importing upstream."
[[ ! -e "$PREFIX" ]] || fail "'$PREFIX' already exists; refusing to overwrite it."

# The failed subtree helper may have left this exact remote behind. Remove only
# that known URL; never alter a remote that points somewhere else.
if git remote get-url "$REMOTE_NAME" >/dev/null 2>&1; then
  configured_url="$(git remote get-url "$REMOTE_NAME")"
  [[ "$configured_url" == "$REMOTE_URL" ]] || fail "Remote '$REMOTE_NAME' points to '$configured_url'; inspect it manually."
  git remote remove "$REMOTE_NAME"
fi

tmp_dir="$(mktemp -d "${TMPDIR:-/tmp}/house-ollama-import.XXXXXX")"
trap 'rm -rf "$tmp_dir"' EXIT
clone_dir="$tmp_dir/ollama"
source_dir="$tmp_dir/source"

printf 'Fetching Ollama %s into a temporary upstream clone...\n' "$UPSTREAM_TAG"
git clone --depth 1 --branch "$UPSTREAM_TAG" --single-branch "$REMOTE_URL" "$clone_dir"

tag_commit="$(git -C "$clone_dir" rev-parse "refs/tags/$UPSTREAM_TAG^{commit}")"
[[ "$tag_commit" == "$EXPECTED_COMMIT" ]] || fail "Tag '$UPSTREAM_TAG' resolved to '$tag_commit'; expected '$EXPECTED_COMMIT'. Refusing an unreviewed source revision."

printf 'Verified %s at %s. Exporting its source tree...\n' "$UPSTREAM_TAG" "$tag_commit"
mkdir -p "$source_dir"
git -C "$clone_dir" archive --format=tar "$tag_commit" | tar -xf - -C "$source_dir"

[[ -f "$source_dir/LICENSE" ]] || fail "The exported source is missing its LICENSE file."
[[ -f "$source_dir/LLAMA_CPP_VERSION" ]] || fail "The exported source is missing LLAMA_CPP_VERSION."
[[ "$(tr -d '\r\n' < "$source_dir/LLAMA_CPP_VERSION")" == "b13085" ]] || fail "Ollama's llama.cpp pin does not match the reviewed lock file."

mkdir -p "$(dirname "$PREFIX")"
mv "$source_dir" "$PREFIX"
git add -- "$PREFIX"
git commit -m "Vendor Ollama $UPSTREAM_TAG source snapshot"

printf '\nImported Ollama %s into %s.\n' "$UPSTREAM_TAG" "$PREFIX"
printf 'Upstream commit: %s\n' "$tag_commit"
printf 'House commit:    %s\n' "$(git rev-parse HEAD)"
printf 'Import format:   source snapshot (no upstream Git history imported)\n'
printf 'The House runtime, database, and model store were not changed by this script.\n'
printf 'Next: build the untouched upstream daemon from %s and record the exact local toolchain.\n' "$PREFIX"
