#!/usr/bin/env bash
# End-to-end tests for the compiled dot binary: config parsing, the install/link lifecycle,
# and the stdin/TTY contract (pipeline input, redirection, terminal fallback, headless runs).
#
# Usage: tests/e2e.sh [path/to/dot]   (default: dist/dot)
set -u

DOT=$(cd "$(dirname "${1:-dist/dot}")" && pwd)/$(basename "${1:-dist/dot}")
[ -x "$DOT" ] || { echo "e2e: no binary at $DOT (run make build)" >&2; exit 2; }

# Resolved, so paths compare equal on macOS, where /var is a link to /private/var.
ROOT=$(cd "$(mktemp -d "${TMPDIR:-/tmp}/dot-e2e.XXXXXX")" && pwd -P)
trap 'rm -rf "$ROOT"' EXIT
export LANG=C.UTF-8 TERM=xterm GIT_CONFIG_NOSYSTEM=1
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t

passed=0
failed=0
current=""
case_failed=0

# Each case gets a fresh repo (the cwd) and HOME.
begin() {
  current=$1
  case_failed=0
  REPO="$ROOT/$passed-$failed/repo"
  export HOME="$ROOT/$passed-$failed/home"
  mkdir -p "$REPO" "$HOME"
  cd "$REPO" || exit 2
}

fail() {
  echo "  FAIL [$current]: $*" >&2
  case_failed=1
}

end() {
  if [ "$case_failed" = 0 ]; then
    passed=$((passed + 1))
    echo "ok   $current"
  else
    failed=$((failed + 1))
    echo "FAIL $current"
  fi
  cd "$ROOT" || exit 2
}

# Runs dot with the given args, capturing exit status, stdout and stderr without colors.
run() {
  "$DOT" "$@" >"$ROOT/out" 2>"$ROOT/err"
  code=$?
  out=$(sed $'s/\x1b\\[[0-9;?]*[A-Za-z]//g' "$ROOT/out")
  err=$(sed $'s/\x1b\\[[0-9;?]*[A-Za-z]//g' "$ROOT/err")
}

expect_code() { [ "$code" = "$1" ] || fail "exit $code, wanted $1 (stdout: $out) (stderr: $err)"; }
expect_out() { case $out in *"$1"*) ;; *) fail "stdout lacks '$1': $out" ;; esac; }
expect_err() { case $err in *"$1"*) ;; *) fail "stderr lacks '$1': $err" ;; esac; }
expect_no_out() { case $out in *"$1"*) fail "stdout has '$1': $out" ;; esac; }
expect_file() { [ -e "$1" ] || fail "missing $1"; }
expect_no_file() { [ ! -e "$1" ] && [ ! -L "$1" ] || fail "unexpected $1"; }
expect_link() { [ "$(readlink "$1")" = "$2" ] || fail "$1 -> '$(readlink "$1")', wanted '$2'"; }
expect_content() { [ "$(cat "$1" 2>/dev/null)" = "$2" ] || fail "$1 holds '$(cat "$1" 2>/dev/null)', wanted '$2'"; }

# Runs a shell command line in a new pseudo-terminal, typing $keys into it after a pause.
pty_run() {
  local cmd=$1 keys=$2
  if script --version >/dev/null 2>&1; then
    (sleep 1; printf '%b' "$keys"; sleep 2) | script -qec "$cmd" /dev/null >"$ROOT/out" 2>&1
  else
    (sleep 1; printf '%b' "$keys"; sleep 2) | script -q /dev/null sh -c "$cmd" >"$ROOT/out" 2>&1
  fi
  code=$?
  out=$(sed $'s/\x1b\\[[0-9;?]*[A-Za-z]//g' "$ROOT/out" | tr -d '\r')
}

# Runs a command with no controlling terminal, as CI and cron do.
headless() {
  if command -v setsid >/dev/null 2>&1; then setsid "$@"; else "$@"; fi
}

# --- CLI ---

begin "version and help"
run --version; expect_code 0; expect_out "dot "
run --help; expect_code 0; expect_out "Usage:"
end

begin "unknown flag fails"
run --definitely-not-a-flag; expect_code 1; expect_err "Fatal:"
end

begin "missing config fails clearly"
run --list; expect_code 1; expect_err "Config file not found"
end

begin "invalid toml fails clearly"
printf '[a\n' >dot.toml
run --list; expect_code 1; expect_err "Invalid TOML in dot.toml"
end

begin "legacy dollar escapes still parse"
printf '[a]\ninstall.any = "echo \\$HOME"\n' >dot.toml
run --list; expect_code 0; expect_out "a"
end

