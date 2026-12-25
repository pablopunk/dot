#!/usr/bin/env bash
# Tests for keeping repos inside dotfiles in sync across machines (the git hooks), run
# against the compiled binary. Two clones, a and b, of one origin play the two machines;
# "plugin" is the upstream of the nested repos they install under themes/.
#
# Usage: tests/git-sync.sh [path/to/dot]   (default: dist/dot)
set -u

DOT=$(cd "$(dirname "${1:-dist/dot}")" && pwd)/$(basename "${1:-dist/dot}")
[ -x "$DOT" ] || { echo "git-sync: no binary at $DOT (run make build)" >&2; exit 2; }
only=${2:-}

TOP=$(cd "$(mktemp -d "${TMPDIR:-/tmp}/dot-sync.XXXXXX")" && pwd -P)
trap 'rm -rf "$TOP"' EXIT

passed=0
failed=0
n=0

fail() {
  echo "  FAIL [$current]: $*" >&2
  case_failed=1
}

# Runs git, failing the case (with git's output) when it fails. Prints stdout.
g() {
  local dir=$1
  shift
  local out
  if ! out=$(git -C "$dir" "$@" 2>"$TOP/git-err"); then
    fail "git $*: $out $(cat "$TOP/git-err")"
  fi
  printf '%s' "$out"
}

# Runs a command in a directory, keeping its status, stdout and stderr.
run_in() {
  local dir=$1
  shift
  (cd "$dir" && "$@") >"$TOP/out" 2>"$TOP/err" </dev/null
  code=$?
  out=$(cat "$TOP/out")
  err=$(cat "$TOP/err")
}

dot_in() { run_in "$1" "$DOT" "${@:2}"; }
submodules() { git -C "$1" ls-files --stage | grep '^160000' | cut -f2 | paste -sd, -; }
install() { g "$1" clone -q https://user:secret@example.test/plugin.git "themes/$2" >/dev/null; }
commit() { g "$1" add -A; g "$1" commit -q --allow-empty -m x; }
publish() { commit "$1"; g "$1" push -q origin HEAD; }
content() { cat "$1" 2>/dev/null; }

expect_eq() { [ "$1" = "$2" ] || fail "${3:-value}: got '$1', wanted '$2'"; }
expect_has() { case $1 in *"$2"*) ;; *) fail "${3:-output} lacks '$2': $1" ;; esac; }
expect_lacks() { case $1 in *"$2"*) fail "${3:-output} has '$2': $1" ;; esac; }
count_entries() { find "$1" -mindepth 1 -maxdepth 1 2>/dev/null | wc -l | tr -d ' '; }

setup() {
  n=$((n + 1))
  root="$TOP/$n"
  a="$root/a"
  b="$root/b"
  mkdir -p "$root/home"
  export HOME="$root/home" GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL="$root/gitconfig"
  export GIT_CONFIG_COUNT=6
  export GIT_CONFIG_KEY_0=protocol.file.allow GIT_CONFIG_VALUE_0=always
  export GIT_CONFIG_KEY_1=user.name GIT_CONFIG_VALUE_1=test
  export GIT_CONFIG_KEY_2=user.email GIT_CONFIG_VALUE_2=test@example.com
  export GIT_CONFIG_KEY_3=init.defaultBranch GIT_CONFIG_VALUE_3=main
  export GIT_CONFIG_KEY_4="url.$root/plugin.insteadOf" GIT_CONFIG_VALUE_4=https://example.test/plugin.git
  export GIT_CONFIG_KEY_5="url.$root/plugin/.insteadOf" GIT_CONFIG_VALUE_5=https://user:secret@example.test/plugin.git
  unset GIT_COMMON_DIR GIT_DIR GIT_WORK_TREE

  git init -q "$root/plugin"
  echo -n 1 >"$root/plugin/v"
  g "$root/plugin" add .
  g "$root/plugin" commit -qm 1
  echo -n 2 >"$root/plugin/v"
  g "$root/plugin" commit -qam 2

  git init -q --bare "$root/origin.git"
  git clone -q "$root/origin.git" "$a" 2>/dev/null
  mkdir "$a/themes"
  echo -n plain >"$a/themes/plain"
  printf '[themes]\nlink."themes" = "~/themes"\n' >"$a/dot.toml"
  g "$a" add .
  g "$a" commit -qm init
}

# Both machines set up and in sync, with the given repos.
sync() {
  local name
  for name in "$@"; do install "$a" "$name"; done
  dot_in "$a" -l themes
  commit "$a"
  g "$a" push -q origin HEAD
  git clone -q "$root/origin.git" "$b" 2>/dev/null
  dot_in "$b" -l themes
}

