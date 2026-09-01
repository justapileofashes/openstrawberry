import { describe, expect, it, vi } from "vitest";
import { PROVIDERS } from "../shared/agents.js";
import {
  ALLOWED_CLI_PROGRAMS,
  CLI_INVOCATIONS,
  CLI_VERSION_ARGS,
  callCli,
  childEnvironment,
  cliArguments,
  hasCheckedInvocation,
  isAllowedCommand,
  isPassableModel,
  probeCli,
  programName,
  resolveExecutable,
  spawnPlanFor,
  supportsBrowserTools,
  windowsCommandLine,
  CLI_BROWSER_TIMEOUT_MS,
  CLI_TIMEOUT_MS,
  type ExecutableProbe,
  type SpawnPort,
  type SpawnedProcess
} from "./cli-provider.js";

/**
 * A machine where the spawn resolves a bare name itself, as `execvp` does.
 *
 * Named and injected rather than taken from `process.platform`, because a test
 * that reads the real platform can only ever check the one it happens to run
 * on - and the whole point of the resolution below is that the two platforms
 * behave differently.
 */
const POSIX: ExecutableProbe = {
  platform: "linux",
  pathValue: "/usr/local/bin:/usr/bin",
  comspec: "",
  exists: (candidate) => POSIX_FILES.has(candidate)
};

const POSIX_FILES = new Set(["/usr/local/bin/claude", "/usr/bin/qwen"]);

/** A Windows machine holding exactly the files named. */
function windows(files: readonly string[]): ExecutableProbe {
  const present = new Set(files.map((file) => file.toLowerCase()));
  return {
    platform: "win32",
    pathValue: "C:\\Program Files\\tools;C:\\Users\\me\\AppData\\Roaming\\npm",
    comspec: "C:\\Windows\\System32\\cmd.exe",
    exists: (candidate) => present.has(candidate.toLowerCase())
  };
}

const NPM_SHIM = "C:\\Users\\me\\AppData\\Roaming\\npm\\codex.cmd";
const REAL_BINARY = "C:\\Program Files\\tools\\claude.exe";

/** A stand-in for a spawned process, driven by the test. */
class FakeChild implements SpawnedProcess {
  public killed = false;
  public stdinText = "";

  private readonly handlers = new Map<string, ((value: never) => void)[]>();

  public readonly stdout = {
    on: (event: "data", handler: (chunk: Uint8Array) => void) => {
      this.listen(`stdout:${event}`, handler as (value: never) => void);
    }
  };

  public readonly stderr = {
    on: (event: "data", handler: (chunk: Uint8Array) => void) => {
      this.listen(`stderr:${event}`, handler as (value: never) => void);
    }
  };

  public readonly stdin = {
    end: (text: string) => {
      this.stdinText = text;
    }
  };

  public on(
    event: "close" | "error",
    handler: (codeOrError: number | null | Error) => void
  ): void {
    this.listen(event, handler as (value: never) => void);
  }

  public kill(): void {
    this.killed = true;
  }

  private listen(key: string, handler: (value: never) => void): void {
    const existing = this.handlers.get(key) ?? [];
    existing.push(handler);
    this.handlers.set(key, existing);
  }

  private emit(key: string, value: unknown): void {
    for (const handler of this.handlers.get(key) ?? []) {
      (handler as (v: unknown) => void)(value);
    }
  }

  public print(text: string): void {
    this.emit("stdout:data", new TextEncoder().encode(text));
  }

  public printBytes(count: number): void {
    this.emit("stdout:data", new Uint8Array(count));
  }

  public warn(text: string): void {
    this.emit("stderr:data", new TextEncoder().encode(text));
  }

  public close(code: number | null): void {
    this.emit("close", code);
  }

  public fail(error: Error): void {
    this.emit("error", error);
  }
}

interface Spawned {
  command: string;
  args: readonly string[];
  cwd: string;
  env: Record<string, string>;
  shell: boolean;
  verbatim: boolean | undefined;
}

function spawnPort(
  child: FakeChild,
  captured?: Spawned[]
): SpawnPort {
  return (command, args, options) => {
    captured?.push({
      command,
      args,
      cwd: options.cwd,
      env: options.env,
      shell: options.shell,
      verbatim: options.windowsVerbatimArguments
    });
    return child;
  };
}

describe("programName", () => {
  it("takes the base name and drops a Windows extension", () => {
    expect(programName("/opt/homebrew/bin/claude")).toBe("claude");
    expect(programName("C:\\tools\\claude.exe")).toBe("claude");
    expect(programName("claude.CMD")).toBe("claude");
    expect(programName("claude")).toBe("claude");
  });
});

