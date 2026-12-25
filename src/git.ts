export interface GitResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

let repoEnvVars: string[] | undefined;

/** The variables that tie git to one repo. Settings passed as `git -c` are kept. */
function repoEnv(): string[] {
  repoEnvVars ??= Bun.spawnSync(["git", "rev-parse", "--local-env-vars"], { stdin: "ignore" })
    .stdout.toString().split("\n")
    .filter((name) => name && name !== "GIT_CONFIG_PARAMETERS" && name !== "GIT_CONFIG_COUNT");
  return repoEnvVars;
}

/**
 * Runs git in `cwd`. Git points hooks at the outer repo through GIT_* variables:
 * pass `isolated` when `cwd` is another repo, or git would act on the outer one.
 */
export async function git(cwd: string, args: string[], { isolated = false } = {}): Promise<GitResult> {
  const env = { ...process.env };
  if (isolated) {
    for (const key of [...repoEnv(), "GIT_PREFIX"]) delete env[key];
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
export async function listSubmodules(dir: string, options = {}): Promise<string[]> {
  return [...(await submoduleCommits(dir, options)).keys()];
}

/** Submodule path → the commit recorded for it in the index. */
export async function submoduleCommits(dir: string, options = {}): Promise<Map<string, string>> {
  const { exitCode, stdout } = await git(dir, ["ls-files", "--stage", "-z"], options);
  if (exitCode !== 0) return new Map();
  return new Map(
    stdout
      .split("\0")
      .filter((entry) => entry.startsWith("160000 "))
      .map((entry) => [entry.slice(entry.indexOf("\t") + 1), entry.split(" ")[1]])
  );
}