# Adds a commit to the published plugin (made by the given function) and moves a's copy to it.
bump() {
  "$1" "$root/plugin"
  g "$root/plugin" add -A -f
  g "$root/plugin" commit -qm bump
  g "$a/themes/one" pull -q
  publish "$a"
}

case_() {
  current=$1
  if [ -n "$only" ] && [[ $current != *"$only"* ]]; then return; fi
  case_failed=0
  setup
  "$2"
  if [ "$case_failed" = 0 ]; then
    passed=$((passed + 1))
    echo "ok   $current"
  else
    failed=$((failed + 1))
    echo "FAIL $current"
  fi
}

t_dry_run() {
  install "$a" one
  dot_in "$a" --dry-run -l themes
  [ ! -e "$a/.git/hooks/pre-commit" ] || fail "dry run installed hooks"
}

t_first_repo_on_pull() {
  sync
  install "$a" one
  publish "$a"
  g "$b" pull -q
  expect_eq "$(content "$b/themes/one/v")" 2
}

t_no_token_in_query() {
  install "$a" one
  g "$a/themes/one" remote set-url origin "https://example.test/plugin.git?access_token=SECRET"
  dot_in "$a" -l themes
  commit "$a"
  expect_eq "$(git -C "$a" grep SECRET HEAD)" ""
}

t_unpushed_stays() {
  sync one
  local theme="$b/themes/one" head
  echo -n mine >"$theme/local"
  g "$theme" add .
  g "$theme" commit -qm local
  head=$(g "$theme" rev-parse HEAD)
  g "$a/themes/one" checkout -q HEAD~1
  publish "$a"
  run_in "$b" git pull
  expect_eq "$code" 0 "pull status"
  expect_has "$err" "haven't pushed"
  expect_eq "$(g "$theme" rev-parse HEAD)" "$head"
}

t_commits_only_staged() {
  sync one
  local file="$a/.gitmodules" theme="$a/themes/with space" staged
  echo "# unstaged" >>"$file"
  install "$a" "with space"
  g "$a" add "themes/with space"
  staged=$(g "$theme" rev-parse HEAD)
  g "$theme" checkout -q HEAD~1
  g "$a" commit -qm x
  expect_eq "$(g "$a" rev-parse "HEAD:themes/with space")" "$staged"
  expect_has "$(g "$a" show HEAD:.gitmodules)" "themes/with space"
  expect_lacks "$(g "$a" show HEAD:.gitmodules)" "# unstaged"
  expect_has "$(content "$file")" "# unstaged"
  expect_has "$(content "$file")" "themes/with space"
}

t_removed_repo_kept() {
  sync one
  local local_="$b/themes/one" head kept
  echo -n mine >"$local_/local"
  g "$local_" add .
  g "$local_" commit -qm local
  head=$(g "$local_" rev-parse HEAD)
  rm -rf "$a/themes/one"
  publish "$a"
  g "$b" pull -q
  kept=$(find "$b/.git/removed-submodules" -mindepth 2 -maxdepth 2 -name one | head -1)
  [ -n "$kept" ] || { fail "nothing kept"; return; }
  expect_eq "$(g "$kept" rev-parse HEAD)" "$head"
  expect_eq "$(g "$kept" status --porcelain)" ""

  rm -rf "$a/.git/modules"
  install "$a" one
  publish "$a"
  g "$b" pull -q
  expect_eq "$(content "$b/themes/one/v")" 2
  expect_eq "$(g "$kept" rev-parse HEAD)" "$head"
}

conflict_case() {
  local mode=$1
  sync one
  echo -n "from a" >"$a/themes/plain"
  rm -rf "$a/themes/one"
  install "$a" two
  publish "$a"
  echo -n "from b" >"$b/themes/plain"
  g "$b" commit -qam b
  run_in "$b" git pull "$mode"
  [ "$code" != 0 ] || fail "pull did not conflict"
  echo -n resolved >"$b/themes/plain"
  g "$b" add themes/plain
  if [ "$mode" = --rebase ]; then
    g "$b" -c core.editor=true rebase --continue >/dev/null
  else
    g "$b" commit -qm merge
  fi
  expect_eq "$(submodules "$b")" "themes/two"
  expect_eq "$(content "$b/themes/two/v")" 2
  [ ! -e "$b/themes/one" ] || fail "themes/one still there"
  expect_eq "$(g "$b" status --porcelain)" ""
}
t_conflict_merge() { conflict_case --no-rebase; }
t_conflict_rebase() { conflict_case --rebase; }