begin "list shows components"
printf '[zsh]\ninstall.any = "true"\n[git]\ninstall.any = "true"\n' >dot.toml
run --list; expect_code 0; expect_out "zsh"; expect_out "git"
end

# --- Lifecycle ---

begin "end to end: install and link"
cat >dot.toml <<'EOF'
[zsh]
install.any = "echo 'installed zsh'"
link."zshrc" = "~/.zshrc"

[git]
install.any = "echo 'installed git'"
link."gitconfig" = ["~/.gitconfig", "~/.config/git/config"]
postinstall = "echo 'git configured'"
EOF
echo "# zsh" >zshrc
echo "# git" >gitconfig
run zsh git </dev/null; expect_code 0; expect_out "Done."
expect_link "$HOME/.zshrc" "$REPO/zshrc"
expect_link "$HOME/.gitconfig" "$REPO/gitconfig"
expect_link "$HOME/.config/git/config" "$REPO/gitconfig"
run -l zsh </dev/null; expect_code 0
expect_link "$HOME/.zshrc" "$REPO/zshrc"
end

begin "dry run changes nothing"
printf '[zsh]\ninstall.any = "touch installed"\nlink."zshrc" = "~/.zshrc"\n' >dot.toml
echo x >zshrc
run --dry-run zsh </dev/null; expect_code 0; expect_out "[dry-run]"
expect_no_file "$HOME/.zshrc"; expect_no_file installed
end

begin "named install runs the full lifecycle"
cat >dot.toml <<'EOF'
[zsh]
install.any = "touch installed"
link."zshrc" = "~/.zshrc"
postinstall = "touch postinstalled"
postlink = "touch postlinked"
EOF
echo x >zshrc
run -i zsh </dev/null; expect_code 0
expect_out "✓ installed"; expect_out "✓ linked"; expect_out "✓ postinstall"; expect_out "✓ postlink"; expect_out "✓ Done."
expect_file installed; expect_file postinstalled; expect_file postlinked
expect_link "$HOME/.zshrc" "$REPO/zshrc"
end

begin "bare names fuzzy-match and run every step"
cat >dot.toml <<'EOF'
[omarchy]
install.any = "touch omarchy-install"
link."omarchy.conf" = "~/.config/omarchy/omarchy.conf"
[neovim]
install.any = "touch neovim-install"
link."init.lua" = "~/.config/nvim/init.lua"
[zsh]
install.any = "touch zsh-install"
EOF
echo x >omarchy.conf
echo x >init.lua
run omarc neovi </dev/null; expect_code 0; expect_out "Done."; expect_no_out "component not found"
expect_file omarchy-install; expect_file neovim-install; expect_no_file zsh-install
expect_file "$HOME/.config/omarchy/omarchy.conf"; expect_file "$HOME/.config/nvim/init.lua"
end

begin "unavailable manager warns and continues"
printf '[neovim]\ninstall.definitely-unavailable-manager = "false"\nlink."init.lua" = "~/.config/nvim/init.lua"\n' >dot.toml
echo x >init.lua
run -i neovim </dev/null; expect_code 0; [ -z "$err" ] || fail "stderr: $err"
expect_out "[warn] neovim: no install command available; continuing setup"; expect_out "✓ linked"
end

begin "existing files are backed up before linking"
printf '[zsh]\nlink."zshrc" = "~/.zshrc"\n' >dot.toml
echo new >zshrc
echo old >"$HOME/.zshrc"
run -l zsh </dev/null; expect_code 0
expect_link "$HOME/.zshrc" "$REPO/zshrc"; expect_content "$HOME/.zshrc.dot.bak" old
end

begin "wrong links are replaced"
printf '[a]\nlink."g" = "~/g"\n' >dot.toml
echo f >f
echo g >g
ln -s "$REPO/f" "$HOME/g"
run -l a </dev/null; expect_code 0
expect_link "$HOME/g" "$REPO/g"
end

# A dangling link is left alone and reported, as dot has always done.
begin "dangling links are reported, not replaced"
printf '[a]\nlink."f" = "~/f"\n' >dot.toml
echo f >f
ln -s "$REPO/missing" "$HOME/f"
run -l a </dev/null; expect_code 1; expect_err "1 failure(s)"
expect_link "$HOME/f" "$REPO/missing"
end

begin "failing install is reported"
printf '[a]\ninstall.any = "exit 3"\n' >dot.toml
run -i a -v </dev/null; expect_code 1; expect_err "failure(s)"
end