describe("isAllowedCommand", () => {
  it("accepts a supported tool wherever it is installed", () => {
    // A CLI under a version manager is not on a predictable path.
    for (const command of [
      "claude",
      "/opt/homebrew/bin/claude",
      "C:\\Program Files\\nodejs\\codex.exe",
      "/home/me/.local/bin/opencode"
    ]) {
      expect(isAllowedCommand(command), command).toBe(true);
    }
  });

  it("refuses a program this app ships no support for", () => {
    // Configuring a path authorises that program, not an arbitrary binary.
    for (const command of [
      "bash",
      "sh",
      "cmd",
      "powershell",
      "curl",
      "node",
      "python",
      "/bin/sh",
      "C:\\Windows\\System32\\cmd.exe",
      ""
    ]) {
      expect(isAllowedCommand(command), command).toBe(false);
    }
  });

  it("is not fooled by a supported name appearing elsewhere in the path", () => {
    expect(isAllowedCommand("/opt/claude/bin/bash")).toBe(false);
    expect(isAllowedCommand("/usr/bin/claude-wrapper")).toBe(false);
  });

  it("ships a short list", () => {
    expect(ALLOWED_CLI_PROGRAMS.length).toBeLessThanOrEqual(12);
    for (const name of ALLOWED_CLI_PROGRAMS) expect(name).toMatch(/^[a-z0-9-]+$/u);
  });
});

describe("cliArguments", () => {
  it("asks a known tool for one turn with nothing else loaded", () => {
    // The point of the flags: no MCP servers, no skills, no plugins, no hooks,
    // no project memory, and no tools - which is also what keeps the call to a
    // single turn, because a tool call is the only thing that would make the
    // tool go round again with the whole context resent.
    const args = cliArguments("/opt/homebrew/bin/claude", null);

    expect(args).toContain("--print");
    expect(args).toContain("--safe-mode");
    expect(args).toContain("--strict-mcp-config");
    expect(args).toContain("--tools=");
  });

  it("does not leave a coding CLI waiting for a person", () => {
    // Started bare, Codex comes up interactive and sits there until the timeout.
    expect(cliArguments("codex", null).at(0)).toBe("exec");
  });

  it("produces no argv for a program it has no checked invocation for", () => {
    // Empty argv is what `callCli` now refuses on rather than spawning into, so
    // this is the shape of the refusal rather than the shape of a bare spawn.
    // `kimi` is the only one left: it is a real non-interactive CLI, but it can
    // only be given a prompt in argv, which rule 3 forbids.
    expect(cliArguments("kimi", "some-model")).toEqual([]);
  });

  it("asks qwen for one headless answer with its customisations off", () => {
    /*
     * Checked against the installed v0.22.3. The temptation was to copy the
     * Gemini entry, since Qwen Code is a fork of it - but this build offers no
     * `--approval-mode` and no `--skip-trust`, and an unrecognised option makes
     * the tool exit non-zero before doing any work.
     */
    const args = cliArguments("qwen", null);
    expect(args).toContain("--prompt=");
    expect(args).toContain("--safe-mode");
    expect(args).not.toContain("--approval-mode");
    expect(args).not.toContain("--skip-trust");
    // The model is appended when one is named, and cannot be read as a flag.
    expect(cliArguments("qwen", "qwen3-coder-plus")).toEqual([
      ...args,
      "--model",
      "qwen3-coder-plus"
    ]);
  });

  it("asks opencode for its non-interactive entry point rather than its interface", () => {
    // Bare `opencode` is documented as "start opencode tui", so the route this
    // replaces launched a terminal interface nobody could see.
    expect(cliArguments("opencode", null).at(0)).toBe("run");
    expect(cliArguments("opencode", null)).toContain("--pure");
  });

  it("asks gemini for headless mode, with the value joined to the flag", () => {
    // A separate empty argv entry is the shape a parser is most likely to read
    // as a missing value, which is why --tools= above is written the same way.
    const args = cliArguments("gemini", null);

    expect(args).toContain("--prompt=");
    expect(args).not.toContain("");
    expect(args).toContain("--skip-trust");
  });

  it("passes a named model through, so a cheap one can sit behind a route", () => {
    expect(cliArguments("claude", "haiku").slice(-2)).toEqual(["--model", "haiku"]);
    expect(cliArguments("codex", "gpt-5").slice(-2)).toEqual(["--model", "gpt-5"]);
  });

  it("leaves the tool's own choice alone when no model is named", () => {
    // A CLI ships no default model here, so empty is the ordinary case.
    for (const model of [null, "", "   "]) {
      expect(cliArguments("claude", model)).not.toContain("--model");
    }
  });

  it("drops a model name rather than letting it be read as a flag", () => {
    // Constrained at the IPC boundary too; checked again because a rule
    // enforced only where it was written is one a later caller walks around.
    for (const model of ["--dangerously-skip-permissions", "-p", "a b", "a;b", "$(x)"]) {
      expect(cliArguments("claude", model), model).not.toContain("--model");
    }
  });

  it("only names programs this app ships support for", () => {
    for (const name of Object.keys(CLI_INVOCATIONS)) {
      expect(ALLOWED_CLI_PROGRAMS, name).toContain(name);
    }
  });
});