ignore_file() { echo -n ignored >"$1/.gitignore"; }
upstream_ignored() { echo -n upstream >"$1/ignored"; }
upstream_v() { echo -n upstream >"$1/v"; }
t_no_overwrite() {
  ignore_file "$root/plugin"
  g "$root/plugin" add .
  g "$root/plugin" commit -qm ignore
  sync one
  local theme="$b/themes/one" head
  head=$(g "$theme" rev-parse HEAD)
  echo -n mine >"$theme/ignored"
  bump upstream_ignored
  run_in "$b" git pull
  expect_has "$err" "couldn't sync themes/one"
  expect_eq "$(content "$theme/ignored")" mine
  expect_eq "$(g "$theme" rev-parse HEAD)" "$head"

  rm "$theme/ignored"
  echo -n mine >"$theme/v"
  bump upstream_v
  run_in "$b" git pull
  expect_eq "$(content "$theme/v")" mine
}

nested_bump() {
  local dir=$1 sha
  g "$dir/free" pull -q
  g "$dir/busy" pull -q
  g "$dir" rm -qf gone
  # A broken one must not stop the ones after it.
  sha=$(g "$root/child" rev-parse HEAD)
  g "$dir" config -f .gitmodules submodule.aaa.path aaa
  g "$dir" config -f .gitmodules submodule.aaa.url "$root/missing"
  g "$dir" update-index --add --cacheinfo "160000,$sha,aaa"
  mkdir "$dir/aaa"
}
t_nested() {
  local child="$root/child" plugin="$root/plugin" busy
  git init -q "$child"
  echo -n 1 >"$child/c"
  g "$child" add .
  g "$child" commit -qm 1
  g "$plugin" submodule add -q "$child" free
  g "$plugin" submodule add -q "$child" busy
  g "$plugin" commit -qm children
  g "$plugin" submodule add -q "$child" gone
  g "$plugin" commit -qm gone
  sync one
  # Must not let git move nested repos on its own.
  g "$b/themes/one" config submodule.recurse true
  busy="$b/themes/one/busy"
  echo -n mine >"$busy/local"
  g "$busy" add .
  g "$busy" commit -qm local
  echo -n 2 >"$child/c"
  g "$child" commit -qam 2
  bump nested_bump
  run_in "$b" git pull
  expect_has "$err" "themes/one/busy has commits"
  expect_has "$err" "couldn't sync themes/one/aaa"
  [ ! -e "$b/themes/one/gone" ] || fail "gone still there"
  expect_eq "$(count_entries "$b/.git/removed-submodules")" 1 "removed repos"
  expect_eq "$(content "$b/themes/one/free/c")" 2
  expect_eq "$(content "$busy/local")" mine
}

v3() { echo -n 3 >"$1/v"; }
t_failed_fetch() {
  sync one
  local theme="$b/themes/one" head
  head=$(g "$theme" rev-parse HEAD)
  g "$theme" remote set-url origin "$root/missing"
  bump v3
  run_in "$b" git pull
  expect_has "$err" "couldn't sync themes/one"
  expect_has "$err" "$root/missing"
  expect_eq "$(g "$theme" rev-parse HEAD)" "$head"

  # Still broken: keeps it for later. Fixed: the next dot run catches up.
  dot_in "$b" -l themes
  expect_has "$err" "couldn't sync themes/one"
  g "$theme" remote set-url origin "$root/plugin"
  dot_in "$b" -l themes
  expect_eq "$(content "$theme/v")" 3
  expect_eq "$(g "$b" status --porcelain)" ""
  # Nothing left to retry, so later local changes are left alone.
  g "$theme" checkout -q HEAD~1
  dot_in "$b" -l themes
  expect_eq "$(content "$theme/v")" 2
}

t_newer_replaces_failed() {
  sync one
  local theme="$b/themes/one" plugin="$root/plugin"
  # Upstream rewrote its history, so the commit we're on is in no remote branch.
  g "$theme" remote set-url origin "$root/missing"
  g "$plugin" commit -q --amend -m rewritten
  g "$a/themes/one" fetch -q
  g "$a/themes/one" reset -q --hard origin/HEAD
  publish "$a"
  run_in "$b" git pull -q

  g "$theme" remote set-url origin "$plugin"
  g "$theme" fetch -q
  bump v3
  g "$b" pull -q
  expect_eq "$(content "$theme/v")" 3
  [ ! -e "$b/.git/dot-pending-repos.json" ] || fail "pending file left behind"
}

