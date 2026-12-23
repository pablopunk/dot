import { color } from "./ui";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { git, listSubmodules } from "./git";
import type { RunOptions } from "./linker";

const HOOKS = ["pre-commit", "post-merge", "post-rewrite"];
const MARKER = "# Installed by dot";

function log(message: string): void {
  process.stderr.write(`${color("[dot]", "blue")} ${message}\n`);
}

/** Submodule name → path, as declared in .gitmodules. */
async function declaredSubmodules(root: string): Promise<Map<string, string>> {
  const { stdout } = await git(root, ["config", "-z", "-f", ".gitmodules", "--get-regexp", "^submodule\\..*\\.path$"]);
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

/** The URL to publish for a repo, or null if other machines couldn't clone it. */
export function publishableUrl(url: string): string | null {
  const clean = url.trim().replace(/^(https?:\/\/)[^/@]*@/, "$1"); // never publish credentials
  return /^(https?|ssh|git):\/\//.test(clean) || /^[^/\\:]+@[^/\\:]+:/.test(clean) ? clean : null;
}

async function registerRepos(root: string): Promise<void> {
  const gitlinks = await listSubmodules(root);
  const declared = await declaredSubmodules(root);
  let changed = false;

  for (const [name, path] of declared) {
    if (gitlinks.includes(path) || existsSync(join(root, path, ".git"))) continue;
    await git(root, ["config", "-f", ".gitmodules", "--remove-section", `submodule.${name}`]);
    changed = true;
    log(`forgot ${path}`);
  }

  const known = new Set(declared.values());
  const candidates = new Set([...gitlinks, ...(await untrackedRepos(root))]);
  for (const path of candidates) {
    const dir = join(root, path);
    if (known.has(path) || !existsSync(join(dir, ".git"))) continue;

    // Read from config: `remote get-url` would apply this machine's insteadOf rewrites.
    const remote = await git(dir, ["config", "--get", "remote.origin.url"], { isolated: true });
    const url = publishableUrl(remote.stdout);
    if (!url) {
      log(`${color("[warn]", "yellow")} ${path} is a repo without a remote URL, other machines won't get it`);
      continue;
    }
    const head = await git(dir, ["rev-parse", "--verify", "-q", "HEAD"], { isolated: true });
    if (head.exitCode !== 0) continue;
    const sha = head.stdout.trim();

    await git(root, ["config", "-f", ".gitmodules", `submodule.${path}.path`, path]);
    await git(root, ["config", "-f", ".gitmodules", `submodule.${path}.url`, url]);
    await git(root, ["update-index", "--add", "--cacheinfo", `160000,${sha},${path}`]);
    changed = true;
    log(`saved ${path}`);

    const pushed = await git(dir, ["branch", "-r", "--contains", sha], { isolated: true });
    if (!pushed.stdout.trim()) {
      log(`${color("[warn]", "yellow")} ${path} has unpushed commits, push them or other machines can't clone it`);
    }
  }

  if (changed) await git(root, ["add", ".gitmodules"]);
}

/** Applies the submodule changes a pull brought in. Untouched submodules are left alone. */
async function applyPulledRepos(root: string): Promise<void> {
  const { exitCode, stdout } = await git(root, ["diff", "--raw", "--no-renames", "--no-abbrev", "-z", "ORIG_HEAD", "HEAD"]);
  if (exitCode !== 0) return;

  const fields = stdout.split("\0");
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [oldMode, newMode] = fields[i].slice(1).split(" ");
    const path = fields[i + 1];

    if (newMode === "160000") {
      log(`updating ${path}`);
      const { exitCode, stderr } = await git(root, ["submodule", "update", "--init", "--recursive", "--", path]);
      if (exitCode !== 0) log(`${color("[error]", "red")} couldn't update ${path}: ${stderr.trim()}`);
    } else if (oldMode === "160000" && newMode === "000000" && existsSync(join(root, path, ".git"))) {
      // Git leaves the folder behind and the next commit would save it again.
      // Move it rather than delete it, in case it has local work.
      const { stdout: gitDir } = await git(root, ["rev-parse", "--absolute-git-dir"]);
      const kept = join(gitDir.trim(), "removed-submodules", `${basename(path)}.${Date.now()}`);
      mkdirSync(dirname(kept), { recursive: true });
      renameSync(join(root, path), kept);
      log(`removed ${path} (kept in ${kept})`);
    }
  }
}

/** Entry point for the installed hooks. Never throws: dot must not block a commit or a pull. */
export async function runGitHook(hook: string | undefined, args: string[]): Promise<void> {
  try {
    if (hook === "pre-commit") {
      // `git commit <path>` builds a throwaway index, so staging anything there would be lost.
      if (process.env.GIT_INDEX_FILE?.includes("next-index-")) return;
      await registerRepos(process.cwd());
    } else if (hook === "post-merge" || (hook === "post-rewrite" && args[0] === "rebase")) {
      await applyPulledRepos(process.cwd());
    }
  } catch (e: any) {
    log(`${color("[error]", "red")} ${hook}: ${e.message}`);
  }
}

function hookScript(hook: string): string {
  // Compiled binaries run from a virtual path; from source, bun needs the script too.
  const compiled = /^(\/\$bunfs\/|[A-Z]:[\\/]~BUN[\\/])/i.test(Bun.main);
  const quote = (path: string) => `'${path.replaceAll("\\", "/").replaceAll("'", "'\\''")}'`;
  const command = (compiled ? [process.execPath] : [process.execPath, Bun.main]).map(quote).join(" ");
  // `|| true`: a missing or older dot must not block git.
  return `#!/bin/sh\n${MARKER}. Keeps repos inside your dotfiles in sync.\n${command} --git-hook ${hook} "$@" || true\n`;
}

/** Installs dot's git hooks if the dotfiles contain other repos. */
export async function installGitHooks(dir: string, options: RunOptions): Promise<void> {
  if (options.dryRun || !Bun.which("git")) return;
  const top = await git(dir, ["rev-parse", "--show-toplevel"]);
  if (top.exitCode !== 0) return;
  const root = top.stdout.trim();
  if ((await listSubmodules(root)).length === 0 && (await untrackedRepos(root)).length === 0) return;

  if ((await git(root, ["config", "--get", "core.hooksPath"])).exitCode === 0) {
    log(`${color("[warn]", "yellow")} core.hooksPath is set, so repos inside your dotfiles won't be saved automatically`);
    return;
  }

  const hooksDir = resolve(root, (await git(root, ["rev-parse", "--git-path", "hooks"])).stdout.trim());
  mkdirSync(hooksDir, { recursive: true });
  for (const hook of HOOKS) {
    const path = join(hooksDir, hook);
    const current = existsSync(path) ? readFileSync(path, "utf8") : null;
    if (current !== null && !current.includes(MARKER)) {
      log(`${color("[warn]", "yellow")} ${path} is not dot's, leaving it alone; repos inside your dotfiles may not sync`);
      continue;
    }
    const script = hookScript(hook);
    if (current !== script) writeFileSync(path, script, { mode: 0o755 });
  }
  // dot handles these, so silence git's lecture about them.
  await git(root, ["config", "advice.addEmbeddedRepo", "false"]);
}