describe("cliArguments with the browser attached", () => {
  const CONFIG = "/data/openstrawberry/mcp-session-1.json";

  it("names the session config after the flag that loads it", () => {
    const args = cliArguments("claude", null, CONFIG);
    expect(args.slice(-2)).toEqual(["--mcp-config", CONFIG]);
  });

  it("drops --safe-mode, which disables the MCP server on the same command line", () => {
    // Checked against the installed CLI rather than reasoned about: with
    // --safe-mode present, the endpoint this app hosts is never contacted.
    const args = cliArguments("claude", null, CONFIG);
    expect(args).not.toContain("--safe-mode");
  });

  it("states one at a time every refusal --safe-mode used to cover", () => {
    const args = cliArguments("claude", null, CONFIG);

    expect(args).toContain("--strict-mcp-config");
    expect(args).toContain("--setting-sources=");
    expect(args).toContain("--disable-slash-commands");
    expect(args).toContain("--no-session-persistence");
  });

  it("still mounts no built-in tool, so the browser is all the run can touch", () => {
    expect(cliArguments("claude", null, CONFIG)).toContain("--tools=");
  });

  it("pre-allows this server, because nobody is at a permission prompt", () => {
    const args = cliArguments("claude", null, CONFIG);
    const index = args.indexOf("--allowedTools");

    expect(index).toBeGreaterThanOrEqual(0);
    expect(args[index + 1]).toBe("mcp__openstrawberry");
  });

  it("still passes a model through", () => {
    expect(cliArguments("claude", "haiku", CONFIG).slice(-2)).toEqual(["--model", "haiku"]);
    expect(cliArguments("claude", "haiku", CONFIG)).toContain("--mcp-config");
  });

  it("ignores a config path for a program with no checked way to load one", () => {
    // Codex reads its MCP servers from config.toml and takes no flag naming a
    // file, so the only route would put the bearer token in argv.
    expect(cliArguments("codex", null, CONFIG)).toEqual(cliArguments("codex", null));
    expect(cliArguments("gemini", null, CONFIG)).toEqual(cliArguments("gemini", null));
    expect(cliArguments("opencode", null, CONFIG)).toEqual(cliArguments("opencode", null));
    // Qwen has an invocation but no browser one: `--safe-mode` disables MCP
    // servers, so a config named beside it would never be read.
    expect(cliArguments("qwen", null, CONFIG)).toEqual(cliArguments("qwen", null));
    // And a program with no invocation at all still produces nothing to spawn.
    expect(cliArguments("kimi", null, CONFIG)).toEqual([]);
  });

  it("falls back to the lean invocation when no session was opened", () => {
    expect(cliArguments("claude", null, null)).toEqual(cliArguments("claude", null));
  });
});

describe("supportsBrowserTools", () => {
  it("answers for a program wherever it is installed", () => {
    expect(supportsBrowserTools("claude")).toBe(true);
    expect(supportsBrowserTools("/opt/homebrew/bin/claude")).toBe(true);
    expect(supportsBrowserTools("C:\\tools\\claude.exe")).toBe(true);
  });

  it("says no for every program without a checked browser invocation", () => {
    // Claude Code is the only one. Qwen has an invocation but no browser one:
    // `--safe-mode` turns MCP servers off, so a server named beside it would
    // never be contacted.
    for (const command of ["codex", "gemini", "opencode", "qwen", "kimi", "nope"]) {
      expect(supportsBrowserTools(command), command).toBe(false);
    }
  });
});

describe("isPassableModel", () => {
  it("accepts the names the validator already allows", () => {
    for (const model of ["haiku", "claude-opus-5", "gpt-5", "anthropic/claude-opus-5", "qwen2.5:7b"]) {
      expect(isPassableModel(model), model).toBe(true);
    }
  });

  it("refuses anything that could be read as a flag or a second argument", () => {
    for (const model of ["-p", "--model", "", " haiku", "haiku extra", ".hidden"]) {
      expect(isPassableModel(model), model).toBe(false);
    }
  });
});