t_retry_keeps_work() {
  sync one
  local theme="$b/themes/one" head
  g "$theme" remote set-url origin "$root/missing"
  bump v3
  run_in "$b" git pull -q
  g "$theme" remote set-url origin "$root/plugin"
  g "$theme" commit -q --allow-empty -m local
  head=$(g "$theme" rev-parse HEAD)
  dot_in "$b" -l themes
  expect_has "$err" "haven't pushed"
  expect_eq "$(g "$theme" rev-parse HEAD)" "$head"
}

t_worktrees() {
  sync one
  local worktree="$root/worktree"
  g "$b/themes/one" worktree add -q -b local "$worktree"
  rm -rf "$a/themes/one"
  publish "$a"
  g "$b" pull -q
  [ ! -e "$b/themes/one" ] || fail "themes/one still there"
  expect_eq "$(g "$worktree" status --porcelain)" ""
  expect_eq "$(g "$worktree" branch --show-current)" local
}

t_amend_merge() {
  sync one
  local theme="$a/themes/one" head
  g "$a" checkout -qb side
  g "$theme" checkout -q HEAD~1
  commit "$a"
  g "$a" checkout -q -
  g "$a" merge -q --no-ff -m merge side
  g "$theme" checkout -q origin/HEAD
  head=$(g "$theme" rev-parse HEAD)
  g "$a" commit -q --amend -m renamed
  expect_eq "$(g "$theme" rev-parse HEAD)" "$head"
}

t_broken_gitmodules() {
  sync
  echo -n "[unterminated" >"$a/.gitmodules"
  g "$a" add .gitmodules
  install "$a" one
  run_in "$a" git commit -m x
  expect_eq "$code" 0 "commit status"
  expect_has "$err" "couldn't save themes/one"
  expect_lacks "$err" "saved themes/one"
  expect_eq "$(submodules "$a")" ""
}

t_rebase_unknown() {
  sync one
  g "$a/themes/one" checkout -q HEAD~1
  publish "$a"
  commit "$b"
  g "$b" config core.logAllRefUpdates false
  g "$b" reflog drop "$(g "$b" symbolic-ref HEAD)"
  g "$b" fetch -q
  run_in "$b" git rebase --exec "git reset --soft HEAD" origin/HEAD
  expect_has "$err" "couldn't tell what changed"
}

t_no_orig_head() {
  sync
  install "$a" one
  publish "$a"
  commit "$b"
  g "$b" fetch -q
  g "$b" rebase -q --exec "git reset --soft HEAD" origin/HEAD >/dev/null
  expect_eq "$(content "$b/themes/one/v")" 2
}

t_git_env() {
  install "$a" one
  dot_in "$a" -l themes
  GIT_COMMON_DIR="$a/.git" g "$a" commit -q --allow-empty -m x
  expect_has "$(content "$a/.gitmodules")" "https://example.test/plugin.git"
}

t_dot_gone() {
  install "$a" one
  dot_in "$a" -l themes
  local hook="$a/.git/hooks/pre-commit" text
  text=$(cat "$hook")
  printf '%s\n' "${text//"$DOT"//nonexistent/dot}" >"$hook"
  run_in "$a" git commit --allow-empty -m x
  expect_eq "$code" 0 "commit status"
  expect_has "$err" "dot has moved"
}

t_sync_machines() {
  install "$a" one
  dot_in "$a" -l themes
  expect_eq "$code" 0 "dot status"
  install "$a" two
  g "$a" add -A
  g "$a" commit -qm themes
  expect_eq "$(submodules "$a")" "themes/one,themes/two"
  expect_has "$(content "$a/.gitmodules")" "url = https://example.test/plugin.git"
  expect_lacks "$(content "$a/.gitmodules")" "secret"
  expect_eq "$(g "$a" status --porcelain)" ""
  g "$a" push -q origin HEAD

  # The other machine only runs dot.
  git clone -q "$root/origin.git" "$b" 2>/dev/null
  dot_in "$b" -l themes
  expect_eq "$code" 0 "dot status"
  expect_eq "$err" "" "dot stderr"
  expect_eq "$(content "$b/themes/one/v")" 2

  install "$a" three
  g "$a/themes/one" checkout -q HEAD~1
  rm -rf "$a/themes/two"
  g "$a" commit -qam change
  expect_eq "$(submodules "$a")" "themes/one,themes/three"
  g "$a" push -q origin HEAD

  g "$b" pull -q
  expect_eq "$(content "$b/themes/one/v")" 1
  expect_eq "$(content "$b/themes/three/v")" 2
  [ ! -e "$b/themes/two" ] || fail "themes/two still there"
  expect_eq "$(count_entries "$b/.git/removed-submodules")" 1 "removed repos"

  g "$b" commit -q --allow-empty -m later
  expect_eq "$(submodules "$b")" "themes/one,themes/three"
  expect_eq "$(g "$b" status --porcelain)" ""
}