begin "defaults export and import only run on macOS"
printf '[dock]\ndefaults."com.apple.dock" = "dock.plist"\n' >dot.toml
run -e </dev/null; expect_code 0
if [ "$(uname -s)" != Darwin ]; then expect_no_file dock.plist; fi
run --dry-run -I </dev/null; expect_code 0
end

# --- stdin contract ---

begin "install commands keep their own pipelines"
printf '[mise]\ninstall.any = "printf %s | sh"\n' "'touch mise-installed'" >dot.toml
run -i mise </dev/null; expect_code 0; expect_file mise-installed
end

begin "non-interactive installs do not read dot's stdin"
printf '[mise]\ninstall.any = "cat > got.txt"\n' >dot.toml
printf 'piped\n' | headless "$DOT" -i mise >/dev/null 2>&1
expect_content got.txt ""
end

begin "hooks get dot's stdin"
printf '[a]\ninstall.any = "true"\npostinstall = "cat > got.txt"\n' >dot.toml
printf 'piped\n' | headless "$DOT" -i a >/dev/null 2>&1
expect_content got.txt "piped"
end

begin "shell redirection in commands"
printf '[a]\ninstall.any = "echo one > out.txt && echo two >> out.txt"\n' >dot.toml
run -i a </dev/null; expect_code 0; expect_content out.txt "$(printf 'one\ntwo')"
end

begin "headless interactive mode fails clearly"
printf '[mise]\ninstall.any = "true"\n' >dot.toml
headless "$DOT" </dev/null >"$ROOT/out" 2>"$ROOT/err"; code=$?
err=$(cat "$ROOT/err")
expect_code 1; expect_err "Interactive mode requires a terminal"
end

begin "piped launcher without a terminal fails clearly"
printf '[mise]\ninstall.any = "cat > got.txt"\n' >dot.toml
printf 'mise\n' | headless "$DOT" >"$ROOT/out" 2>"$ROOT/err"; code=$?
err=$(cat "$ROOT/err")
expect_code 1; expect_err "Interactive mode requires a terminal"; expect_no_file got.txt
end

if command -v script >/dev/null 2>&1; then
  begin "piped launcher prompts on the terminal and keeps the pipe for the command"
  printf '[mise]\ninstall.any = "cat > got.txt"\n[zsh]\ninstall.any = "touch zsh-installed"\n' >dot.toml
  pty_run "printf 'mise\\n' | '$DOT'" 'mise \r'
  expect_code 0; expect_out "Select components to set up"; expect_out "✓ installed"
  expect_content got.txt "mise"; expect_no_file zsh-installed
  end

  begin "checklist on a terminal stdin"
  printf '[mise]\ninstall.any = "touch mise-installed"\n[zsh]\ninstall.any = "touch zsh-installed"\n' >dot.toml
  pty_run "'$DOT'" '\x1b[B \r'
  expect_code 0; expect_file zsh-installed; expect_no_file mise-installed
  end

  begin "checklist abort installs nothing"
  printf '[mise]\ninstall.any = "touch mise-installed"\n' >dot.toml
  pty_run "'$DOT'" ' \x1b'
  expect_code 0; expect_no_file mise-installed
  end
else
  echo "skip PTY cases: no script(1)"
fi

# --- git sync ---

if command -v git >/dev/null 2>&1; then
  begin "linking in a git repo installs the sync hooks"
  printf '[a]\nlink."f" = "~/f"\n' >dot.toml
  echo x >f
  git init -q
  run -l a </dev/null; expect_code 0
  for h in pre-commit post-commit post-merge post-rewrite; do
    [ -x .git/hooks/$h ] || fail "no executable $h hook"
    grep -q -- "--git-hook" .git/hooks/$h || fail "$h hook does not call dot"
  done
  end

  begin "pre-commit registers a nested repo as a submodule"
  printf '[a]\nlink."themes" = "~/themes"\n' >dot.toml
  git init -q -b main
  mkdir -p themes/t1
  (cd themes/t1 && git init -q -b main && echo t >t && git add t && git commit -qm t &&
    git remote add origin https://example.com/t1.git)
  run -l a </dev/null; expect_code 0
  git add -A 2>/dev/null
  git commit -qm add >/dev/null 2>&1 || fail "commit failed"
  git cat-file -p HEAD:.gitmodules | grep -q "url = https://example.com/t1.git" || fail "no .gitmodules entry"
  [ "$(git ls-tree HEAD themes/t1 | cut -d' ' -f2)" = commit ] || fail "themes/t1 is not a gitlink"
  end
fi

echo
echo "$passed passed, $failed failed"
[ "$failed" = 0 ]
