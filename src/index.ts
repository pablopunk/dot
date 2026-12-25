import { parseArgs } from "./cli";
import { parseConfig, resolveComponents } from "./config";
import { resolveComponentNames } from "./fuzzy";
import { runInteractive } from "./interactive";
import { installComponent, uninstallComponent } from "./installer";
import { linkComponent } from "./submodules";
import { setUpRepoSync, runGitHook } from "./git-hooks";
import { runPostInstall, runPostLink } from "./hooks";
import { exportDefaults, importDefaults } from "./defaults";
import { selfUpgrade } from "./upgrade";
import { detectOS } from "./utils";
import { color } from "./ui";
import { showCursor, clearScreen } from "./renderer";
import { openTerminalInput } from "./terminal";

const VERSION = process.env.DOT_VERSION || "dev";

function printHelp(): void {
  process.stdout.write(`
  dot — manage your dotfiles

  Usage:
    dot                          Interactive checklist (default)
    dot [flags...] [name...]     Bare names run full setup, like -i

  Actions (combinable, repeatable):
    -i, --install <name>         Run a component's full setup (fuzzy match)
    -u, --uninstall <name>       Uninstall component
    -l, --link <name>            Link files for component
    --postinstall <name>         Run postinstall hooks
    --postlink <name>            Run postlink hooks
    -e, --defaults-export        Export macOS defaults
    -I, --defaults-import        Import macOS defaults
    --list                       List all components
    --upgrade                    Self-upgrade binary

  Modifiers:
    --dry-run                    Preview only
    -v, --verbose                Verbose output

  Meta:
    -h, --help                   Show this help
    --version                    Show version

  Examples:
    dot omarchy neovim           Full setup for omarchy + neovim (fuzzy)
    dot -i zsh -i nvim -v        Install zsh + nvim, verbose
    dot -u zsh                   Uninstall zsh
    dot -l git                   Link git files
    dot --dry-run -i nvim        Preview nvim install

`);
}

function printVersion(): void {
  const ver = VERSION.startsWith("v") ? VERSION : `v${VERSION}`;
  process.stdout.write(`dot ${ver}\n`);
}

function printList(resolved: ReturnType<typeof resolveComponents>): void {
  process.stdout.write(`\n  Available components:\n\n`);
  for (const c of resolved) {
    const mgr = c.availableManager || (c.hasDefaults ? "defaults" : c.hasLinks ? "link-only" : "none");
    const mgrColor = c.availableManager && c.availableManager !== "any" ? "green"
      : c.availableManager === "any" ? "yellow"
      : "red";
    process.stdout.write(`  ${color(c.name.padEnd(20), "bold")} ${color(`[${mgr}]`, mgrColor)}\n`);
  }
  process.stdout.write(`\n`);
}

function printComponentStart(name: string): void {
  process.stdout.write(`\n  ${color(name, "bold")}\n`);
}

function warnNoInstallCommand(name: string): void {
  process.stdout.write(`  ${color("[warn]", "yellow")} ${name}: no install command available; continuing setup\n`);
}

