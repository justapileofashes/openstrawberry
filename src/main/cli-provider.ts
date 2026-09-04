/**
 * Running a local coding CLI as an agent's model.
 *
 * This is the only code in OpenStrawberry that starts a process, so the rules
 * are stated here in full and each one is enforced rather than assumed.
 *
 *   1. **No shell, ever.** The program is spawned with an argv array and
 *      `shell: false`. A shell is what turns a program name into a place where
 *      `;`, `|`, and `$(...)` mean something, and `requireCommand` already
 *      refuses those characters - but the charset is defence in depth behind
 *      this, not instead of it.
 *
 *   2. **The executable is allowlisted by name.** A user may point at a program
 *      anywhere on disk, because a CLI installed under a version manager is not
 *      on a predictable path - but the file's *base name* must be one of the
 *      tools this app ships support for. Configuring a path is the user's
 *      authorisation for that program; it is not authorisation for an arbitrary
 *      binary.
 *
 *   3. **The prompt goes in on stdin, never in argv.** Command lines are visible
 *      to any process listing on the machine, so a task typed into the composer
 *      would be readable by every other user on a shared box. stdin is not.
 *      argv carries fixed flags this file holds, and a model name the validator
 *      already constrained to characters that cannot spell one.
 *
 *   4. **The environment is rebuilt, not inherited.** `process.env` in this
 *      process holds whatever launched the app, which on a developer's machine
 *      routinely includes API keys for other services. A child gets a short
 *      fixed list of variables it cannot run without and nothing else.
 *
 *   5. **Execution is bounded** in time and in output, and killed on both.
 *
 *   6. **The invocation is the leanest one the tool offers.** A coding CLI
 *      started with no arguments comes up as if a person were about to sit in
 *      front of it: it loads the MCP servers, skills, plugins, hooks, and
 *      project memory its user configured for interactive work, mounts its whole
 *      built-in tool set, and then runs an agentic loop that resends all of that
 *      on every turn. None of that is what this adapter asked for, so all of it
 *      is context the user pays for and never sees. Each supported program is
 *      asked instead for exactly what this adapter uses: one non-interactive
 *      turn, no configuration, and no tools it was not given on purpose.
 *
 *   7. **The only tools are OpenStrawberry's own.** A run may be handed the
 *      browser, which arrives as one MCP server this application is hosting and
 *      nothing else: the tool's built-in set stays off, its own configured MCP
 *      servers stay ignored, and the allowlist names this server so a call is
 *      answered rather than waiting on a prompt no one can see. The file that
 *      carries the endpoint is named in argv; the token inside it is not,
 *      because of rule 3.
 */
import { existsSync } from "node:fs";
import { MCP_SERVER_NAME } from "../shared/mcp.js";
import type { ProviderErrorCode, ProviderResult } from "../shared/provider-request.js";

/** How long a local tool may run before it is killed. */
export const CLI_TIMEOUT_MS = 120_000;

/**
 * The budget when the run was handed the browser.
 *
 * A one-shot call is a single turn, and two minutes is generous for one. A run
 * with tools is a loop by construction - read a page, decide, navigate, read
 * again - and several of those turns stop dead waiting for a person to answer an
 * approval. Killing that at the one-shot budget would report a timeout for a run
 * whose only fault was that the user had not looked at the screen yet.
 */
export const CLI_BROWSER_TIMEOUT_MS = 600_000;

/** How much output is kept. Past this the process is killed. */
export const MAX_CLI_OUTPUT_BYTES = 1024 * 1024;

/**
 * Programs this app ships support for.
 *
 * The allowlist is on the base name, so `/opt/homebrew/bin/claude` and
 * `C:\tools\claude.exe` are both the tool called `claude`, and something else
 * renamed to sit at a configured path is not.
 */
export const ALLOWED_CLI_PROGRAMS: readonly string[] = [
  "claude",
  "codex",
  "opencode",
  "gemini",
  "qwen",
  // Listed, and deliberately without an invocation. See the note on the
  // invocation table for why Kimi Code cannot currently be driven from here.
  "kimi"
];

/**
 * Environment variables a child is given.
 *
 * Everything a program needs to find itself and write a temporary file, and
 * nothing that carries a secret. Notably absent: every `*_API_KEY`, `*_TOKEN`,
 * and `AWS_*` variable that a developer's shell is likely to hold.
 */
const INHERITED_ENV: readonly string[] = [
  "PATH",
  "Path",
  "HOME",
  "USERPROFILE",
  "SystemRoot",
  "windir",
  "TEMP",
  "TMP",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "COMSPEC",
  "PATHEXT"
];

/**
 * How one program is asked for a single plain answer.
 *
 * `args` is a constant. Nothing a user typed reaches it, so the table can be
 * read as the complete command line the app will ever build, and reviewed for
 * what it turns off without reasoning about the caller.
 */
interface CliInvocation {
  readonly args: readonly string[];
  /** The flag that names a model, for a tool that takes one. */
  readonly modelFlag: string | null;
  /**
   * The invocation to use instead when the run has the browser. Null for a
   * program that has no checked way to be handed one server and only that one.
   */
  readonly browser: BrowserInvocation | null;
}

