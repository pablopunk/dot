# Agent guidance

## Installer, shell, and terminal changes

- Preserve shell data-flow semantics. Do not suppress or replace stdin in a way that rewrites or steals input from a pipeline; shell precedence is part of the installer contract.
- Keep interactive and non-interactive execution explicit. A piped launcher may use the controlling terminal for prompts only when one exists. Fully headless usage must fail clearly or select an explicit non-interactive mode.
- Changes involving bootstrap, command execution, TTY/stdin handling, or installer ordering require a regression test covering the affected boundary. Include pipeline input, shell redirection, terminal fallback, and platform-specific process-launcher cases as applicable.
- For those changes, build the CLI and reproduce the reported invocation against the compiled binary in a pseudo-terminal. From a fixture directory containing `dot.toml`, use the host's PTY tool; on Linux, for example:

```bash
script -qec 'printf "mise\n" | ./dist/dot' /dev/null
printf "mise\n" | ./dist/dot
./dist/dot </dev/null
```

Assert that the first form permits prompt interaction and preserves the selected command's pipeline input, the second follows the piped-launcher behavior, and the final headless form fails clearly or uses an explicit non-interactive mode.

## Verification

dot is written in [Blood](https://blood-lang.org/); install the toolchain `package.blood` pins. Run the unit tests and the end-to-end suites against the compiled binary:

```bash
blood check
make test        # blood test: unit tests in src/*_tests.blood and inline test blocks
make e2e         # make build, then tests/e2e.sh, tests/submodules.sh, tests/git-sync.sh
```

`tests/e2e.sh` holds the stdin/TTY regression cases (pipeline input, shell redirection, terminal fallback, headless runs); add a case there for any change to that boundary.

When a change touches platform-specific launching, run `make build-all` on each platform you can reach: Blood links natively, so every release target builds on its own OS (CI does this in `.github/workflows/build.yml`). Cross-platform targets that cannot run on the current host are compile-only; state that honestly in the change summary and still run the focused runtime checks locally.

Use the existing README for normal CLI usage and `Makefile` targets rather than duplicating project behavior here.