export async function main(): Promise<void> {
  // Internal: how the git hooks dot installs call back into it.
  const hookFlag = process.argv.indexOf("--git-hook");
  if (hookFlag !== -1) {
    await runGitHook(process.argv[hookFlag + 1], process.argv.slice(hookFlag + 2));
    return;
  }

  // process.argv is [runtime, script, ...args]; parseArgs expects [program, ...args].
  const args = parseArgs(process.argv.slice(1));

  if (args.mode === "meta") {
    if (args.meta === "help") { printHelp(); return; }
    if (args.meta === "version") { printVersion(); return; }
    if (args.meta === "upgrade") {
      await selfUpgrade();
      return;
    }
    return;
  }

  let config;
  try {
    config = await parseConfig("dot.toml");
  } catch (e: any) {
    process.stderr.write(`${color("[error]", "red")} ${e.message}\n`);
    process.exit(1);
  }

  const os = detectOS();
  const resolved = resolveComponents(config, os);

  if (resolved.length === 0) {
    process.stdout.write(`${color("[warn]", "yellow")} No components found in config for this OS\n`);
    process.exit(0);
  }

  const isTty = process.stdin.isTTY ?? false;

  if (args.mode === "interactive") {
    const terminalInput = isTty ? null : openTerminalInput();
    if (!isTty) {
      if (!terminalInput) {
        process.stderr.write(`${color("[error]", "red")} Interactive mode requires a terminal. Use --install, --link, or --dry-run flags for non-interactive use.\n`);
        process.exit(1);
      }
    }

    let selected;
    try {
      selected = await runInteractive(resolved, terminalInput || process.stdin);
    } finally {
      terminalInput?.destroy();
    }
    if (selected.length === 0) {
      process.exit(0);
    }

    const action = args.interactiveAction;
    const options = { dryRun: args.dryRun, verbose: args.verbose, interactive: true, report: true };
    await setUpRepoSync(process.cwd(), options);

    for (const item of selected) {
      if (item.unavailable) continue;
      const comp = resolved.find((c: { name: string }) => c.name === item.name);
      if (!comp) continue;

      if (!action || action === "install") {
        if (comp.installCommand) {
          const result = await installComponent(comp.name, comp.installCommand, options, comp.availableManager || undefined);
          if (result.failed) {
            process.stderr.write(`  ${color("[error]", "red")} ${comp.name}: install failed\n`);
          }
        } else {
          warnNoInstallCommand(comp.name);
        }
      }

      if (!action || action === "install") {
        if (comp.hasDefaults && os === "mac") {
          await importDefaults(comp.defaults, process.cwd(), options);
        }
      }

      if (!action || action === "install" || action === "link") {
        if (comp.hasLinks) {
          await linkComponent(comp.name, comp.link, process.cwd(), options);
        }
      }

      if (!action || action === "install" || action === "postinstall") {
        if (comp.postinstall) {
          await runPostInstall(comp.name, comp.postinstall, options);
        }
      }

      if (!action || action === "install" || action === "postlink") {
        if (comp.postlink) {
          await runPostLink(comp.name, comp.postlink, options);
        }
      }

      if (action === "uninstall") {
        const uninstallCmd = Object.entries(comp.uninstall)[0];
        if (uninstallCmd) {
          const [, cmd] = uninstallCmd;
          await uninstallComponent(comp.name, cmd, options);
        }
      }
    }

    return;
  }

  if (args.mode === "direct") {
    const options = { dryRun: args.dryRun, verbose: args.verbose, interactive: isTty, report: true };
    const names = resolved.map((c: { name: string }) => c.name);

    if (args.list) {
      printList(resolved);
      return;
    }

    const hasOnlyModifiers = (
      !args.install.length &&
      !args.uninstall.length &&
      !args.link.length &&
      !args.postinstall.length &&
      !args.postlink.length &&
      !args.exportDefaults &&
      !args.importDefaults &&
      !args.list
    );

    if (hasOnlyModifiers) {
      process.stderr.write(`${color("[error]", "red")} No actions specified. Use --help for usage.\n`);
      process.exit(1);
    }

    if (args.install.length > 0 || args.link.length > 0) {
      await setUpRepoSync(process.cwd(), options);
    }

    const failures: string[] = [];

    if (args.uninstall.length > 0) {
      const { found, missing } = resolveComponentNames(args.uninstall, names);
      for (const m of missing) {
        process.stdout.write(`  ${color("[warn]", "yellow")} component not found: ${m}\n`);
      }
      for (const name of found) {
        printComponentStart(name);
        const comp = resolved.find((c: { name: string }) => c.name === name)!;
        const uninstallCmd = Object.entries(comp.uninstall)[0];
        if (!uninstallCmd) {
          process.stdout.write(`  ${color("[skip]", "dim")} ${name}: no uninstall command\n`);
          continue;
        }
        const [, cmd] = uninstallCmd;
        const result = await uninstallComponent(name, cmd, options);
        if (result.failed && !result.dryRun) failures.push(name);
      }
    }

    if (args.install.length > 0) {
      const { found, missing } = resolveComponentNames(args.install, names);
      for (const m of missing) {
        process.stdout.write(`  ${color("[warn]", "yellow")} component not found: ${m}\n`);
      }
      for (const name of found) {
        printComponentStart(name);
        const comp = resolved.find((c: { name: string }) => c.name === name)!;
        if (comp.installCommand) {
          const result = await installComponent(name, comp.installCommand, options, comp.availableManager || undefined);
          if (result.failed && !result.dryRun) {
            failures.push(name);
            continue;
          }
        } else {
          warnNoInstallCommand(name);
        }
        if (comp.hasDefaults && os === "mac") {
          const results = await importDefaults(comp.defaults, process.cwd(), options);
          if (results.some((result) => result.failed && !result.dryRun)) {
            failures.push(name);
            continue;
          }
        }
        if (comp.hasLinks) {
          const results = await linkComponent(name, comp.link, process.cwd(), options);
          if (results.some((result) => result.failed && !result.dryRun)) {
            failures.push(name);
            continue;
          }
        }
        if (comp.postinstall) {
          const result = await runPostInstall(name, comp.postinstall, options);
          if (result.failed && !result.dryRun) {
            failures.push(name);
            continue;
          }
        }
        if (comp.postlink) {
          const result = await runPostLink(name, comp.postlink, options);
          if (result.failed && !result.dryRun) {
            failures.push(name);
          }
        }
      }
    }

    if (args.importDefaults) {
      const allDefaults = Object.fromEntries(
        resolved
          .filter((c: { hasDefaults: boolean }) => c.hasDefaults)
          .flatMap((c: { defaults: Record<string, string> }) => Object.entries(c.defaults))
      );
      const results = await importDefaults(allDefaults, process.cwd(), options);
      for (const r of results) {
        if (r.failed && !r.dryRun) failures.push(r.domain);
      }
    }

    if (args.exportDefaults) {
      const allDefaults = Object.fromEntries(
        resolved
          .filter((c: { hasDefaults: boolean }) => c.hasDefaults)
          .flatMap((c: { defaults: Record<string, string> }) => Object.entries(c.defaults))
      );
      const results = await exportDefaults(allDefaults, process.cwd(), options);
      for (const r of results) {
        if (r.failed && !r.dryRun) failures.push(r.domain);
      }
    }

    if (args.link.length > 0) {
      const { found, missing } = resolveComponentNames(args.link, names);
      for (const m of missing) {
        process.stdout.write(`  ${color("[warn]", "yellow")} component not found: ${m}\n`);
      }
      for (const name of found) {
        printComponentStart(name);
        const comp = resolved.find((c: { name: string }) => c.name === name)!;
        if (comp.hasLinks) {
          const results = await linkComponent(name, comp.link, process.cwd(), options);
          for (const r of results) {
            if (r.failed && !r.dryRun) failures.push(name);
          }
        }
      }
    }

    if (args.postinstall.length > 0) {
      const { found, missing } = resolveComponentNames(args.postinstall, names);
      for (const m of missing) {
        process.stdout.write(`  ${color("[warn]", "yellow")} component not found: ${m}\n`);
      }
      for (const name of found) {
        printComponentStart(name);
        const comp = resolved.find((c: { name: string }) => c.name === name)!;
        if (comp.postinstall) {
          const result = await runPostInstall(name, comp.postinstall, options);
          if (result.failed && !result.dryRun) failures.push(name);
        }
      }
    }

    if (args.postlink.length > 0) {
      const { found, missing } = resolveComponentNames(args.postlink, names);
      for (const m of missing) {
        process.stdout.write(`  ${color("[warn]", "yellow")} component not found: ${m}\n`);
      }
      for (const name of found) {
        printComponentStart(name);
        const comp = resolved.find((c: { name: string }) => c.name === name)!;
        if (comp.postlink) {
          const result = await runPostLink(name, comp.postlink, options);
          if (result.failed && !result.dryRun) failures.push(name);
        }
      }
    }

    if (failures.length > 0) {
      process.stderr.write(`\n${color(`  ${failures.length} failure(s)`, "red")}\n`);
      process.exit(1);
    }

    process.stdout.write(`\n  ${color("✓", "green")} Done.\n`);
  }
}

export { VERSION };

if (import.meta.main) {
  main().catch((e) => {
    process.stderr.write(`Fatal: ${e.message}\n`);
    process.exit(1);
  });
}