/**
 * How one program is handed exactly one MCP server and no other tool.
 *
 * `args` replaces the lean list rather than extending it, because the two are
 * not compatible: the flag that turns a coding CLI's whole configuration off
 * turns its MCP servers off with it, including one named on the command line.
 * Writing the whole line out is what makes that readable.
 */
interface BrowserInvocation {
  readonly args: readonly string[];
  /** The flag the session config file's path follows. */
  readonly configFlag: string;
}

/**
 * The lean invocation for each program that has one.
 *
 * Only tools whose flags have been checked against the installed CLI appear
 * here, because a guessed flag does not degrade a route, it breaks it: an
 * unrecognised option makes the tool exit non-zero before it does any work, and
 * the run reports a command that failed rather than an answer.
 *
 * A program that is absent from this table is **refused**, by
 * `hasCheckedInvocation` above, rather than spawned bare. The reasoning for that
 * is written out there; the short version is that a bare spawn of a coding CLI
 * is a terminal interface nobody can see, not a fallback. Adding a row here is
 * therefore the whole of what it takes to turn a listed provider on, and the
 * refusal names that as the reason so nobody has to guess.
 *
 * "Checked" is two different strengths here, and each entry says which it has.
 * The strong one is a tool that was run through this adapter and answered. The
 * weaker one is a tool whose flags were run through this adapter and observably
 * parsed and took effect, where something other than the flags stopped the run.
 * The weaker one still clears the bar this rule exists for - the failure it
 * guards against is an unrecognised option - but it is not the same claim, and
 * writing them down as though they were is how a table like this rots.
 *
 * What the flags buy, in both entries: no MCP servers, no skills or plugins, no
 * hooks, no project memory, no session written to disk, and no tools. That last
 * one is also what holds the call to a single turn, since a tool call is the
 * only thing that would send the tool round again with the whole context
 * resent - and a tool that cannot call a tool cannot touch the machine while it
 * answers, which is the posture every browser action here already has.
 *
 * Claude Code's empty tool list is written `--tools=` rather than as a separate
 * empty argument: its parser reads a trailing empty argv entry as a missing one
 * and refuses the flag.
 */
