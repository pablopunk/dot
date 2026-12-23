import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { tmpdir } from "node:os";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { publishableUrl } from "../src/git-hooks";

describe("publishableUrl", () => {
  test("strips credentials and rejects local paths", () => {
    expect(publishableUrl("https://user:token@github.com/a/b.git\n")).toBe("https://github.com/a/b.git");
    expect(publishableUrl("https://token@github.com/a/b")).toBe("https://github.com/a/b");
    expect(publishableUrl("git@github.com:a/b.git")).toBe("git@github.com:a/b.git");
    expect(publishableUrl("ssh://git@github.com/a/b")).toBe("ssh://git@github.com/a/b");
    expect(publishableUrl("/home/me/b")).toBeNull();
    expect(publishableUrl("../b")).toBeNull();
    expect(publishableUrl("")).toBeNull();
  });
});

describe("git hooks", () => {
  let root: string;
  let env: Record<string, string | undefined>;
  let a: string;
  let b: string;

  function run(cwd: string, cmd: string[]) {
    const result = Bun.spawnSync(cmd, { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    return { exitCode: result.exitCode, stdout: result.stdout.toString().trim(), stderr: result.stderr.toString() };
  }
  function git(cwd: string, ...args: string[]): string {
    const result = run(cwd, ["git", ...args]);
    if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stdout}${result.stderr}`);
    return result.stdout;
  }
  const dot = (cwd: string, ...args: string[]) =>
    run(cwd, [process.execPath, join(import.meta.dir, "../src/index.ts"), ...args]);
  const submodules = (cwd: string) =>
    git(cwd, "ls-files", "--stage").split("\n").filter((l) => l.startsWith("160000")).map((l) => l.split("\t")[1]);
  const install = (cwd: string, name: string) =>
    git(cwd, "clone", "-q", "https://user:secret@example.test/plugin.git", `themes/${name}`);

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "dot-hooks-test-"));
    mkdirSync(join(root, "home"));
    const config: Record<string, string> = {
      "protocol.file.allow": "always",
      "user.name": "test",
      "user.email": "test@example.com",
      "init.defaultBranch": "main",
    };
    config[`url.${root}/plugin.insteadOf`] = "https://example.test/plugin.git";
    config[`url.${root}/plugin/.insteadOf`] = "https://user:secret@example.test/plugin.git";
    env = {
      ...process.env,
      HOME: join(root, "home"),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_COUNT: String(Object.keys(config).length),
    };
    Object.entries(config).forEach(([key, value], i) => {
      env[`GIT_CONFIG_KEY_${i}`] = key;
      env[`GIT_CONFIG_VALUE_${i}`] = value;
    });

    const plugin = join(root, "plugin");
    git(root, "init", "-q", plugin);
    writeFileSync(join(plugin, "v"), "1");
    git(plugin, "add", ".");
    git(plugin, "commit", "-qm", "1");
    writeFileSync(join(plugin, "v"), "2");
    git(plugin, "commit", "-qam", "2");

    git(root, "init", "-q", "--bare", "origin.git");
    a = join(root, "a");
    b = join(root, "b");
    git(root, "clone", "-q", "origin.git", a);
    mkdirSync(join(a, "themes"));
    writeFileSync(join(a, "themes/plain"), "plain");
    writeFileSync(join(a, "dot.toml"), `[themes]\nlink."themes" = "~/themes"\n`);
    git(a, "add", ".");
    git(a, "commit", "-qm", "init");
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  test("does not install hooks when there are no repos inside, or on dry run", () => {
    dot(a, "-l", "themes");
    expect(existsSync(join(a, ".git/hooks/pre-commit"))).toBe(false);
    install(a, "one");
    dot(a, "--dry-run", "-l", "themes");
    expect(existsSync(join(a, ".git/hooks/pre-commit"))).toBe(false);
  });

  test("syncs added, updated and removed repos between machines", () => {
    install(a, "one");
    expect(dot(a, "-l", "themes").exitCode).toBe(0);
    install(a, "two");
    git(a, "add", "-A");
    git(a, "commit", "-qm", "themes");
    expect(submodules(a)).toEqual(["themes/one", "themes/two"]);
    expect(readFileSync(join(a, ".gitmodules"), "utf8")).toContain("url = https://example.test/plugin.git");
    expect(readFileSync(join(a, ".gitmodules"), "utf8")).not.toContain("secret");
    expect(git(a, "status", "--porcelain")).toBe("");
    git(a, "push", "-q", "origin", "HEAD");

    // The other machine only runs dot.
    git(root, "clone", "-q", "origin.git", b);
    expect(dot(b, "-l", "themes").exitCode).toBe(0);
    expect(readFileSync(join(b, "themes/one/v"), "utf8")).toBe("2");

    install(a, "three");
    git(join(a, "themes/one"), "checkout", "-q", "HEAD~1");
    rmSync(join(a, "themes/two"), { recursive: true });
    git(a, "commit", "-qam", "change");
    expect(submodules(a)).toEqual(["themes/one", "themes/three"]);
    git(a, "push", "-q", "origin", "HEAD");

    git(b, "pull", "-q");
    expect(readFileSync(join(b, "themes/one/v"), "utf8")).toBe("1");
    expect(readFileSync(join(b, "themes/three/v"), "utf8")).toBe("2");
    expect(existsSync(join(b, "themes/two"))).toBe(false);
    expect(readdirSync(join(b, ".git/removed-submodules"))).toHaveLength(1);

    git(b, "commit", "-q", "--allow-empty", "-m", "later");
    expect(submodules(b)).toEqual(["themes/one", "themes/three"]);
    expect(git(b, "status", "--porcelain")).toBe("");
  });

  test("works with pull --rebase when there are local commits", () => {
    install(a, "one");
    dot(a, "-l", "themes");
    git(a, "commit", "-qm", "one", "--allow-empty");
    git(a, "push", "-q", "origin", "HEAD");
    git(root, "clone", "-q", "origin.git", b);
    dot(b, "-l", "themes");
    install(a, "two");
    git(a, "commit", "-qm", "two", "--allow-empty");
    git(a, "push", "-q", "origin", "HEAD");
    git(b, "commit", "-q", "--allow-empty", "-m", "local");
    git(b, "pull", "-q", "--rebase");
    expect(readFileSync(join(b, "themes/two/v"), "utf8")).toBe("2");
  });

  test("a repo without a usable remote is reported and does not block the commit", () => {
    install(a, "one");
    dot(a, "-l", "themes");
    git(join(a, "themes/one"), "remote", "remove", "origin");
    const result = run(a, ["git", "commit", "--allow-empty", "-m", "x"]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain("without a remote URL");
    expect(submodules(a)).toEqual([]);
  });

  test("keeps the user's own hooks and hooksPath", () => {
    install(a, "one");
    const hook = join(a, ".git/hooks/pre-commit");
    mkdirSync(join(a, ".git/hooks"), { recursive: true });
    writeFileSync(hook, "#!/bin/sh\necho mine\n");
    chmodSync(hook, 0o755);
    const result = dot(a, "-l", "themes");
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain("leaving it alone");
    expect(readFileSync(hook, "utf8")).toContain("echo mine");

    git(a, "config", "core.hooksPath", "custom");
    expect(dot(a, "-l", "themes").stderr).toContain("core.hooksPath is set");
    expect(existsSync(join(a, "custom"))).toBe(false);
  });
});