describe("childEnvironment", () => {
  it("passes through only what a program needs to run", () => {
    const environment = childEnvironment({
      PATH: "/usr/bin",
      HOME: "/home/me",
      LANG: "en_GB.UTF-8"
    });

    expect(environment).toEqual({ PATH: "/usr/bin", HOME: "/home/me", LANG: "en_GB.UTF-8" });
  });

  it("drops everything that could carry a secret", () => {
    // Built from a fixed list rather than filtered, so a variable added to the
    // parent later is absent by default.
    const environment = childEnvironment({
      PATH: "/usr/bin",
      ANTHROPIC_API_KEY: "sk-ant-should-not-travel",
      OPENAI_API_KEY: "sk-should-not-travel",
      AWS_SECRET_ACCESS_KEY: "should-not-travel",
      GITHUB_TOKEN: "ghp_should-not-travel",
      SOME_FUTURE_SECRET: "should-not-travel"
    });

    expect(Object.keys(environment)).toEqual(["PATH"]);
    expect(JSON.stringify(environment)).not.toContain("should-not-travel");
  });

  it("omits a variable that is present but empty", () => {
    expect(childEnvironment({ PATH: "", HOME: "/home/me" })).toEqual({ HOME: "/home/me" });
  });
});

describe("resolveExecutable", () => {
  it("finds the shim npm actually installs, which a bare spawn cannot", () => {
    // spawn("codex") fails with ENOENT on Windows: there is no file called
    // exactly `codex`, and a shell-less spawn does no extension lookup.
    expect(resolveExecutable("codex", windows([NPM_SHIM]))).toEqual({
      file: NPM_SHIM,
      kind: "batch"
    });
  });

  it("prefers a real binary to a shim when both are installed", () => {
    // A binary needs no interpreter, so it is the cheaper and safer of the two.
    const probe = windows([
      REAL_BINARY,
      "C:\\Program Files\\tools\\claude.cmd"
    ]);

    expect(resolveExecutable("claude", probe)).toEqual({
      file: REAL_BINARY,
      kind: "binary"
    });
  });

  it("searches PATH in order", () => {
    const probe = windows([
      "C:\\Users\\me\\AppData\\Roaming\\npm\\claude.cmd",
      REAL_BINARY
    ]);

    expect(resolveExecutable("claude", probe)?.file).toBe(REAL_BINARY);
  });

  it("says nothing rather than guessing when the tool is not installed", () => {
    expect(resolveExecutable("codex", windows([]))).toBeNull();
    expect(resolveExecutable("", windows([NPM_SHIM]))).toBeNull();
  });

  it("does not look elsewhere for a command that named a location", () => {
    // Searching PATH for a program the user pointed at directly would quietly
    // run a different copy of it.
    const probe = windows([REAL_BINARY]);

    expect(resolveExecutable("D:\\elsewhere\\claude.exe", probe)).toBeNull();
    expect(resolveExecutable(REAL_BINARY, probe)).toEqual({
      file: REAL_BINARY,
      kind: "binary"
    });
  });

  it("takes a command that already carries an extension as written", () => {
    expect(resolveExecutable("codex.cmd", windows([NPM_SHIM]))?.file).toBe(NPM_SHIM);
  });

  it("will not start a file type that needs an interpreter this app has no business running", () => {
    // PATHEXT also names .VBS, .JS, and .MSC. None of those is a thing to
    // launch because it happened to sit on PATH under a supported name.
    const probe = windows([
      "C:\\Program Files\\tools\\claude.ps1",
      "C:\\Program Files\\tools\\claude.js"
    ]);

    expect(resolveExecutable("claude", probe)).toBeNull();
  });

  it("is a plain PATH search everywhere else, with no extensions", () => {
    expect(resolveExecutable("claude", POSIX)).toEqual({
      file: "/usr/local/bin/claude",
      kind: "binary"
    });
    expect(resolveExecutable("opencode", POSIX)).toBeNull();
  });
});

describe("windowsCommandLine", () => {
  it("quotes every token, including ones with no space in them", () => {
    // cmd.exe treats = and , as separators when a batch file forwards %*,
    // which is exactly what an npm shim does with --tools= .
    expect(windowsCommandLine("C:\\bin\\claude.cmd", ["--print", "--tools="])).toBe(
      '""C:\\bin\\claude.cmd" "--print" "--tools=""'
    );
  });

  it("refuses anything cmd.exe would read as syntax", () => {
    // The line is passed verbatim, so nothing Node does will quote these away.
    for (const token of ['a"b', "a&b", "a|b", "a>b", "a%PATH%b", "a^b", "a\nb"]) {
      expect(windowsCommandLine("C:\\bin\\claude.cmd", [token]), token).toBeNull();
    }
  });
});