export const CLI_INVOCATIONS: Readonly<Record<string, CliInvocation>> = {
  claude: {
    args: [
      "--print",
      "--safe-mode",
      "--strict-mcp-config",
      "--no-session-persistence",
      // Moves per-machine detail out of the system prompt, so repeated runs from
      // this app share a prefix the provider can serve from cache.
      "--exclude-dynamic-system-prompt-sections",
      "--tools="
    ],
    modelFlag: "--model",
    /*
     * `--safe-mode` is absent here, and its absence is the whole reason this is
     * a second list rather than three more flags appended to the first. It
     * disables every customisation the tool has, and MCP servers are one of
     * them - including a server named by `--mcp-config` on the same command
     * line. Checked against the installed CLI rather than reasoned about: with
     * it, the endpoint this app is hosting is never contacted at all.
     *
     * What replaces it is the same refusals stated one at a time.
     * `--strict-mcp-config` ignores every MCP server the user configured, so the
     * only one loaded is this application's. `--setting-sources=` loads no user,
     * project, or local settings, which is where hooks and plugins are named.
     * `--disable-slash-commands` drops skills. `--tools=` leaves the built-in set
     * empty, so the file system and the shell stay out of reach and the browser
     * is the only thing the run can touch.
     *
     * `--allowedTools` names the server rather than each tool: a tool that is
     * not pre-allowed raises a permission prompt, and in a non-interactive run
     * there is nobody at that prompt. The consent that matters is not skipped by
     * this - it is moved to where the user can actually see it, which is
     * OpenStrawberry's own approval gate, on the far side of the socket.
     */
    browser: {
      args: [
        "--print",
        "--strict-mcp-config",
        "--setting-sources=",
        "--disable-slash-commands",
        "--no-session-persistence",
        "--exclude-dynamic-system-prompt-sections",
        "--tools=",
        "--allowedTools",
        `mcp__${MCP_SERVER_NAME}`
      ],
      configFlag: "--mcp-config"
    }
  },
  codex: {
    args: [
      // Without this the tool comes up as a full-screen interactive session and
      // sits there until the timeout kills it.
      "exec",
      "--ignore-user-config",
      "--ignore-rules",
      // The working directory is a scratch folder, which is not a repository.
      "--skip-git-repo-check",
      "--ephemeral",
      // Codex has no way to run with no tools at all, so the next best thing is
      // a sandbox that cannot write.
      "--sandbox",
      "read-only"
    ],
    modelFlag: "--model",
    /*
     * Codex reads its MCP servers from `config.toml` and takes no flag naming a
     * config file, so the only way to hand it one would be `-c` overrides in
     * argv - which would put the session's bearer token on a command line every
     * process listing on the machine can read. Rule 3 is not negotiable for a
     * convenience, so this route runs without the browser until the tool offers
     * a way that does not require it.
     */
    browser: null
  },
  /*
   * Run through this adapter and answered: exit 0 with the reply on stdout,
   * having read the prompt from stdin. `run` is the tool's own non-interactive
   * entry point, and its absence is the whole problem it solves - bare
   * `opencode` is documented as "start opencode tui", so this route previously
   * launched a terminal interface nobody could see and sat there.
   *
   * `--pure` loads no external plugins, which is the same refusal the other two
   * entries make with their own spelling.
   *
   * Worth knowing: a prompt of four words took 74 seconds end to end on the
   * machine this was measured on. `CLI_TIMEOUT_MS` is two minutes, so the
   * budget for anything resembling real work is thinner here than the number
   * suggests.
   */
  opencode: {
    args: ["run", "--pure"],
    modelFlag: "--model",
    browser: null
  },
  /*
   * Flags checked, behaviour not. Each option below was accepted by the
   * installed CLI and observably took effect - the first run reported the
   * approval mode being overridden because the working directory is untrusted,
   * and adding `--skip-trust` removed that - but no run reached a model, so
   * "this produces one non-interactive answer" is unverified. The account this
   * was checked on cannot authenticate with this client at all, which is a
   * property of the account rather than of these arguments.
   *
   * It is entered anyway because the alternative is worse rather than safer:
   * `gemini` documents itself as interactive by default, so the bare spawn this
   * replaces comes up as a terminal interface and waits until the timeout kills
   * it. The rule above exists to stop a guessed flag breaking a working route,
   * and there is no working route here to break.
   *
   * `--prompt=` is written joined for the same reason `--tools=` is above: a
   * separate empty argv entry is the shape a parser is most likely to read as a
   * missing value.
   */
  gemini: {
    args: ["--prompt=", "--output-format", "text", "--approval-mode", "plan", "--skip-trust"],
    modelFlag: "--model",
    browser: null
  },
  /*
   * Flags checked, behaviour not - the weaker of the two strengths described
   * above, and the same standing the Gemini entry has.
   *
   * What was verified against the installed v0.22.3: `--version` answers with
   * exit 0, and every flag below is accepted and observably takes effect -
   * `--safe-mode` prints its own banner saying customisations are disabled. What
   * was not verified is a run reaching a model: this machine has no Qwen auth
   * configured at all, and the tool refuses non-interactive work without it.
   *
   * That refusal is not caused by the flags, which is the thing worth checking
   * before blaming them. `--safe-mode` disables settings, and settings are where
   * auth lives, so it was the obvious suspect - but the same "No auth type is
   * selected" refusal appears with the flag removed, and there is no
   * `~/.qwen/settings.json` or `oauth_creds.json` on the machine at all. The
   * account is unconfigured; the arguments are fine.
   *
   * Qwen Code is a Gemini CLI fork and the temptation was to copy the entry
   * above wholesale. That would have broken the route. `qwen --help` on the
   * installed v0.22.3 offers no `--approval-mode` and no `--skip-trust`, and an
   * unrecognised option makes the tool exit non-zero before it does any work -
   * which is the exact failure the check-it-first rule exists to prevent, and it
   * would have arrived looking like the provider being down.
   *
   * What it does offer is `--safe-mode`, documented on the binary as disabling
   * context files, hooks, extensions, skills, and MCP servers. That is the whole
   * of the refusal the other entries assemble from several flags, in one. There
   * is no browser invocation here for the same reason it is absent from Claude
   * Code's lean list: `--safe-mode` turns MCP servers off, so a server named
   * alongside it would never be contacted.
   *
   * `--prompt=` is written joined for the reason the Gemini entry gives, and the
   * prompt itself travels on stdin - which this tool documents rather than
   * merely tolerates: "Prompt. Appended to input on stdin (if any)."
   */
  qwen: {
    args: ["--prompt=", "--output-format", "text", "--safe-mode"],
    modelFlag: "--model",
    browser: null
  }
  /*
   * `kimi` is absent, and its absence is a decision rather than an omission.
   *
   * Kimi Code v0.39.1 is a real non-interactive CLI - `--version` answers, and
   * `--prompt <text> --output-format text` parses, loads a model, and would
   * answer on an authenticated machine. It was installed and checked. What it
   * has no form of is a prompt on stdin:
   *
   *   - `--prompt ""` and `--prompt=` are both refused with "Prompt cannot be
   *     empty", so there is no empty-value spelling that falls through to stdin
   *     the way Gemini's and Qwen's do.
   *   - `-p -`, `--prompt -`, and `--prompt /dev/stdin` all behave identically
   *     to each other and to any other short string, which is what being read as
   *     a literal one-character prompt looks like. Nothing reads the pipe.
   *
   * That leaves the prompt in argv as the only route, and rule 3 at the top of
   * this file forbids it: a command line is readable by every process listing on
   * the machine, so a task someone typed into the composer would be legible to
   * every other user on a shared box. The same rule already costs Codex its
   * browser tools, and it is not weakened for a second provider.
   *
   * So this route refuses, honestly and immediately, until the tool offers a way
   * that does not require it. `kimi acp` - an Agent Client Protocol server over
   * stdio - is the shape that would qualify, and is a transport rather than a
   * row in this table.
   */
};

