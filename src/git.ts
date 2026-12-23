export interface GitResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/**
 * Runs git in `cwd`. Git points hooks at the outer repo through GIT_* variables:
 * pass `isolated` when `cwd` is another repo, or git would act on the outer one.
 */
export async function git(cwd: string, args: string[], { isolated = false } = {}): Promise<GitResult> {
  const env = { ...process.env };
  if (isolated) {
    for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_PREFIX"]) delete env[key];
  }
  // git and ssh prompt for credentials on the controlling terminal, never on stdin,
  // so stdin is left untouched for whoever is piping into dot.
  const child = Bun.spawn(["git", ...args], { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

/** Submodule paths recorded in the index, relative to `dir`. Empty if `dir` is not in a git repo. */
export async function listSubmodules(dir: string): Promise<string[]> {
  const { exitCode, stdout } = await git(dir, ["ls-files", "--stage", "-z"]);
  if (exitCode !== 0) return [];
  return stdout
    .split("\0")
    .filter((entry) => entry.startsWith("160000 "))
    .map((entry) => entry.slice(entry.indexOf("\t") + 1));
}