describe("spawnPlanFor", () => {
  it("changes nothing at all off Windows", () => {
    expect(spawnPlanFor("claude", ["--print"], POSIX)).toEqual({
      ok: true,
      plan: { file: "claude", args: ["--print"], verbatim: false }
    });
  });

  it("starts a shim by naming cmd.exe, never by asking for a shell", () => {
    /*
     * spawn(".cmd") with shell:false throws EINVAL - the fix for
     * CVE-2024-27980 - and shell:true is the thing rule 1 refuses. So the
     * program becomes cmd.exe and the line is one this file built.
     */
    const plan = spawnPlanFor("codex", ["exec"], windows([NPM_SHIM]));

    expect(plan).toEqual({
      ok: true,
      plan: {
        file: "C:\\Windows\\System32\\cmd.exe",
        args: ["/d", "/s", "/c", `""${NPM_SHIM}" "exec""`],
        verbatim: true
      }
    });
  });

  it("runs a real binary directly, with no interpreter in between", () => {
    const plan = spawnPlanFor("claude", ["--print"], windows([REAL_BINARY]));

    expect(plan).toEqual({
      ok: true,
      plan: { file: REAL_BINARY, args: ["--print"], verbatim: false }
    });
  });

  it("says a tool is missing rather than reporting it as a failure to run", () => {
    expect(spawnPlanFor("codex", [], windows([]))).toEqual({
      ok: false,
      code: "command-missing"
    });
  });

  it("checks the allowlist again against the file the search settled on", () => {
    // PATH decides which file a bare name refers to, and the first check cannot
    // know what that will be.
    const plan = spawnPlanFor(
      "C:\\Program Files\\tools\\bash.cmd",
      [],
      windows(["C:\\Program Files\\tools\\bash.cmd"])
    );

    expect(plan).toEqual({ ok: false, code: "command-not-allowed" });
  });
});

describe("callCli on Windows", () => {
  const base = {
    prompt: "summarise this",
    cwd: "C:\\Users\\me\\AppData\\Roaming\\OpenStrawberry",
    environment: { PATH: "C:\\bin", COMSPEC: "C:\\Windows\\System32\\cmd.exe" }
  };

  it("starts an npm-installed tool instead of failing on it", async () => {
    const child = new FakeChild();
    const captured: Spawned[] = [];
    const promise = callCli({
      ...base,
      command: "codex",
      probe: windows([NPM_SHIM]),
      spawn: spawnPort(child, captured)
    });

    child.print("the answer");
    child.close(0);

    await expect(promise).resolves.toEqual({ ok: true, text: "the answer" });
    expect(captured[0]?.command).toBe("C:\\Windows\\System32\\cmd.exe");
    expect(captured[0]?.shell).toBe(false);
    expect(captured[0]?.verbatim).toBe(true);
  });

  it("keeps the whole lean invocation through the shim", async () => {
    const child = new FakeChild();
    const captured: Spawned[] = [];
    const promise = callCli({
      ...base,
      command: "codex",
      probe: windows([NPM_SHIM]),
      spawn: spawnPort(child, captured)
    });

    child.print("x");
    child.close(0);
    await promise;

    const line = captured[0]?.args.at(-1) ?? "";
    for (const flag of cliArguments("codex", null)) expect(line).toContain(flag);
  });

  it("still keeps the prompt off the command line", async () => {
    // Rule 3 does not stop being true because cmd.exe is now in the middle.
    const child = new FakeChild();
    const captured: Spawned[] = [];
    const promise = callCli({
      ...base,
      command: "codex",
      prompt: "a private question",
      probe: windows([NPM_SHIM]),
      spawn: spawnPort(child, captured)
    });

    child.print("x");
    child.close(0);
    await promise;

    expect(JSON.stringify(captured[0]?.args)).not.toContain("private");
    expect(child.stdinText).toBe("a private question");
  });

  it("reports a tool that is not installed as missing, not as failed", async () => {
    const spawn = vi.fn();
    const result = await callCli({
      ...base,
      command: "gemini",
      probe: windows([]),
      spawn: spawn as unknown as SpawnPort
    });

    expect(result).toEqual({ ok: false, code: "command-missing" });
    expect(spawn).not.toHaveBeenCalled();
  });
});