/**
 * How each program is asked what version it is.
 *
 * The cheapest true question there is: it starts the tool, proves the file is
 * one this machine can execute, and costs no session, no key, and no tokens.
 *
 * Same rule as the table above - a program appears here only once the flag has
 * been checked against the real CLI, because a probe that fails on a wrong flag
 * would report a working tool as broken, which is worse than not probing. The
 * four here were each run and each answered with a version and exit 0. For the
 * rest, finding the executable is the whole check.
 */
export const CLI_VERSION_ARGS: Readonly<Record<string, readonly string[]>> = {
  claude: ["--version"],
  codex: ["--version"],
  gemini: ["--version"],
  opencode: ["--version"],
  // Checked against the installed v0.22.3: prints the version and exits 0.
  qwen: ["--version"]
};

/** How long a version check may take. Well under the settings dialog's own wait. */
export const CLI_PROBE_TIMEOUT_MS = 15_000;

/**
 * Whether a program can be handed the browser.
 *
 * Asked before a session is opened, so a route that cannot use one never mints a
 * token, never writes a config file, and never binds a socket.
 */
export function supportsBrowserTools(command: string): boolean {
  return invocationFor(command)?.browser != null;
}

/**
 * The table entry for a command, by its own keys only.
 *
 * `CLI_INVOCATIONS[name]` would also answer for every name on
 * `Object.prototype`, so a command whose base name is `constructor` or
 * `toString` looks up to a function rather than to `undefined`. Every caller
 * here is behind `isAllowedCommand`, which no such name passes, so this is not
 * reachable today - it is written this way so that stays true of a caller added
 * later, since the two questions this feeds are "may the browser be handed
 * over" and "may this program be run at all".
 */
function invocationFor(command: string): CliInvocation | undefined {
  const name = programName(command);
  return Object.hasOwn(CLI_INVOCATIONS, name) ? CLI_INVOCATIONS[name] : undefined;
}

/**
 * Whether this build knows how to ask a program for one answer.
 *
 * The table above is the whole of that knowledge, so this is a lookup - but it
 * is the difference between a route that works and one that hangs, which is why
 * it is a named question rather than an implicit `undefined` a caller might not
 * notice.
 *
 * A program with no entry used to be spawned bare, on the reasoning that a
 * guessed flag breaks a route while no flags at all leaves it as it was. That
 * reasoning does not survive contact with this class of tool. Every one of the
 * four entries above needed an explicit flag to produce a single answer, and for
 * two of them the bare spawn it replaced was *measured*: `opencode` documents
 * itself as "start opencode tui", and `gemini` is interactive by default. Both
 * came up as a terminal interface nobody could see and sat there until the
 * timeout killed them. A bare spawn is not a working fallback for a coding CLI;
 * it is a two-minute wait ending in `timeout`, which reads to a user as the tool
 * being broken rather than as this app not knowing how to drive it.
 *
 * So an unchecked program is refused, and refused immediately. That is the same
 * choice `os-cipher.ts` makes about encryption it cannot vouch for: say so,
 * rather than proceed and hand back something that looks like a result.
 */
export function hasCheckedInvocation(command: string): boolean {
  return invocationFor(command) !== undefined;
}

/**
 * Whether a model name may be placed in argv.
 *
 * `requireModelId` has already constrained this at the IPC boundary, and this
 * charset is the same one - checked again here because the rule that matters is
 * that a value cannot be read as a flag, and a rule enforced only where it was
 * first written is one a later caller can walk around. A name must open with a
 * letter or digit, so no spelling of it begins with a dash.
 */
export function isPassableModel(model: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,95}$/u.test(model);
}

/**
 * The argv one call is made with.
 *
 * Empty for a program with no entry in the table, which is the bare spawn this
 * module did before. A model is appended only when the tool takes one, one was
 * named, and the name cannot be read as a flag; anything else falls back to the
 * tool's own default rather than refusing the run over a setting.
 *
 * A config path selects the browser invocation. It is the only value here that
 * is not a constant of this file, and it is a path this application minted under
 * its own data directory - never anything a user or a model typed.
 */
export function cliArguments(
  command: string,
  model: string | null,
  mcpConfigPath: string | null = null
): readonly string[] {
  const invocation = invocationFor(command);
  if (invocation === undefined) return [];

  const browser = invocation.browser;
  const base: readonly string[] =
    mcpConfigPath === null || browser === null
      ? invocation.args
      : [...browser.args, browser.configFlag, mcpConfigPath];

  const named = (model ?? "").trim();
  if (invocation.modelFlag === null || named.length === 0 || !isPassableModel(named)) {
    return base;
  }

  return [...base, invocation.modelFlag, named];
}

