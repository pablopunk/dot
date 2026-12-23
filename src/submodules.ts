import { color } from "./ui";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join, posix } from "node:path";
import { createLinks, type LinkResult, type RunOptions } from "./linker";

async function git(cwd: string, args: string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  // git and ssh prompt for credentials on the controlling terminal, never on stdin,
  // so stdin is left untouched for whoever is piping into dot.
  const child = Bun.spawn(["git", ...args], { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

/** Submodule paths recorded in the index, relative to `dir`. Empty if `dir` is not in a git repo. */
async function listSubmodules(dir: string): Promise<string[]> {
  const { exitCode, stdout } = await git(dir, ["ls-files", "--stage", "-z"]);
  if (exitCode !== 0) return [];
  return stdout
    .split("\0")
    .filter((entry) => entry.startsWith("160000 "))
    .map((entry) => entry.slice(entry.indexOf("\t") + 1));
}

function normalizeSource(src: string): string {
  return posix.normalize(src).replace(/\/+$/, "") || ".";
}

function contains(parent: string, child: string): boolean {
  return parent === "." || child === parent || child.startsWith(parent + "/");
}

/** True when there is nothing but (maybe) git metadata, e.g. never cloned or a checkout that failed. */
function isUnpopulated(path: string): boolean {
  if (!existsSync(path)) return true;
  return statSync(path).isDirectory() && readdirSync(path).every((entry) => entry === ".git");
}

/**
 * Clones the submodules that `sources` live in or contain. Submodules that already have
 * files are never updated, so local commits and branches are safe.
 * Returns an error message, or null on success.
 */
async function cloneSubmodules(
  component: string,
  sources: string[],
  dir: string,
  options: RunOptions,
  prefix = ""
): Promise<string | null> {
  for (const path of await listSubmodules(dir)) {
    const needed = sources.filter((src) => contains(path, src) || contains(src, path));
    if (needed.length === 0) continue;

    const absPath = join(dir, path);
    const label = prefix + path;

    if (!isUnpopulated(absPath)) {
      // Without its own .git, git would resolve to the parent repo.
      if (!existsSync(join(absPath, ".git"))) continue;
      const nested = needed.map((src) => (contains(src, path) ? "." : src.slice(path.length + 1)));
      const error = await cloneSubmodules(component, nested, absPath, options, `${label}/`);
      if (error) return error;
      continue;
    }

    if (options.dryRun) {
      if (options.report) process.stdout.write(`  ${color("[dry-run]", "yellow")} would clone submodule ${label}\n`);
      continue;
    }

    if (options.verbose) {
      process.stdout.write(`  ${color("[submodule]", "blue")} ${component}: cloning ${label}\n`);
    }
    const { exitCode, stderr } = await git(dir, ["submodule", "update", "--init", "--recursive", "--", path]);
    if (exitCode !== 0) return `failed to clone submodule ${label}: ${stderr.trim()}`;
    if (options.report) process.stdout.write(`    ${color("✓", "green")} cloned ${label}\n`);
  }
  return null;
}

/** Clones any submodules the links depend on, then creates the links. */
export async function linkComponent(
  component: string,
  links: Record<string, string[]>,
  repoDir: string,
  options: RunOptions
): Promise<LinkResult[]> {
  if (Bun.which("git")) {
    const reason = await cloneSubmodules(component, Object.keys(links).map(normalizeSource), repoDir, options);
    if (reason) {
      process.stderr.write(`  ${color("[error]", "red")} ${component}: ${reason}\n`);
      return [{
        component, src: repoDir, dest: "", success: false, failed: true,
        dryRun: false, skipped: false, backedUp: false, reason,
      }];
    }
  }
  return createLinks(component, links, repoDir, options);
}
