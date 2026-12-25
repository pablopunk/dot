#!/usr/bin/env bash
# Tests for cloning the submodules a component links before linking it, run against the
# compiled binary.
#
# Usage: tests/submodules.sh [path/to/dot]   (default: dist/dot)
set -u

DOT=$(cd "$(dirname "${1:-dist/dot}")" && pwd)/$(basename "${1:-dist/dot}")
[ -x "$DOT" ] || { echo "submodules: no binary at $DOT (run make build)" >&2; exit 2; }

TOP=$(cd "$(mktemp -d "${TMPDIR:-/tmp}/dot-submodules.XXXXXX")" && pwd -P)
trap 'rm -rf "$TOP"' EXIT

passed=0
failed=0
n=0

fail() {
  echo "  FAIL [$current]: $*" >&2
  case_failed=1
}

g() {
  local dir=$1
  shift
  local out
  if ! out=$(git -C "$dir" "$@" 2>"$TOP/git-err"); then
    fail "git $*: $out $(cat "$TOP/git-err")"
  fi
  printf '%s' "$out"
}

dot() {
  (cd "$repo" && "$DOT" "$@") >"$TOP/out" 2>"$TOP/err" </dev/null
  code=$?
  out=$(cat "$TOP/out")
  err=$(cat "$TOP/err")
}

content() { cat "$1" 2>/dev/null; }
expect_eq() { [ "$1" = "$2" ] || fail "${3:-value}: got '$1', wanted '$2'"; }
expect_has() { case $1 in *"$2"*) ;; *) fail "${3:-output} lacks '$2': $1" ;; esac; }

# create_repo NAME FILE=CONTENT... [-- SUBPATH=URL...]
create_repo() {
  local dir="$root/$1" arg subs=0
  shift
  mkdir -p "$dir"
  git init -q "$dir"
  for arg in "$@"; do
    if [ "$arg" = -- ]; then subs=1; continue; fi
    if [ $subs = 0 ]; then
      mkdir -p "$(dirname "$dir/${arg%%=*}")"
      printf '%s' "${arg#*=}" >"$dir/${arg%%=*}"
    else
      g "$dir" submodule add -q "${arg#*=}" "${arg%%=*}"
    fi
  done
  g "$dir" add .
  g "$dir" commit -qm init
}

setup() {
  n=$((n + 1))
  root="$TOP/$n"
  home="$root/home"
  repo="$root/dotfiles"
  mkdir -p "$home"
  export HOME="$home" GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL="$root/gitconfig"
  export GIT_CONFIG_COUNT=3
  export GIT_CONFIG_KEY_0=protocol.file.allow GIT_CONFIG_VALUE_0=always
  export GIT_CONFIG_KEY_1=user.name GIT_CONFIG_VALUE_1=test
  export GIT_CONFIG_KEY_2=user.email GIT_CONFIG_VALUE_2=test@example.com

  create_repo plugin "plugin.lua=-- plugin"
  create_repo nvim "init.lua=-- nvim" -- "pack/plugin=$root/plugin"
  create_repo other "other.txt=other"
  create_repo origin "dot.toml=
[whole]
link.\"config/nvim\" = \"~/.config/nvim\"
postlink = \"touch ~/postlinked\"

[inside]
link.\"config/nvim/init.lua\" = \"~/init.lua\"

[parent]
link.\"config\" = \"~/config\"

[nested]
link.\"config/nvim/pack/plugin/plugin.lua\" = \"~/plugin.lua\"

[plain]
link.\"zshrc\" = \"~/.zshrc\"
" "zshrc=# zsh" -- "config/nvim=$root/nvim" "unrelated=$root/other"
  git clone -q "$root/origin" "$repo" 2>/dev/null
}

case_() {
  current=$1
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

t_whole() {
  [ ! -e "$repo/config/nvim/init.lua" ] || fail "already cloned"
  dot -l whole
  expect_eq "$err" "" stderr
  expect_eq "$code" 0 status
  expect_has "$out" "cloned config/nvim"
  expect_eq "$(readlink "$home/.config/nvim")" "$repo/config/nvim"
  expect_eq "$(content "$home/.config/nvim/pack/plugin/plugin.lua")" "-- plugin"
  [ ! -e "$repo/unrelated/other.txt" ] || fail "cloned an unrelated submodule"
}

t_inside() {
  dot -i inside
  expect_eq "$code" 0 status
  expect_eq "$(content "$home/init.lua")" "-- nvim"
}

t_parent() {
  dot -l parent
  expect_eq "$code" 0 status
  expect_eq "$(content "$home/config/nvim/init.lua")" "-- nvim"
}

t_nested() {
  g "$repo" submodule update -q --init config/nvim
  local nvim="$repo/config/nvim" head
  g "$nvim" checkout -qb work
  g "$nvim" commit -q --allow-empty -m local
  printf '%s' "-- edited" >"$nvim/init.lua"
  head=$(g "$nvim" rev-parse HEAD)
  dot -l nested
  expect_eq "$code" 0 status
  expect_eq "$(content "$home/plugin.lua")" "-- plugin"
  expect_eq "$(g "$nvim" rev-parse HEAD)" "$head"
  expect_eq "$(g "$nvim" branch --show-current)" work
  expect_eq "$(content "$nvim/init.lua")" "-- edited"
}

t_plain() {
  dot -l plain
  expect_eq "$code" 0 status
  [ ! -e "$repo/config/nvim/init.lua" ] || fail "cloned a submodule it doesn't use"
}

t_dry_run() {
  dot --dry-run -l whole
  expect_eq "$code" 0 status
  expect_has "$out" "would clone submodule config/nvim"
  [ ! -e "$repo/config/nvim/init.lua" ] || fail "dry run cloned"
}

t_failed_clone() {
  rm -rf "$root/nvim"
  mkdir -p "$home/.config/nvim"
  printf keep >"$home/.config/nvim/mine"
  dot -i whole
  expect_eq "$code" 1 status
  expect_has "$err" "failed to clone submodule config/nvim"
  expect_eq "$(content "$home/.config/nvim/mine")" keep
  [ ! -e "$home/postlinked" ] || fail "ran postlink"
}

t_no_git() {
  rm -rf "$repo/.git"
  dot -l plain
  expect_eq "$code" 0 status
  [ -e "$home/.zshrc" ] || fail "no link"
}

case_ "clones a submodule, including nested ones, before linking it" t_whole
case_ "clones for a link to a file inside a submodule, also on install" t_inside
case_ "clones submodules contained in a linked directory" t_parent
case_ "clones a missing nested submodule without moving its checked out parent" t_nested
case_ "does not clone submodules for components that do not use them" t_plain
case_ "dry run reports the clone without doing it" t_dry_run
case_ "a failed clone fails the component and leaves the destination alone" t_failed_clone
case_ "links normally outside a git repository" t_no_git

echo
echo "$passed passed, $failed failed"
[ "$failed" = 0 ]