/** The base name of a program path, without a Windows executable extension. */
export function programName(command: string): string {
  const segments = command.split(/[/\\]/u);
  const base = segments[segments.length - 1] ?? "";
  return base.replace(/\.(exe|cmd|bat|com)$/iu, "").toLowerCase();
}

/** Whether a configured command names a program this app supports. */
export function isAllowedCommand(command: string): boolean {
  const name = programName(command.trim());
  return name.length > 0 && ALLOWED_CLI_PROGRAMS.includes(name);
}

/* -------------------------------------------------------------------------- */
/* Finding the program                                                         */
/* -------------------------------------------------------------------------- */

/**
 * Why this section exists at all.
 *
 * `spawn` with `shell: false` on Windows will not start any of these tools, and
 * the reason is not obvious from either side of the call. npm installs a CLI as
 * a `.cmd` shim rather than as an executable, and:
 *
 *   - `spawn("codex")` fails with ENOENT, because a shell-less spawn does no
 *     PATHEXT lookup and there is no file called exactly `codex`.
 *   - `spawn("C:\\...\\codex.cmd")` *throws* EINVAL, because Node refuses to
 *     start a batch file without a shell - the fix for CVE-2024-27980, where
 *     `cmd.exe` reparsed arguments the caller believed it had passed safely.
 *
 * Both land as `command-failed` with nothing said about which. Measured on a
 * Windows machine with all four tools installed, only Claude Code started, and
 * only because its installer ships a real `claude.exe`.
 *
 * `shell: true` would fix it and is not available here: it hands the whole
 * command line back to `cmd.exe` to re-parse, which is exactly what rule 1
 * refuses. So the program is resolved to a real file first, and a batch shim is
 * run by naming `cmd.exe` as the program and passing a line this file built and
 * checked - never by letting Node assemble one.
 *
 * Nothing in here runs on macOS or Linux, where a shell-less spawn already does
 * the right thing: it searches PATH itself and honours a shebang.
 */

/**
 * Extensions this app will start, in the order it prefers them.
 *
 * Deliberately a fixed list rather than the machine's `PATHEXT`, which also
 * names `.VBS`, `.JS`, `.WSH`, and `.MSC` - none of which is a thing to launch
 * because it happened to be sitting on PATH under a supported name. A real
 * binary is preferred to a shim when both exist, since it needs no interpreter.
 */
export const WINDOWS_EXECUTABLE_EXTENSIONS: readonly string[] = [
  ".exe",
  ".com",
  ".cmd",
  ".bat"
];

/** The extensions that need `cmd.exe` to run them. */
const BATCH_EXTENSIONS: readonly string[] = [".cmd", ".bat"];

/**
 * What this module needs to know about the machine to find a program.
 *
 * Injected as one object for the same reason `spawn` is: resolution is most of
 * the logic here, and a test that cannot vary the platform can only ever check
 * the platform it happens to run on.
 */
export interface ExecutableProbe {
  /** `process.platform`. Only `win32` changes anything. */
  readonly platform: string;
  readonly pathValue: string;
  /** Where `cmd.exe` is. Falls back to the name, which PATH will resolve. */
  readonly comspec: string;
  readonly exists: (candidate: string) => boolean;
}

/** The real machine, for a caller that has no reason to describe one. */
export function systemProbe(
  source: Readonly<Record<string, string | undefined>> = process.env
): ExecutableProbe {
  return {
    platform: process.platform,
    pathValue: source["PATH"] ?? source["Path"] ?? "",
    comspec: source["COMSPEC"] ?? "cmd.exe",
    exists: (candidate) => existsSync(candidate)
  };
}

export interface ResolvedExecutable {
  readonly file: string;
  /** `batch` is a shim that only `cmd.exe` can start. */
  readonly kind: "binary" | "batch";
}

/** Whether a command names a location rather than a program to look up. */
function isPathLike(command: string): boolean {
  return command.includes("/") || command.includes("\\");
}

function extensionOf(file: string): string {
  const base = file.slice(Math.max(file.lastIndexOf("/"), file.lastIndexOf("\\")) + 1);
  const dot = base.lastIndexOf(".");
  return dot <= 0 ? "" : base.slice(dot).toLowerCase();
}

function join(directory: string, name: string, windows: boolean): string {
  if (directory.endsWith("\\") || directory.endsWith("/")) return `${directory}${name}`;
  return `${directory}${windows ? "\\" : "/"}${name}`;
}

/**
 * Finds the file a command actually names.
 *
 * On Windows this is a PATH search with the extension list above appended,
 * which is the lookup `cmd.exe` does and a shell-less spawn does not. A command
 * that already names a directory is not searched for elsewhere - it is a
 * location the user gave, and looking somewhere else for a program of the same
 * name would quietly run a different one.
 *
 * On every other platform the answer is a plain PATH search with no extensions,
 * used as *evidence* that a tool is installed rather than to rewrite the spawn:
 * `execvp` already does this correctly, including for a shebang script, so
 * substituting a path there would replace working behaviour with this file's
 * imitation of it.
 */