describe("probeCli", () => {
  const base = {
    cwd: "/tmp/openstrawberry",
    environment: { PATH: "/usr/bin" },
    probe: POSIX
  };

  it("asks a tool with a checked flag what version it is", async () => {
    const child = new FakeChild();
    const captured: Spawned[] = [];
    const promise = probeCli({ ...base, command: "claude", spawn: spawnPort(child, captured) });

    child.print("2.1.227 (Claude Code)");
    child.close(0);

    await expect(promise).resolves.toMatchObject({ ok: true });
    expect(captured[0]?.args).toEqual(["--version"]);
  });

  it("has nowhere to put a prompt, so it cannot open a billed session", async () => {
    const child = new FakeChild();
    const promise = probeCli({ ...base, command: "claude", spawn: spawnPort(child) });

    child.print("2.1.227");
    child.close(0);
    await promise;

    expect(child.stdinText).toBe("");
  });

  it("reports a tool that would not start", async () => {
    const child = new FakeChild();
    const promise = probeCli({ ...base, command: "claude", spawn: spawnPort(child) });

    child.close(1);

    await expect(promise).resolves.toEqual({ ok: false, code: "command-failed" });
  });

  it("accepts a clean exit even from a tool that printed nothing", async () => {
    // The exit code is the claim being checked; the version string is incidental.
    const child = new FakeChild();
    const promise = probeCli({ ...base, command: "claude", spawn: spawnPort(child) });

    child.close(0);

    await expect(promise).resolves.toMatchObject({ ok: true });
  });

  it("refuses a tool this build has no checked invocation for", async () => {
    /*
     * The test that matters most here, because the answer it replaces was a
     * lie the user could act on. The probe used to fall through to "the file is
     * on disk" for any program without a version flag - so the settings dialog
     * reported the route as working, and the run that followed spawned the tool
     * bare into its own terminal interface and sat there until the timeout.
     *
     * Being installed is not evidence a route works, and `kimi` is the case
     * that proves it: it is a real, current, non-interactive CLI that this
     * build still cannot drive, because it takes a prompt only in argv.
     */
    const spawn = vi.fn();

    await expect(
      probeCli({ ...base, command: "kimi", spawn: spawn as unknown as SpawnPort })
    ).resolves.toEqual({ ok: false, code: "command-unsupported" });
    expect(spawn).not.toHaveBeenCalled();
  });

  it("refuses on the invocation before it asks whether the file is there", async () => {
    // Reporting `command-missing` for an undriveable tool would send someone to
    // install something that would still not run afterwards. The refusal this
    // build can actually act on is the one reported, and it costs no lookup.
    const spawn = vi.fn();

    await expect(
      probeCli({
        ...base,
        command: "kimi",
        probe: windows([]),
        spawn: spawn as unknown as SpawnPort
      })
    ).resolves.toEqual({ ok: false, code: "command-unsupported" });
    expect(spawn).not.toHaveBeenCalled();
  });

  it("keeps naming a checked tool that is genuinely absent as missing", async () => {
    // The unsupported check must not swallow this one: `opencode` has an entry,
    // so "not on this machine" is still the true and useful answer for it.
    const spawn = vi.fn();

    await expect(
      probeCli({
        ...base,
        command: "opencode",
        probe: windows([]),
        spawn: spawn as unknown as SpawnPort
      })
    ).resolves.toEqual({ ok: false, code: "command-missing" });
    expect(spawn).not.toHaveBeenCalled();
  });

  it("refuses a program off the allowlist without starting anything", async () => {
    const spawn = vi.fn();

    await expect(
      probeCli({ ...base, command: "/bin/sh", spawn: spawn as unknown as SpawnPort })
    ).resolves.toEqual({ ok: false, code: "command-not-allowed" });
    expect(spawn).not.toHaveBeenCalled();
  });

  it("finds the Windows shim that a bare spawn could not have started", async () => {
    const child = new FakeChild();
    const captured: Spawned[] = [];
    const promise = probeCli({
      ...base,
      command: "codex",
      probe: windows([NPM_SHIM]),
      spawn: spawnPort(child, captured)
    });

    child.print("codex-cli 0.147.0");
    child.close(0);

    await expect(promise).resolves.toMatchObject({ ok: true });
    expect(captured[0]?.command).toBe("C:\\Windows\\System32\\cmd.exe");
  });

  it("only names programs this app ships support for", () => {
    for (const name of Object.keys(CLI_VERSION_ARGS)) {
      expect(ALLOWED_CLI_PROGRAMS, name).toContain(name);
    }
  });
});

describe("the CLI roster and the invocation table", () => {
  /** Every CLI provider the settings dialog offers, by the program it runs. */
  const offered = PROVIDERS.filter((descriptor) => descriptor.transport === "cli").map(
    (descriptor) => descriptor.defaultCommand ?? ""
  );

  it("offers only programs the allowlist would run", () => {
    for (const command of offered) {
      expect(isAllowedCommand(command), command).toBe(true);
    }
  });

  /*
   * The gap, stated out loud.
   *
   * One offered program has no checked invocation, so choosing it gets an
   * immediate `command-unsupported` rather than a run. This test exists to keep
   * that from being a quiet limitation: it fails both if a tool is wired up
   * without this list being updated, and if an unchecked provider is added to
   * the roster without anyone noticing.
   *
   * It was three. Qwen Code was installed and wired; Antigravity was withdrawn,
   * being an IDE rather than a headless CLI. Kimi Code is the one that remains,
   * and it is not waiting on someone to check it - it has been checked, and it
   * offers no way to pass a prompt except in argv, which rule 3 forbids. See the
   * note beside the invocation table.
   */
  const UNCHECKED: readonly string[] = ["kimi"];

  it("knows exactly which offered programs it cannot yet drive", () => {
    const unchecked = offered.filter((command) => !hasCheckedInvocation(command));
    expect([...unchecked].sort()).toEqual([...UNCHECKED].sort());
  });

  it("drives every offered program that is not on that list", () => {
    for (const command of offered.filter((entry) => !UNCHECKED.includes(entry))) {
      expect(hasCheckedInvocation(command), command).toBe(true);
      // A checked program must produce a real argv. An empty one is the bare
      // spawn this module now refuses to make.
      expect(cliArguments(command, null).length, command).toBeGreaterThan(0);
    }
  });
});