t_pull_rebase_local() {
  install "$a" one
  dot_in "$a" -l themes
  g "$a" commit -qm one --allow-empty
  g "$a" push -q origin HEAD
  git clone -q "$root/origin.git" "$b" 2>/dev/null
  dot_in "$b" -l themes
  install "$a" two
  g "$a" commit -qm two --allow-empty
  g "$a" push -q origin HEAD
  g "$b" commit -q --allow-empty -m local
  g "$b" pull -q --rebase
  expect_eq "$(content "$b/themes/two/v")" 2
}

t_unpushed_tag() {
  install "$a" one
  dot_in "$a" -l themes
  local theme="$a/themes/one"
  g "$theme" commit -q --allow-empty -m local
  g "$theme" tag v-local
  run_in "$a" git commit --allow-empty -m x
  expect_has "$err" "saved themes/one"
  expect_has "$err" "unpushed commits"
}

t_no_remote() {
  install "$a" one
  dot_in "$a" -l themes
  g "$a/themes/one" remote remove origin
  run_in "$a" git commit --allow-empty -m x
  expect_eq "$code" 0 "commit status"
  expect_has "$err" "no origin URL"
  expect_eq "$(submodules "$a")" ""
}

t_user_hooks() {
  install "$a" one
  local hook="$a/.git/hooks/pre-commit"
  mkdir -p "$a/.git/hooks"
  printf '#!/bin/sh\necho mine\n' >"$hook"
  chmod 755 "$hook"
  dot_in "$a" -l themes
  expect_eq "$code" 0 "dot status"
  expect_has "$err" "leaving it alone"
  expect_has "$(content "$hook")" "echo mine"

  # Only turns off git's own fetch when dot's hooks replace it.
  expect_eq "$(g "$a" config --get fetch.recurseSubmodules)" false
  g "$a" config --unset fetch.recurseSubmodules
  printf '#!/bin/sh\n' >"$a/.git/hooks/post-merge"
  dot_in "$a" -l themes
  expect_eq "$(git -C "$a" config --get fetch.recurseSubmodules)" ""

  g "$a" config core.hooksPath custom
  dot_in "$a" -l themes
  expect_has "$err" "core.hooksPath is set"
  [ ! -e "$a/custom" ] || fail "created hooksPath"
}

case_ "does nothing on dry run" t_dry_run
case_ "a machine set up before the first repo gets it on pull" t_first_repo_on_pull
case_ "never publishes a token in the URL's query" t_no_token_in_query
case_ "a pull leaves a repo with unpushed commits where it is" t_unpushed_stays
case_ "commits only what the user staged, plus the new repo" t_commits_only_staged
case_ "a removed repo is kept as a working repo, and can be added again" t_removed_repo_kept
case_ "syncs after resolving conflicts in a pull --no-rebase" t_conflict_merge
case_ "syncs after resolving conflicts in a pull --rebase" t_conflict_rebase
case_ "a pull does not overwrite ignored files or uncommitted edits" t_no_overwrite
case_ "updates nested repos, except ones with unpushed commits" t_nested
case_ "explains a failed fetch and leaves the repo as it was" t_failed_fetch
case_ "catches up when a newer update replaces a failed one" t_newer_replaces_failed
case_ "a retry never moves a repo off work done since the failure" t_retry_keeps_work
case_ "worktrees of a removed repo keep working" t_worktrees
case_ "amending a merge does not move repos" t_amend_merge
case_ "does not claim to have saved a repo when .gitmodules is broken" t_broken_gitmodules
case_ "says so when it can't tell what a rebase changed" t_rebase_unknown
case_ "does not depend on ORIG_HEAD after a rebase" t_no_orig_head
case_ "reads the nested repo, not the outer one, whatever git's environment" t_git_env
case_ "hooks explain themselves and don't block git when dot is gone" t_dot_gone
case_ "syncs added, updated and removed repos between machines" t_sync_machines
case_ "works with pull --rebase when there are local commits" t_pull_rebase_local
case_ "warns about unpushed commits, even if a local tag has them" t_unpushed_tag
case_ "a repo without a usable remote is reported and does not block the commit" t_no_remote
case_ "keeps the user's own hooks and hooksPath" t_user_hooks

echo
echo "$passed passed, $failed failed"
[ "$failed" = 0 ]