export function resolveExecutable(
  command: string,
  probe: ExecutableProbe
): ResolvedExecutable | null {
  const named = command.trim();
  if (named.length === 0) return null;

  const windows = probe.platform === "win32";
  const separator = windows ? ";" : ":";
  const extensions = windows ? WINDOWS_EXECUTABLE_EXTENSIONS : [""];

  const directories = isPathLike(named)
    ? [null]
    : probe.pathValue.split(separator).filter((entry) => entry.trim().length > 0);

  const kindOf = (file: string): "binary" | "batch" =>
    BATCH_EXTENSIONS.includes(extensionOf(file)) ? "batch" : "binary";

  for (const directory of directories) {
    const stem = directory === null ? named : join(directory.trim(), named, windows);

    // A command that already carries a runnable extension is taken as written,
    // so `claude.cmd` is not searched for as `claude.cmd.exe`.
    if (windows && WINDOWS_EXECUTABLE_EXTENSIONS.includes(extensionOf(stem))) {
      if (probe.exists(stem)) return { file: stem, kind: kindOf(stem) };
      continue;
    }

    for (const extension of extensions) {
      const candidate = `${stem}${extension}`;
      if (probe.exists(candidate)) return { file: candidate, kind: kindOf(candidate) };
    }

    // A path the user gave that exists with no extension at all: unusual, but a
    // binary is a binary, and refusing it would be this file being clever about
    // a file the user pointed at directly.
    if (windows && directory === null && probe.exists(stem)) {
      return { file: stem, kind: "binary" };
    }
  }

  return null;
}

/**
 * Characters that would let an argument mean something to `cmd.exe`.
 *
 * The line built below is passed verbatim, so nothing Node does will quote
 * these away. Every value that reaches it is either a constant from the table
 * above, a model name the validator already restricted to a charset that
 * contains none of these, or a path this application minted under its own data
 * directory - so in practice this rejects nothing, and it is here so that
 * staying true is checked rather than assumed.
 */
const CMD_UNSAFE = /["<>|&^%!()\r\n\u0000]/u;

/**
 * One command line for `cmd.exe /c`, or null if any part of it is unsafe.
 *
 * Every token is quoted, including ones with no space in them: unquoted,
 * `cmd.exe` treats `=`, `,`, and `;` as argument separators when a batch file
 * forwards `%*`, which is exactly what an npm shim does. The whole line is then
 * wrapped in one more pair, which is the form `/s` expects - it strips the
 * outer pair and takes the rest literally.
 */
export function windowsCommandLine(
  file: string,
  args: readonly string[]
): string | null {
  const parts: string[] = [];

  for (const token of [file, ...args]) {
    if (CMD_UNSAFE.test(token)) return null;
    parts.push(`"${token}"`);
  }

  return `"${parts.join(" ")}"`;
}

/** How a child is actually started, once the machine has been accounted for. */
export interface SpawnPlan {
  readonly file: string;
  readonly args: readonly string[];
  /**
   * True when `args` is a pre-built `cmd.exe` line that Node must pass through
   * untouched. Node's own quoting would escape the quotes this file added.
   */
  readonly verbatim: boolean;
}

export type SpawnPlanOutcome =
  | { readonly ok: true; readonly plan: SpawnPlan }
  | { readonly ok: false; readonly code: ProviderErrorCode };

/**
 * Turns a configured command into something that will actually start.
 *
 * The allowlist is applied twice on purpose. Once against what the user
 * configured, before anything is looked up, and once against the file the
 * search settled on - because on Windows it is PATH that decides which file a
 * bare name refers to, and the first check cannot know what that will be.
 */
export function spawnPlanFor(
  command: string,
  args: readonly string[],
  probe: ExecutableProbe
): SpawnPlanOutcome {
  if (probe.platform !== "win32") {
    // Unchanged from before this function existed: `execvp` resolves the name.
    return { ok: true, plan: { file: command, args, verbatim: false } };
  }

  const resolved = resolveExecutable(command, probe);
  if (resolved === null) return { ok: false, code: "command-missing" };
  if (!isAllowedCommand(resolved.file)) return { ok: false, code: "command-not-allowed" };

  if (resolved.kind === "binary") {
    return { ok: true, plan: { file: resolved.file, args, verbatim: false } };
  }

  const line = windowsCommandLine(resolved.file, args);
  if (line === null) return { ok: false, code: "command-not-allowed" };

  /*
   * `/d` skips any AutoRun command the machine has configured, which would
   * otherwise run before the tool does. `/s` fixes how the quoted line below is
   * read. `/c` runs it and exits.
   */
  return {
    ok: true,
    plan: {
      file: probe.comspec.length > 0 ? probe.comspec : "cmd.exe",
      args: ["/d", "/s", "/c", line],
      verbatim: true
    }
  };
}

/**
 * The environment a child is given.
 *
 * Built from a fixed list rather than filtered from `process.env`, so a variable
 * added to the parent later is absent by default rather than present until
 * someone remembers to exclude it.
 */
export function childEnvironment(
  source: Readonly<Record<string, string | undefined>>
): Record<string, string> {
  const environment: Record<string, string> = {};

  for (const name of INHERITED_ENV) {
    const value = source[name];
    if (typeof value === "string" && value.length > 0) environment[name] = value;
  }

  return environment;
}

/** One running child, as this module needs it. */
export interface SpawnedProcess {
  readonly stdout: { readonly on: (event: "data", handler: (chunk: Uint8Array) => void) => void };
  readonly stderr: { readonly on: (event: "data", handler: (chunk: Uint8Array) => void) => void };
  readonly stdin: { readonly end: (text: string) => void };
  readonly on: (
    event: "close" | "error",
    handler: (codeOrError: number | null | Error) => void
  ) => void;
  readonly kill: () => void;
}

/** The spawn call, injected so the whole path is testable without a process. */
export type SpawnPort = (
  command: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly env: Record<string, string>;
    readonly shell: false;
    readonly windowsHide: true;
    /**
     * Set only when `command` is `cmd.exe` and `args` is a line this module
     * built and checked. Node would otherwise re-quote it and the shim would
     * receive the quotes rather than the arguments inside them.
     */
    readonly windowsVerbatimArguments?: boolean;
  }
) => SpawnedProcess;