describe("callCli", () => {
  const base = {
    command: "claude",
    prompt: "summarise this",
    cwd: "/tmp/openstrawberry",
    environment: { PATH: "/usr/bin" },
    probe: POSIX
  };

  it("returns what the tool printed", async () => {
    const child = new FakeChild();
    const promise = callCli({ ...base, spawn: spawnPort(child) });

    child.print("the answer\n");
    child.close(0);

    await expect(promise).resolves.toEqual({ ok: true, text: "the answer" });
  });

  it("refuses a program it has no checked invocation for, without starting it", async () => {
    /*
     * `kimi` is on the allowlist and has no row in the invocation table, so
     * there is no argv that would make it answer once and exit without putting
     * the prompt on the command line. Spawned bare it would come up as its own
     * terminal interface and hold the run for the full two-minute budget before
     * reporting `timeout`, which reads as the tool being broken rather than as
     * this build not knowing how to drive it.
     *
     * The assertion that nothing was spawned is the point: the refusal costs no
     * process and no wait.
     */
    const spawn = vi.fn();

    await expect(
      callCli({ ...base, command: "kimi", spawn: spawn as unknown as SpawnPort })
    ).resolves.toEqual({ ok: false, code: "command-unsupported" });
    expect(spawn).not.toHaveBeenCalled();
  });

  it("never uses a shell", async () => {
    // A shell is what would turn a program name into a place where ; and | mean
    // something.
    const child = new FakeChild();
    const captured: Spawned[] = [];
    const promise = callCli({ ...base, spawn: spawnPort(child, captured) });

    child.print("x");
    child.close(0);
    await promise;

    expect(captured[0]?.shell).toBe(false);
  });

  it("passes the prompt on stdin and never in argv", async () => {
    // A command line is visible to any process listing on the machine. argv
    // carries the fixed invocation and nothing the user typed.
    const child = new FakeChild();
    const captured: Spawned[] = [];
    const promise = callCli({
      ...base,
      prompt: "a private question",
      spawn: spawnPort(child, captured)
    });

    child.print("x");
    child.close(0);
    await promise;

    expect(JSON.stringify(captured[0]?.args)).not.toContain("private");
    expect(child.stdinText).toBe("a private question");
  });

  it("spawns with the lean invocation for the program named", async () => {
    const child = new FakeChild();
    const captured: Spawned[] = [];
    const promise = callCli({ ...base, model: "haiku", spawn: spawnPort(child, captured) });

    child.print("x");
    child.close(0);
    await promise;

    expect(captured[0]?.args).toEqual(cliArguments("claude", "haiku"));
  });

  it("hands the session config to a tool that can load one", async () => {
    const child = new FakeChild();
    const captured: Spawned[] = [];
    const promise = callCli({
      ...base,
      mcpConfigPath: "/data/mcp-session-1.json",
      spawn: spawnPort(child, captured)
    });

    child.print("x");
    child.close(0);
    await promise;

    expect(captured[0]?.args).toContain("--mcp-config");
    expect(captured[0]?.args).toContain("/data/mcp-session-1.json");
  });

  it("never puts the token itself on the command line", async () => {
    // The path is in argv; the bearer token is inside a file written owner-only.
    // Rule 3 does not stop being true because the value is a session secret
    // rather than a prompt.
    const child = new FakeChild();
    const captured: Spawned[] = [];
    const promise = callCli({
      ...base,
      mcpConfigPath: "/data/mcp-session-1.json",
      spawn: spawnPort(child, captured)
    });

    child.print("x");
    child.close(0);
    await promise;

    expect(JSON.stringify(captured[0]?.args)).not.toContain("Bearer");
    expect(JSON.stringify(captured[0]?.args)).not.toContain("Authorization");
  });

  it("drops a config path a program has no checked way to load", async () => {
    const child = new FakeChild();
    const captured: Spawned[] = [];
    const promise = callCli({
      ...base,
      command: "codex",
      mcpConfigPath: "/data/mcp-session-1.json",
      spawn: spawnPort(child, captured)
    });

    child.print("x");
    child.close(0);
    await promise;

    expect(JSON.stringify(captured[0]?.args)).not.toContain("mcp-session-1");
  });

  it("gives a run with tools a longer budget than a single turn", async () => {
    // A loop that stops for a person's decision is not a hung one.
    expect(CLI_BROWSER_TIMEOUT_MS).toBeGreaterThan(CLI_TIMEOUT_MS);

    vi.useFakeTimers();
    try {
      const child = new FakeChild();
      const promise = callCli({
        ...base,
        mcpConfigPath: "/data/mcp-session-1.json",
        spawn: spawnPort(child)
      });

      vi.advanceTimersByTime(CLI_TIMEOUT_MS + 1000);
      expect(child.killed).toBe(false);

      vi.advanceTimersByTime(CLI_BROWSER_TIMEOUT_MS);
      await expect(promise).resolves.toEqual({ ok: false, code: "timeout" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives the child a rebuilt environment", async () => {
    const child = new FakeChild();
    const captured: Spawned[] = [];
    const promise = callCli({
      ...base,
      environment: { PATH: "/usr/bin", ANTHROPIC_API_KEY: "sk-ant-leaked" },
      spawn: spawnPort(child, captured)
    });

    child.print("x");
    child.close(0);
    await promise;

    expect(JSON.stringify(captured[0]?.env)).not.toContain("sk-ant-leaked");
  });

  it("refuses a program that is not on the allowlist, without spawning", async () => {
    const spawn = vi.fn();
    const result = await callCli({
      ...base,
      command: "/bin/sh",
      spawn: spawn as unknown as SpawnPort
    });

    expect(result).toEqual({ ok: false, code: "command-not-allowed" });
    expect(spawn).not.toHaveBeenCalled();
  });

  it("reports a non-zero exit as a failure", async () => {
    const child = new FakeChild();
    const promise = callCli({ ...base, spawn: spawnPort(child) });

    child.print("partial");
    child.close(2);

    await expect(promise).resolves.toEqual({ ok: false, code: "command-failed" });
  });

  it("reports a tool that printed nothing", async () => {
    const child = new FakeChild();
    const promise = callCli({ ...base, spawn: spawnPort(child) });
    child.close(0);

    await expect(promise).resolves.toEqual({ ok: false, code: "no-output" });
  });

  it("reports a spawn that failed", async () => {
    const result = await callCli({
      ...base,
      spawn: (() => {
        throw new Error("ENOENT");
      }) as unknown as SpawnPort
    });

    expect(result).toEqual({ ok: false, code: "command-failed" });
  });

  it("reports a child that errored after starting", async () => {
    const child = new FakeChild();
    const promise = callCli({ ...base, spawn: spawnPort(child) });

    child.fail(new Error("EPIPE"));

    await expect(promise).resolves.toEqual({ ok: false, code: "command-failed" });
  });

  it("kills a tool that prints past the cap", async () => {
    const child = new FakeChild();
    const promise = callCli({ ...base, spawn: spawnPort(child) });

    for (let index = 0; index < 20; index += 1) child.printBytes(128 * 1024);

    await expect(promise).resolves.toEqual({ ok: false, code: "too-large" });
    expect(child.killed).toBe(true);
  });

  it("kills a tool that never finishes", async () => {
    const child = new FakeChild();
    const result = await callCli({ ...base, spawn: spawnPort(child), timeoutMs: 5 });

    expect(result).toEqual({ ok: false, code: "timeout" });
    expect(child.killed).toBe(true);
  });

  it("kills a tool when the run is cancelled", async () => {
    const child = new FakeChild();
    const controller = new AbortController();
    const promise = callCli({ ...base, spawn: spawnPort(child), signal: controller.signal });

    controller.abort();

    await expect(promise).resolves.toEqual({ ok: false, code: "cancelled" });
    expect(child.killed).toBe(true);
  });

  it("does not spawn at all for an already-cancelled run", async () => {
    const spawn = vi.fn();
    const controller = new AbortController();
    controller.abort();

    const result = await callCli({
      ...base,
      signal: controller.signal,
      spawn: spawn as unknown as SpawnPort
    });

    expect(result).toEqual({ ok: false, code: "cancelled" });
    expect(spawn).not.toHaveBeenCalled();
  });

  it("does not return the tool's diagnostics", async () => {
    // stderr is read so the pipe cannot block the child, and discarded: a
    // tool's diagnostics can echo whatever was on stdin.
    const child = new FakeChild();
    const promise = callCli({ ...base, spawn: spawnPort(child) });

    child.warn("warning: your key sk-ant-leaked looks wrong");
    child.print("the answer");
    child.close(0);

    const result = await promise;
    expect(JSON.stringify(result)).not.toContain("sk-ant-leaked");
    expect(JSON.stringify(result)).not.toContain("warning");
  });

  it("settles once, whatever else the process does", async () => {
    const child = new FakeChild();
    const promise = callCli({ ...base, spawn: spawnPort(child) });

    child.print("first");
    child.close(0);
    child.close(1);
    child.fail(new Error("late"));

    await expect(promise).resolves.toEqual({ ok: true, text: "first" });
  });
});
