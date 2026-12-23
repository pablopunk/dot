import { color } from "./ui";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { git, listSubmodules, submoduleCommits } from "./git";
import type { RunOptions } from "./linker";

const HOOKS = ["pre-commit", "post-commit", "post-merge", "post-rewrite"];
const MARKER = "# Installed by dot";
const ISOLATED = { isolated: true };

function log(message: string): void {
  process.stderr.write(`${color("[dot]", "blue")} ${message}\n`);
}

function warn(message: string): void {
  log(`${color("[warn]", "yellow")} ${message}`);
}

/** Submodule name → path, as declared in the .gitmodules of `revision` ("" is the index). */
async function declaredSubmodules(root: string, revision = ""): Promise<Map<string, string>> {
  const { stdout } = await git(root, [
    "config", "-z", "--blob", `${revision}:.gitmodules`, "--get-regexp", "^submodule\\..*\\.path$",
  ]);
  return new Map(
    stdout.split("\0").filter(Boolean).map((entry) => {
      const newline = entry.indexOf("\n");
      return [entry.slice("submodule.".length, newline - ".path".length), entry.slice(newline + 1)];
    })
  );
}

/** Repos sitting untracked in the working tree. Git lists them as a single entry ending in "/". */
async function untrackedRepos(root: string): Promise<string[]> {
  const { stdout } = await git(root, ["ls-files", "--others", "--exclude-standard", "-z"]);
  return stdout
    .split("\0")
    .filter((entry) => entry.endsWith("/"))
    .map((entry) => entry.slice(0, -1))
    .filter((path) => existsSync(join(root, path, ".git")));
}

/**
 * The URL to publish for a repo, or null if other machines couldn't clone it or it may
 * carry a secret we can't safely remove.
 */