export interface CliCallOptions {
  /** Already validated by `requireCommand`; re-checked against the allowlist. */
  readonly command: string;
  readonly prompt: string;
  /** Overrides the tool's own default, when it takes one. Null leaves it alone. */
  readonly model?: string | null;
  /** A neutral directory. Never a user's documents or the app's own install. */
  readonly cwd: string;
  readonly spawn: SpawnPort;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly signal?: AbortSignal;
  /** Injected so the timeout is testable without waiting. */
  readonly timeoutMs?: number;
  /**
   * The MCP session config to hand the tool, or null for a call with no tools.
   *
   * Supplying one both selects the browser invocation and lifts the time budget,
   * because those two facts are the same fact: a run with tools is a loop, and a
   * loop that stops for a person's decision is not a hung one.
   */
  readonly mcpConfigPath?: string | null;
  /**
   * The machine to resolve the program against. Defaults to the real one.
   *
   * Only Windows uses it, and only to find the file a bare name refers to.
   */
  readonly probe?: ExecutableProbe;
}

/**
 * Runs a local CLI and returns what it printed.
 *
 * Never throws. Every outcome - refused, missing, failed to start, exited
 * badly, timed out, cancelled, silent - is a code the caller turns into wording
 * it holds. stderr is captured to decide success but is deliberately *not*
 * returned: a tool's diagnostics are not something to put in a run log unread,
 * and they can echo whatever was on stdin.
 */
export async function callCli(options: CliCallOptions): Promise<ProviderResult> {
  if (!isAllowedCommand(options.command)) {
    return { ok: false, code: "command-not-allowed" };
  }

  // Refused before anything is started. A program this build cannot ask for one
  // answer would be spawned into its own terminal interface and wait there until
  // the timeout, so the run is told now rather than in two minutes.
  if (!hasCheckedInvocation(options.command)) {
    return { ok: false, code: "command-unsupported" };
  }

  // A config path is only honoured for a program that has a checked browser
  // invocation, so a caller cannot hand one to a tool that would read it as a
  // stray argument.
  const mcpConfigPath =
    options.mcpConfigPath != null && supportsBrowserTools(options.command)
      ? options.mcpConfigPath
      : null;

  return runChild({
    command: options.command,
    /*
     * argv is the fixed invocation from the table above, which is not assembled
     * from anything a user typed - the one value that comes from settings is a
     * model name, and it arrives having already been constrained to characters
     * that cannot spell a flag.
     */
    args: cliArguments(options.command, options.model ?? null, mcpConfigPath),
    cwd: options.cwd,
    spawn: options.spawn,
    // The prompt goes in on stdin. See rule 3.
    stdin: options.prompt,
    requireOutput: true,
    timeoutMs:
      options.timeoutMs ?? (mcpConfigPath === null ? CLI_TIMEOUT_MS : CLI_BROWSER_TIMEOUT_MS),
    ...(options.environment === undefined ? {} : { environment: options.environment }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.probe === undefined ? {} : { probe: options.probe })
  });
}

export interface CliProbeOptions {
  readonly command: string;
  readonly cwd: string;
  readonly spawn: SpawnPort;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly probe?: ExecutableProbe;
}

/**
 * Checks that a configured program is one this build can actually start.
 *
 * This exists because the check it replaces could not fail for the reason that
 * matters. Asking whether a name is on the allowlist answers a question about
 * this application's own table, not about the machine - so a tool that is not
 * installed, or installed in a form a shell-less spawn cannot start, passed.
 * On Windows that was every tool except Claude Code.
 *
 * What makes this safe to run from a settings dialog is the shape of it: there
 * is no prompt here and no field for one, so the worst it can do is start a
 * program, read a version, and stop. No session, no key, no tokens. That is why
 * it is a separate entry point rather than `callCli` with a short prompt.
 *
 * Two strengths of answer, and the weaker one is still real. A tool with a
 * checked version flag is started and has to exit cleanly. A tool without one
 * is located on disk, which - given the resolution above - is what "this build
 * can start it" means anyway.
 */
