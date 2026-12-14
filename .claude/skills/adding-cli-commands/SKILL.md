---
name: adding-cli-commands
description: Use when adding, changing or removing a backfilllab CLI command, option, argument or its output. Covers where commands live, how output is routed, how errors become exit codes, and how to test commands in-process.
---

# Adding or changing CLI commands

## Read first

- `docs/architecture/overview.md` (module boundaries)
- `docs/architecture/decisions/0006-errors-exit-codes-and-output-streams.md`
- `src/cli/program.ts`, `src/cli/run.ts`, `test/unit/cli/program.test.ts`

## Steps

1. **Write the test first** in `test/unit/cli/`, using `runCli` from
   `test/support/cli.ts`, which runs the real program in-process:

   ```ts
   const result = await runCli(["<command>", "--flag", "value"]);

   expect(result).toEqual({
     exitCode: ExitCode.Success,
     stdout: "expected output\n",
     stderr: "",
   });
   ```

   Cover the success path, invalid usage (`ExitCode.Usage`) and every
   expected failure. Run it and watch it fail.

2. **Define the command** in `createProgram` (`src/cli/program.ts`), after
   the parent's `.configureOutput()` and `.exitOverride()` calls. Commander
   copies those settings to a subcommand when `.command()` creates it, so a
   subcommand added before them would call `process.exit` and bypass
   `runProgram`.

3. **Keep the action thin:** validate options, call a function in the
   owning feature module (`src/<module>/`), and render its result with
   `options.output.writeOut`. Business logic does not live in `src/cli/`.

4. **Fail correctly:**
   - throw `BackfillLabError` with a stable `code` (module-prefixed
     `SCREAMING_SNAKE_CASE`) and the right `exitCode` for anything the user
     can fix;
   - let unexpected errors propagate; `runProgram` reports them as bugs;
   - never `console.*`, never `process.exit()`, never read `process.env`.

5. **Keep stdout clean:** only command results go to stdout. Progress and
   diagnostics go to stderr through the logger.

6. Update the README command list if the change is user-facing, then run
   `pnpm verify`.

## Review checklist

- [ ] A test fails without the change and passes with it.
- [ ] Invalid input exits with code 2 and prints usage help to stderr.
- [ ] Expected failures print `error: <message> [<CODE>]` with no stack trace.
- [ ] Nothing but results is written to stdout.
- [ ] Help text (`description`, option descriptions) reads well in
      `pnpm dev <command> --help`.
