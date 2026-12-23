import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { tmpdir } from "node:os";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";

describe("submodules", () => {
  let root: string;
  let home: string;
  let repo: string;
  let env: Record<string, string | undefined>;

  function git(cwd: string, ...args: string[]): string {
    const result = Bun.spawnSync(["git", ...args], { cwd, env, stdout: "pipe", stderr: "pipe" });
    if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
    return result.stdout.toString().trim();
  }

  function createRepo(name: string, files: Record<string, string>, submodules: Record<string, string> = {}): string {
    const dir = join(root, name);
    mkdirSync(dir);
    git(dir, "init", "-q");
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(join(dir, path, ".."), { recursive: true });
      writeFileSync(join(dir, path), content);
    }
    for (const [path, url] of Object.entries(submodules)) git(dir, "submodule", "add", "-q", url, path);
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "init");
    return dir;
  }

  function dot(...args: string[]) {
    const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/index.ts"), ...args], {
      cwd: repo, env, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    return { exitCode: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "dot-submodule-test-"));
    home = join(root, "home");
    mkdirSync(home);
    env = {
      ...process.env,
      HOME: home,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: join(root, "gitconfig"), // XDG_CONFIG_HOME would still find the real one
      GIT_CONFIG_COUNT: "3",
      GIT_CONFIG_KEY_0: "protocol.file.allow", GIT_CONFIG_VALUE_0: "always",
      GIT_CONFIG_KEY_1: "user.name", GIT_CONFIG_VALUE_1: "test",
      GIT_CONFIG_KEY_2: "user.email", GIT_CONFIG_VALUE_2: "test@example.com",
    };

    const plugin = createRepo("plugin", { "plugin.lua": "-- plugin" });
    const nvim = createRepo("nvim", { "init.lua": "-- nvim" }, { "pack/plugin": plugin });
    const other = createRepo("other", { "other.txt": "other" });
    const origin = createRepo("origin", {
      "dot.toml": `
[whole]
link."config/nvim" = "~/.config/nvim"
postlink = "touch ~/postlinked"

[inside]
link."config/nvim/init.lua" = "~/init.lua"

[parent]
link."config" = "~/config"

[nested]
link."config/nvim/pack/plugin/plugin.lua" = "~/plugin.lua"

[plain]
link."zshrc" = "~/.zshrc"
`,
      zshrc: "# zsh",
    }, { "config/nvim": nvim, "unrelated": other });

    repo = join(root, "dotfiles");
    git(root, "clone", "-q", origin, repo);
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  test("clones a submodule, including nested ones, before linking it", () => {
    expect(existsSync(join(repo, "config/nvim/init.lua"))).toBe(false);
    const result = dot("-l", "whole");
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("cloned config/nvim");
    expect(readlinkSync(join(home, ".config/nvim"))).toBe(join(repo, "config/nvim"));
    expect(readFileSync(join(home, ".config/nvim/pack/plugin/plugin.lua"), "utf8")).toBe("-- plugin");
    expect(existsSync(join(repo, "unrelated/other.txt"))).toBe(false);
  });

  test("clones for a link to a file inside a submodule, also on install", () => {
    expect(dot("-i", "inside").exitCode).toBe(0);
    expect(readFileSync(join(home, "init.lua"), "utf8")).toBe("-- nvim");
  });

  test("clones submodules contained in a linked directory", () => {
    expect(dot("-l", "parent").exitCode).toBe(0);
    expect(readFileSync(join(home, "config/nvim/init.lua"), "utf8")).toBe("-- nvim");
  });

  test("clones a missing nested submodule without moving its checked out parent", () => {
    git(repo, "submodule", "update", "--init", "config/nvim");
    const nvim = join(repo, "config/nvim");
    git(nvim, "checkout", "-qb", "work");
    git(nvim, "commit", "-q", "--allow-empty", "-m", "local");
    writeFileSync(join(nvim, "init.lua"), "-- edited");
    const head = git(nvim, "rev-parse", "HEAD");

    expect(dot("-l", "nested").exitCode).toBe(0);
    expect(readFileSync(join(home, "plugin.lua"), "utf8")).toBe("-- plugin");
    expect(git(nvim, "rev-parse", "HEAD")).toBe(head);
    expect(git(nvim, "branch", "--show-current")).toBe("work");
    expect(readFileSync(join(nvim, "init.lua"), "utf8")).toBe("-- edited");
  });

  test("does not clone submodules for components that do not use them", () => {
    expect(dot("-l", "plain").exitCode).toBe(0);
    expect(existsSync(join(repo, "config/nvim/init.lua"))).toBe(false);
  });

  test("dry run reports the clone without doing it", () => {
    const result = dot("--dry-run", "-l", "whole");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("would clone submodule config/nvim");
    expect(existsSync(join(repo, "config/nvim/init.lua"))).toBe(false);
  });

  test("a failed clone fails the component and leaves the destination alone", () => {
    rmSync(join(root, "nvim"), { recursive: true });
    mkdirSync(join(home, ".config/nvim"), { recursive: true });
    writeFileSync(join(home, ".config/nvim/mine"), "keep");
    const result = dot("-i", "whole");
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("failed to clone submodule config/nvim");
    expect(readFileSync(join(home, ".config/nvim/mine"), "utf8")).toBe("keep");
    expect(existsSync(join(home, "postlinked"))).toBe(false);
  });

  test("links normally outside a git repository", () => {
    rmSync(join(repo, ".git"), { recursive: true });
    expect(dot("-l", "plain").exitCode).toBe(0);
    expect(existsSync(join(home, ".zshrc"))).toBe(true);
  });
});