export async function probeCli(options: CliProbeOptions): Promise<ProviderResult> {
  if (!isAllowedCommand(options.command)) {
    return { ok: false, code: "command-not-allowed" };
  }

  /*
   * Asked before the program is looked for, because "is it installed" is not the
   * question when this build has no way to drive it. Answering `command-missing`
   * for an unchecked tool that is sitting right there on PATH would send someone
   * to reinstall something that was never the problem.
   *
   * This is also what stops the dialog reporting a hanging route as a working
   * one. Without it, an unchecked program falls through to the existence check
   * below and passes the test on the strength of a file being on disk - which is
   * the exact failure this probe was added to prevent, arriving by a different
   * door.
   */
  if (!hasCheckedInvocation(options.command)) {
    return { ok: false, code: "command-unsupported" };
  }

  const versionArgs = CLI_VERSION_ARGS[programName(options.command)];
  if (versionArgs !== undefined) {
    return runChild({
      command: options.command,
      args: versionArgs,
      cwd: options.cwd,
      spawn: options.spawn,
      // Closed immediately, so a tool that reads stdin does not wait on one.
      stdin: "",
      // `--version` prints, but the exit code is the claim being checked.
      requireOutput: false,
      timeoutMs: options.timeoutMs ?? CLI_PROBE_TIMEOUT_MS,
      ...(options.environment === undefined ? {} : { environment: options.environment }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(options.probe === undefined ? {} : { probe: options.probe })
    });
  }

  const resolved = resolveExecutable(options.command, options.probe ?? systemProbe());
  if (resolved === null) return { ok: false, code: "command-missing" };
  if (!isAllowedCommand(resolved.file)) return { ok: false, code: "command-not-allowed" };
  return { ok: true, text: "" };
}

interface RunChildOptions {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly spawn: SpawnPort;
  /** Written and closed at once. Empty for a call that asks nothing. */
  readonly stdin: string;
  /** Whether silence on a clean exit is a failure. */
  readonly requireOutput: boolean;
  readonly timeoutMs: number;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly signal?: AbortSignal;
  readonly probe?: ExecutableProbe;
}

/**
 * Starts one child and reduces everything it does to a result.
 *
 * Shared by the two entry points above so that the rules at the top of this
 * file - rebuilt environment, no shell, bounded in time and output, killed on
 * either - are enforced in one place rather than in two that could drift.
 */
async function runChild(options: RunChildOptions): Promise<ProviderResult> {
  if (options.signal?.aborted === true) return { ok: false, code: "cancelled" };

  const environment = childEnvironment(options.environment ?? process.env);

  const planned = spawnPlanFor(
    options.command,
    options.args,
    options.probe ?? systemProbe()
  );
  if (!planned.ok) return { ok: false, code: planned.code };
  const plan = planned.plan;

  let child: SpawnedProcess;
  try {
    child = options.spawn(plan.file, plan.args, {
      cwd: options.cwd,
      env: environment,
      shell: false,
      windowsHide: true,
      ...(plan.verbatim ? { windowsVerbatimArguments: true } : {})
    });
  } catch {
    return { ok: false, code: "command-failed" };
  }

  return new Promise<ProviderResult>((resolve) => {
    const chunks: Uint8Array[] = [];
    let total = 0;
    let settled = false;
    let killedForSize = false;

    const finish = (result: ProviderResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      resolve(result);
    };

    const stop = (): void => {
      try {
        child.kill();
      } catch {
        // Already gone; the close handler still settles the promise.
      }
    };

    const timer = setTimeout(() => {
      stop();
      finish({ ok: false, code: "timeout" });
    }, options.timeoutMs);

    const onAbort = (): void => {
      stop();
      finish({ ok: false, code: "cancelled" });
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", (chunk) => {
      total += chunk.byteLength;
      // Checked before the chunk is retained, so a tool that never stops
      // printing costs one chunk over the cap rather than all of it.
      if (total > MAX_CLI_OUTPUT_BYTES) {
        killedForSize = true;
        stop();
        finish({ ok: false, code: "too-large" });
        return;
      }
      chunks.push(chunk);
    });

    // Read so the pipe cannot fill and block the child, then discarded.
    child.stderr.on("data", () => undefined);

    child.on("error", () => finish({ ok: false, code: "command-failed" }));

    child.on("close", (code) => {
      if (killedForSize) return;
      if (typeof code === "number" && code !== 0) {
        return finish({ ok: false, code: "command-failed" });
      }

      const bytes = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }

      const text = new TextDecoder().decode(bytes).trim();
      finish(
        text.length > 0 || !options.requireOutput
          ? { ok: true, text }
          : { ok: false, code: "no-output" }
      );
    });

    try {
      child.stdin.end(options.stdin);
    } catch {
      stop();
      finish({ ok: false, code: "command-failed" });
    }
  });
}
