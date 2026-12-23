import { color } from "./ui";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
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
  ], { isolated: revision !== "" });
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
 * Applies `edits` (`git config` arguments) to .gitmodules, and optionally records a
 * submodule commit. The index gets everything or nothing: throws if any part fails.
 * The working tree file is edited separately, so the user's unstaged changes stay unstaged.
 */
async function updateGitmodules(root: string, edits: string[][], gitlink?: { path: string; sha: string }): Promise<void> {
  const must = async (args: string[]) => {
    const result = await git(root, args);
    if (result.exitCode !== 0) throw new Error(result.stderr.trim() || `git ${args[0]} failed`);
    return result.stdout.trim();
  };

  const tmp = mkdtempSync(join(tmpdir(), "dot-gitmodules-"));
  try {
    const staged = join(tmp, "gitmodules");
    const current = await git(root, ["cat-file", "blob", ":.gitmodules"]);
    writeFileSync(staged, current.exitCode === 0 ? current.stdout : "");
    for (const edit of edits) await must(["config", "-f", staged, ...edit]);
    const blob = await must(["hash-object", "-w", "--no-filters", staged]);
    await must([
      "update-index", "--add", "--cacheinfo", `100644,${blob},.gitmodules`,
      ...(gitlink ? ["--cacheinfo", `160000,${gitlink.sha},${gitlink.path}`] : []),
    ]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  for (const edit of edits) {
    const { exitCode } = await git(root, ["config", "-f", ".gitmodules", ...edit]);
    // A section to remove may already be gone from the working tree.
    if (exitCode !== 0 && edit[0] !== "--remove-section") {
      warn(".gitmodules was committed correctly, but your copy has other edits and couldn't be updated");
      return;
    }
  }
}

/** True while git is in the middle of a merge, rebase, cherry-pick or revert. */
async function operationInProgress(root: string): Promise<boolean> {
  const { stdout } = await git(root, ["rev-parse", "--absolute-git-dir"]);
  return ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply"]
    .some((name) => existsSync(join(stdout.trim(), name)));
}

/** Whether a ref under one of `namespaces` contains `sha`. */
async function isContainedIn(dir: string, sha: string, ...namespaces: string[]): Promise<boolean> {
  const { stdout } = await git(dir, ["for-each-ref", "--contains", sha, "--count=1", ...namespaces], ISOLATED);
  return stdout.trim() !== "";
}

async function registerRepos(root: string): Promise<void> {
  const gitlinks = await submoduleCommits(root);
  const declared = await declaredSubmodules(root);

  for (const [name, path] of declared) {
    if (gitlinks.has(path) || existsSync(join(root, path, ".git"))) continue;
    try {
      await updateGitmodules(root, [["--remove-section", `submodule.${name}`]]);
      log(`forgot ${path}`);
    } catch (e: any) {
      warn(`couldn't forget ${path}: ${e.message}`);
    }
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
    }
    try {
      await updateGitmodules(
        root,
        [[`submodule.${path}.path`, path], [`submodule.${path}.url`, url]],
        { path, sha }
      );
    } catch (e: any) {
      const staged = gitlinks.has(path) ? " (you staged it, so the commit has it without a URL)" : "";
      warn(`couldn't save ${path}, other machines won't get it${staged}: ${e.message}`);
      continue;
    }
    log(`saved ${path}`);

    // A tag proves nothing here: it may exist only on this machine.
    if (!(await isContainedIn(dir, sha, "refs/remotes"))) {
      warn(`${path} seems to have unpushed commits, push them or other machines can't clone it`);
    }
  }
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

/**
 * Moves git metadata kept in the outer repo's .git/modules back inside `dir`, so the
 * folder works on its own. Returns the path of every repo in it, itself included.
 */
async function makeStandalone(dir: string): Promise<string[]> {
  const repos = [""];
  for (const nested of await listSubmodules(dir, ISOLATED)) {
    if (!existsSync(join(dir, nested, ".git"))) continue;
    repos.push(...(await makeStandalone(join(dir, nested))).map((repo) => join(nested, repo)));
  }

  const dotGit = join(dir, ".git");
  if (!statSync(dotGit).isFile()) return repos;
  const { stdout } = await git(dir, ["rev-parse", "--absolute-git-dir"], ISOLATED);
  const gitDir = stdout.trim();
  if (!/[\\/]modules[\\/]/.test(gitDir)) return repos; // a worktree of some other repo

  const pointer = readFileSync(dotGit);
  rmSync(dotGit);
  try {
    renameSync(gitDir, dotGit);
  } catch (e) {
    writeFileSync(dotGit, pointer);
    throw e;
  }
  // From the parent folder: git won't even start in `dir` while core.worktree is stale.
  await git(dirname(dir), ["config", "-f", join(dotGit, "config"), "--unset", "core.worktree"], ISOLATED);
  return repos;
}

/** Puts away in `trash` a submodule of `parent` that was in commit `base` but isn't any more. */
async function removeRepo(parent: string, path: string, base: string, trash: string, label = path): Promise<void> {
  // Git leaves the folder behind and the next commit would save it again.
  // Move it rather than delete it, in case it has local work.
  mkdirSync(trash, { recursive: true });
  const kept = join(mkdtempSync(join(trash, `${basename(path)}-`)), basename(path));
  const repos = await makeStandalone(join(parent, path));
  renameSync(join(parent, path), kept);
  // Worktrees made from these repos still point at the old location.
  for (const repo of repos) await git(join(kept, repo), ["worktree", "repair"], ISOLATED);
  // Forget its local settings too, or adding it again later would reuse the old URL.
  for (const [name, declaredPath] of await declaredSubmodules(parent, base)) {
    if (declaredPath === path) await git(parent, ["config", "--remove-section", `submodule.${name}`], ISOLATED);
  }
  log(`removed ${label} (kept in ${kept})`);
}

/** An update that failed, to be tried again. `parent` is relative to the dotfiles repo. */
interface PendingUpdate {
  parent: string;
  path: string;
  from?: string;
  to: string;
}

interface SyncContext {
  root: string;
  trash: string;
  /** Failed in earlier syncs. */
  pending: PendingUpdate[];
  /** Failed in this one. */
  failed: PendingUpdate[];
}

/** Runs `sync` for one repo, so that its failure doesn't stop the others. */
async function attempt(label: string, sync: () => Promise<void>): Promise<boolean> {
  try {
    await sync();
    return true;
  } catch (e: any) {
    log(`${color("[error]", "red")} couldn't sync ${label}: ${e.message}`);
    return false;
  }
}

/** Updates one repo, remembering it for later if it fails. */
async function tryUpdate(ctx: SyncContext, parent: string, path: string, from: string | undefined, to: string): Promise<void> {
  const label = join(relative(ctx.root, parent), path);
  // If the update to `from` never happened, the repo is still on the commit before it.
  const missed = ctx.pending.find((p) => p.parent === relative(ctx.root, parent) && p.path === path && p.to === from);
  if (missed) from = missed.from;
  if (await attempt(label, () => updateRepo(ctx, parent, path, from, to, label))) return;
  ctx.failed.push({ parent: relative(ctx.root, parent), path, from, to });
  log(`dot will try ${label} again on your next pull, link or install`);
}

/** Runs `work`, then retries the updates that failed in earlier syncs and saves what still fails. */
async function withRetries(root: string, work: (ctx: SyncContext) => Promise<void>): Promise<void> {
  const gitDir = (await git(root, ["rev-parse", "--absolute-git-dir"])).stdout.trim();
  const file = join(gitDir, "dot-pending-repos.json");
  let pending: PendingUpdate[] = [];
  if (existsSync(file)) {
    try {
      pending = JSON.parse(readFileSync(file, "utf8"));
    } catch {} // a truncated file: nothing to retry
  }

  const ctx: SyncContext = { root, trash: join(gitDir, "removed-submodules"), pending, failed: [] };
  await work(ctx);
  for (const { parent, path, from, to } of pending) {
    if (ctx.failed.some((f) => f.parent === parent && f.path === path)) continue;
    const dir = join(root, parent);
    // Only if that commit is still the one we should be on.
    if (!existsSync(dir) || (await submoduleCommits(dir, ISOLATED)).get(path) !== to) continue;
    await tryUpdate(ctx, dir, path, from, to);
  }

  if (ctx.failed.length > 0) writeFileSync(file, JSON.stringify(ctx.failed));
  else rmSync(file, { force: true });
}

/**
 * Brings the submodule at `path` of the repo `parent` from commit `oldSha` to `newSha`,
 * without ever dropping local work: unpushed commits, edits or ignored files.
 */
async function updateRepo(
  ctx: SyncContext, parent: string, path: string, oldSha: string | undefined, newSha: string, label: string
): Promise<void> {
  const dir = join(parent, path);
  if (!existsSync(join(dir, ".git"))) {
    log(`cloning ${label}`);
    const { exitCode, stderr } = await git(parent, ["submodule", "update", "--init", "--recursive", "--", path], ISOLATED);
    if (exitCode !== 0) throw new Error(stderr.trim());
    return;
  }

  const head = (await git(dir, ["rev-parse", "HEAD"], ISOLATED)).stdout.trim();
  if (head === newSha) return;
  // Moving off commits that no remote branch or tag holds on to could lose them.
  if (head !== oldSha && !(await isContainedIn(dir, head, "refs/remotes", "refs/tags"))) {
    warn(`${label} has commits you haven't pushed, so it wasn't updated`);
    return;
  }

  log(`updating ${label}`);
  // Some servers only offer branches, so ask for the exact commit last.
  for (const what of [[], [newSha]]) {
    if ((await git(dir, ["cat-file", "-e", `${newSha}^{commit}`], ISOLATED)).exitCode === 0) break;
    const { exitCode, stderr } = await git(
      dir, ["fetch", "-q", "--no-recurse-submodules", "origin", ...what], ISOLATED
    );
    if (exitCode !== 0 && what.length > 0) throw new Error(stderr.trim());
  }

  // Not `git submodule update`: it overwrites ignored files and moves nested repos unchecked.
  const before = await submoduleCommits(dir, ISOLATED);
  const { exitCode, stderr } = await git(
    dir, ["checkout", "-q", "--detach", "--no-overwrite-ignore", "--no-recurse-submodules", newSha], ISOLATED
  );
  if (exitCode !== 0) throw new Error(stderr.trim());
  const after = await submoduleCommits(dir, ISOLATED);

  for (const nested of before.keys()) {
    if (after.has(nested) || !existsSync(join(dir, nested, ".git"))) continue;
    await attempt(`${label}/${nested}`, () => removeRepo(dir, nested, head, ctx.trash, `${label}/${nested}`));
  }
  for (const [nested, sha] of after) {
    if (before.get(nested) === sha && existsSync(join(dir, nested, ".git"))) continue;
    await tryUpdate(ctx, dir, nested, before.get(nested), sha);
  }
}

/** Applies the submodule changes between `base` and HEAD. Other submodules are left alone. */
async function applyPulledRepos(root: string, base: string | null): Promise<void> {
  const head = (await git(root, ["rev-parse", "HEAD"])).stdout.trim();
  if (!base || base === head) {
    if ((await listSubmodules(root)).length > 0) {
      warn("couldn't tell what changed, so repos inside your dotfiles weren't updated. Run git submodule update to do it yourself");
    }
    return;
  }
  const { stdout } = await git(root, ["diff", "--raw", "--no-renames", "--no-abbrev", "-z", base, "HEAD"]);

  await withRetries(root, async (ctx) => {
    const fields = stdout.split("\0");
    for (let i = 0; i + 1 < fields.length; i += 2) {
      const [oldMode, newMode, oldSha, newSha] = fields[i].slice(1).split(" ");
      const path = fields[i + 1];
      if (newMode === "160000") {
        await tryUpdate(ctx, root, path, oldSha, newSha);
      } else if (oldMode === "160000" && newMode === "000000" && existsSync(join(root, path, ".git"))) {
        await attempt(path, () => removeRepo(root, path, base, ctx.trash));
      }
    }
  });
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
      // The reflog tells it apart from amending a merge, which must not move anything.
      const { stdout } = await git(root, ["reflog", "-1", "--format=%gs", "HEAD"]);
      if (stdout.startsWith("commit (merge)")) await applyPulledRepos(root, "HEAD^1");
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

/** Gets the dotfiles repo at `dir` ready to sync the repos inside it. */
export async function setUpRepoSync(dir: string, options: RunOptions): Promise<void> {
  if (options.dryRun || !Bun.which("git")) return;
  const top = await git(dir, ["rev-parse", "--show-toplevel"]);
  if (top.exitCode !== 0) return;
  const root = top.stdout.trim();
  try {
    await installGitHooks(root);
    await withRetries(root, async () => {});
  } catch (e: any) {
    // Linking and installing still work without it.
    warn(`couldn't set up syncing for repos inside your dotfiles: ${e.message}`);
  }
}

/**
 * Installs dot's git hooks. This happens even before the dotfiles contain other repos,
 * so that the first one added on another machine arrives with a pull.
 */
async function installGitHooks(root: string): Promise<void> {
  const hasRepos = (await listSubmodules(root)).length > 0 || (await untrackedRepos(root)).length > 0;

  if ((await git(root, ["config", "--get", "core.hooksPath"])).exitCode === 0) {
    if (hasRepos) warn("core.hooksPath is set, so repos inside your dotfiles won't sync automatically");
    return;
  }

  const hooksDir = resolve(root, (await git(root, ["rev-parse", "--git-path", "hooks"])).stdout.trim());
  mkdirSync(hooksDir, { recursive: true });
  const foreign = new Set<string>();
  for (const hook of HOOKS) {
    const path = join(hooksDir, hook);
    const current = existsSync(path) ? readFileSync(path, "utf8") : null;
    if (current !== null && !current.includes(MARKER)) {
      if (hasRepos) warn(`${path} is not dot's, leaving it alone; repos inside your dotfiles may not sync`);
      foreign.add(hook);
      continue;
    }
    const script = hookScript(hook);
    if (current !== script) writeFileSync(path, script, { mode: 0o755 });
  }
  // dot handles these, so silence git's lecture about them.
  await git(root, ["config", "advice.addEmbeddedRepo", "false"]);
  // Our hooks fetch them. If git does it too, one unreachable repo aborts the whole pull.
  // The user's own hooks may rely on git's fetch, so leave it alone with those.
  const pullHooksAreOurs = !foreign.has("post-merge") && !foreign.has("post-rewrite");
  if (pullHooksAreOurs && (await git(root, ["config", "--get", "fetch.recurseSubmodules"])).exitCode !== 0) {
    await git(root, ["config", "fetch.recurseSubmodules", "false"]);
  }
}