export function publishableUrl(raw: string): string | null {
  const url = raw.trim();
  if (/^[^/\\:@\s]+@[^/\\:\s]+:[^\s]+$/.test(url)) return url; // git@host:path
  if (!/^(https?|ssh|git):\/\//.test(url) || /[?#\s]/.test(url)) return null;
  // ssh needs its user, but never a password. The rest needs neither.
  return url.startsWith("ssh:")
    ? url.replace(/^(ssh:\/\/[^/:@]*):[^/]*@/, "$1@")
    : url.replace(/^(\w+:\/\/)[^/]*@/, "$1");
}

/**
 * Applies `edits` (`git config` arguments) to .gitmodules both in the index and in the
 * working tree, so unstaged changes the user has in the file stay unstaged.
 */
async function editGitmodules(root: string, edits: string[][]): Promise<void> {
  const tmp = mkdtempSync(join(tmpdir(), "dot-gitmodules-"));
  try {
    const staged = join(tmp, "gitmodules");
    const current = await git(root, ["cat-file", "blob", ":.gitmodules"]);
    writeFileSync(staged, current.exitCode === 0 ? current.stdout : "");
    for (const edit of edits) {
      await git(root, ["config", "-f", staged, ...edit]);
      await git(root, ["config", "-f", ".gitmodules", ...edit]);
    }
    const blob = await git(root, ["hash-object", "-w", "--no-filters", staged]);
    if (blob.exitCode !== 0) throw new Error(blob.stderr.trim());
    await git(root, ["update-index", "--add", "--cacheinfo", `100644,${blob.stdout.trim()},.gitmodules`]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** True while git is in the middle of a merge, rebase, cherry-pick or revert. */
async function operationInProgress(root: string): Promise<boolean> {
  const { stdout } = await git(root, ["rev-parse", "--absolute-git-dir"]);
  return ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply"]
    .some((name) => existsSync(join(stdout.trim(), name)));
}

async function isPublished(dir: string, sha: string): Promise<boolean> {
  const { stdout } = await git(dir, ["for-each-ref", "--contains", sha, "--count=1", "refs/remotes"], ISOLATED);
  return stdout.trim() !== "";
}

async function registerRepos(root: string): Promise<void> {
  const gitlinks = await submoduleCommits(root);
  const declared = await declaredSubmodules(root);
  const edits: string[][] = [];

  for (const [name, path] of declared) {
    if (gitlinks.has(path) || existsSync(join(root, path, ".git"))) continue;
    edits.push(["--remove-section", `submodule.${name}`]);
    log(`forgot ${path}`);
  }

  const known = new Set(declared.values());
  const candidates = new Set([...gitlinks.keys(), ...(await untrackedRepos(root))]);
  for (const path of candidates) {
    const dir = join(root, path);
    if (known.has(path) || !existsSync(join(dir, ".git"))) continue;

    // Read from config: `remote get-url` would apply this machine's insteadOf rewrites.
    const remote = await git(dir, ["config", "--get", "remote.origin.url"], ISOLATED);
    const url = publishableUrl(remote.stdout);
    if (!url) {
      warn(`${path} has no origin URL that is safe to share, other machines won't get it`);
      continue;
    }

    // If the user already staged a commit for it, that is the one they want.
    let sha = gitlinks.get(path);
    if (!sha) {
      const head = await git(dir, ["rev-parse", "--verify", "-q", "HEAD"], ISOLATED);
      if (head.exitCode !== 0) continue;
      sha = head.stdout.trim();
      const added = await git(root, ["update-index", "--add", "--cacheinfo", `160000,${sha},${path}`]);
      if (added.exitCode !== 0) {
        warn(`couldn't save ${path}: ${added.stderr.trim()}`);
        continue;
      }
    }
    edits.push([`submodule.${path}.path`, path], [`submodule.${path}.url`, url]);
    log(`saved ${path}`);

    if (!(await isPublished(dir, sha))) {
      warn(`${path} has unpushed commits, push them or other machines can't clone it`);
    }
  }

  if (edits.length > 0) await editGitmodules(root, edits);
}

/** The commit the current branch was on before the merge or rebase that just finished. */
async function previousTip(root: string): Promise<string | null> {
  // The branch's reflog, because commands run during a rebase can overwrite ORIG_HEAD.
  const branch = await git(root, ["symbolic-ref", "-q", "HEAD"]);
  if (branch.exitCode === 0) {
    const tip = await git(root, ["rev-parse", "-q", "--verify", `${branch.stdout.trim()}@{1}`]);
    if (tip.exitCode === 0) return tip.stdout.trim();
  }
  const orig = await git(root, ["rev-parse", "-q", "--verify", "ORIG_HEAD"]);
  return orig.exitCode === 0 ? orig.stdout.trim() : null;
}

/** Moves git metadata kept in the outer repo's .git/modules back inside `dir`. */
async function makeStandalone(dir: string): Promise<void> {
  for (const nested of await listSubmodules(dir, ISOLATED)) {
    if (existsSync(join(dir, nested, ".git"))) await makeStandalone(join(dir, nested));
  }
  const dotGit = join(dir, ".git");
  if (!statSync(dotGit).isFile()) return;
  const { stdout } = await git(dir, ["rev-parse", "--absolute-git-dir"], ISOLATED);
  const gitDir = stdout.trim();
  if (!/[\\/]modules[\\/]/.test(gitDir)) return; // a worktree of some other repo
  await git(dir, ["config", "-f", join(gitDir, "config"), "--unset", "core.worktree"], ISOLATED);
  rmSync(dotGit);
  renameSync(gitDir, dotGit);
}

/** Applies the submodule changes between `base` and HEAD. Other submodules are left alone. */
async function applyPulledRepos(root: string, base: string | null): Promise<void> {
  if (!base) return;
  const { exitCode, stdout } = await git(root, ["diff", "--raw", "--no-renames", "--no-abbrev", "-z", base, "HEAD"]);
  if (exitCode !== 0) return;

  const fields = stdout.split("\0");
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [oldMode, newMode, oldSha, newSha] = fields[i].slice(1).split(" ");
    const path = fields[i + 1];
    const dir = join(root, path);
    const populated = existsSync(join(dir, ".git"));

    if (newMode === "160000") {
      if (populated) {
        const head = (await git(dir, ["rev-parse", "HEAD"], ISOLATED)).stdout.trim();
        if (head === newSha) continue;
        // Moving off commits that exist nowhere else could lose them.
        if (head !== oldSha && !(await isPublished(dir, head))) {
          warn(`${path} has commits you haven't pushed, so it wasn't updated`);
          continue;
        }
      }
      log(`updating ${path}`);
      const { exitCode, stderr } = await git(root, ["submodule", "update", "--init", "--recursive", "--", path]);
      if (exitCode !== 0) log(`${color("[error]", "red")} couldn't update ${path}: ${stderr.trim()}`);
    } else if (oldMode === "160000" && newMode === "000000" && populated) {
      // Git leaves the folder behind and the next commit would save it again.
      // Move it rather than delete it, in case it has local work.
      const { stdout: gitDir } = await git(root, ["rev-parse", "--absolute-git-dir"]);
      const kept = join(gitDir.trim(), "removed-submodules", `${basename(path)}.${Date.now()}`);
      mkdirSync(dirname(kept), { recursive: true });
      await makeStandalone(dir);
      renameSync(dir, kept);
      // Forget its local settings too, or adding it again later would reuse the old URL.
      for (const [name, declaredPath] of await declaredSubmodules(root, base)) {
        if (declaredPath === path) await git(root, ["config", "--remove-section", `submodule.${name}`]);
      }
      log(`removed ${path} (kept in ${kept})`);
    }
  }
}

/** Entry point for the installed hooks. Never throws: dot must not block a commit or a pull. */
export async function runGitHook(hook: string | undefined, args: string[]): Promise<void> {
  const root = process.cwd();
  try {
    if (hook === "pre-commit") {
      // `git commit <path>` builds a throwaway index, so staging anything there would be lost.
      if (process.env.GIT_INDEX_FILE?.includes("next-index-")) return;
      // Mid-merge, repos the other side removed are still on disk and would be saved again.
      if (await operationInProgress(root)) return;
      await registerRepos(root);
    } else if (hook === "post-commit") {
      // Finishing a merge that had conflicts is a commit: git doesn't run post-merge for it.
      const merged = await git(root, ["rev-parse", "-q", "--verify", "HEAD^2"]);
      if (merged.exitCode === 0) await applyPulledRepos(root, "HEAD^1");
    } else if ((hook === "post-merge" && args[0] !== "1") || (hook === "post-rewrite" && args[0] === "rebase")) {
      // post-merge gets "1" for a squash, which doesn't move the branch.
      await applyPulledRepos(root, await previousTip(root));
    }
  } catch (e: any) {
    log(`${color("[error]", "red")} ${hook}: ${e.message}`);
  }
}

function hookScript(hook: string): string {
  // Compiled binaries run from a virtual path; from source, bun needs the script too.
  const compiled = /^(\/\$bunfs\/|[A-Z]:[\\/]~BUN[\\/])/i.test(Bun.main);
  const quote = (path: string) => `'${path.replaceAll("\\", "/").replaceAll("'", "'\\''")}'`;
  const command = compiled ? [process.execPath] : [process.execPath, Bun.main];
  // Always succeeds: a missing or older dot must not block git.
  return `#!/bin/sh
${MARKER}. Keeps repos inside your dotfiles in sync.
if [ ! -x ${quote(command[0])} ]; then
  echo "[dot] dot has moved, so repos inside your dotfiles aren't syncing. Run dot -l <name> to fix it." >&2
  exit 0
fi
${command.map(quote).join(" ")} --git-hook ${hook} "$@" || true
`;
}

/**
 * Installs dot's git hooks. This happens even before the dotfiles contain other repos,
 * so that the first one added on another machine arrives with a pull.
 */
export async function installGitHooks(dir: string, options: RunOptions): Promise<void> {
  if (options.dryRun || !Bun.which("git")) return;
  const top = await git(dir, ["rev-parse", "--show-toplevel"]);
  if (top.exitCode !== 0) return;
  const root = top.stdout.trim();
  const hasRepos = (await listSubmodules(root)).length > 0 || (await untrackedRepos(root)).length > 0;

  if ((await git(root, ["config", "--get", "core.hooksPath"])).exitCode === 0) {
    if (hasRepos) warn("core.hooksPath is set, so repos inside your dotfiles won't sync automatically");
    return;
  }

  const hooksDir = resolve(root, (await git(root, ["rev-parse", "--git-path", "hooks"])).stdout.trim());
  mkdirSync(hooksDir, { recursive: true });
  for (const hook of HOOKS) {
    const path = join(hooksDir, hook);
    const current = existsSync(path) ? readFileSync(path, "utf8") : null;
    if (current !== null && !current.includes(MARKER)) {
      if (hasRepos) warn(`${path} is not dot's, leaving it alone; repos inside your dotfiles may not sync`);
      continue;
    }
    const script = hookScript(hook);
    if (current !== script) writeFileSync(path, script, { mode: 0o755 });
  }
  // dot handles these, so silence git's lecture about them.
  await git(root, ["config", "advice.addEmbeddedRepo", "false"]);
}
