#!/usr/bin/env node
/**
 * Verifies what a release build actually produced.
 *
 * Three questions, none of which a successful `electron-builder` exit answers:
 *
 *   1. Is every artifact this platform was supposed to produce present, under
 *      the name the rest of the project expects?
 *   2. Is it really signed? On Windows, electron-builder logs
 *      `signing with signtool.exe` even with no certificate configured, so its
 *      output cannot be read as confirmation — `docs/RELEASES.md` warns about
 *      exactly this. The signature is therefore checked against the file.
 *   3. Does the published checksum match the bytes on disk right now?
 *
 * The expected names come from `PLANNED_RELEASE_ARTIFACTS` and
 * `UPDATE_ONLY_ARTIFACTS` in the compiled shared module, so this script and the
 * application cannot disagree about what a release is called.
 *
 * Both lists are checked, not just the first. What a person downloads and what
 * the update channel installs are different files on macOS, and verifying only
 * the former proves nothing about the code that will replace this application on
 * machines that have already trusted it once.
 */
import { createHash } from "node:crypto";
import { createReadStream, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { access, readFile, stat } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

const RELEASE_DIR = process.argv[2] ?? "release";

/** Which planned artifacts this platform is responsible for. */
const EXPECTED_BY_PLATFORM = {
  // The installer a person downloads, and the portable archive Scoop extracts.
  // Both are distributed, so both are verified; the zip is not update metadata.
  win32: ["win-x64", "win-x64-portable"],
  darwin: ["mac-universal"],
  linux: ["linux-appimage", "linux-deb", "linux-rpm"]
};

const failures = [];
const notes = [];

/**
 * Set by a deliberate unsigned-prerelease run; see scripts/release-preflight.mjs
 * for why the escape hatch exists and how narrow it is. It downgrades *only*
 * signature verdicts. A missing, empty, misnamed, or checksum-mismatched
 * artifact still fails the run, because none of those is a thing a prerelease
 * is allowed to be either.
 */
const ALLOW_UNSIGNED = (process.env.OPENSTRAWBERRY_ALLOW_UNSIGNED ?? "").trim().length > 0;

function fail(message) {
  failures.push(message);
  console.error(`  FAIL  ${message}`);
}

/** A signature verdict: fatal normally, a loud note in an unsigned prerelease. */
function failSignature(message) {
  if (ALLOW_UNSIGNED) note(`${message} — permitted, this is an UNSIGNED prerelease`);
  else fail(message);
}

function pass(message) {
  console.log(`  ok    ${message}`);
}

function note(message) {
  notes.push(message);
  console.log(`  note  ${message}`);
}

function sha256(path) {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(path);
    stream.on("error", reject);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/* -------------------------------------------------------------------------- */
/* Signature checks                                                            */
/* -------------------------------------------------------------------------- */

/**
 * The path reaches PowerShell as data, never as part of the command.
 *
 * It used to be interpolated into a single-quoted string inside `-Command`, so a
 * release directory containing an apostrophe - `argv[2]` is caller-supplied, and
 * a checkout under a path like `C:\dev'work\` is a legal Windows path - would
 * close the quote and let the rest be read as PowerShell. This is the same rule
 * `src/main/cli-provider.ts` keeps for the tools it starts: nothing a caller
 * supplied is ever handed to a shell parser. An environment variable crosses as
 * a value and has no syntax to escape from.
 */
function verifyWindowsArtifact(path) {
  if (!path.toLowerCase().endsWith(".zip")) {
    verifyAuthenticode(path, path);
    return;
  }

  /*
   * The portable archive, which carries no signature of its own.
   *
   * An Authenticode check on a `.zip` does not fail informatively — it returns
   * `UnknownError`, because the file has no signature slot to read. Reporting
   * that as a verdict would be wrong in both directions: it reads as "unsigned"
   * for a build that is signed, and once a certificate exists it would fail the
   * whole release over a file that was never signable. The signature that
   * matters is on the executable inside, which is what Scoop extracts and what
   * a person eventually runs.
   */
  const expanded = mkdtempSync(join(tmpdir(), "openstrawberry-verify-"));
  try {
    execFileSync(
      "powershell",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Expand-Archive -LiteralPath $env:OPENSTRAWBERRY_VERIFY_PATH -DestinationPath $env:OPENSTRAWBERRY_VERIFY_DEST -Force"
      ],
      {
        stdio: "pipe",
        env: {
          ...process.env,
          OPENSTRAWBERRY_VERIFY_PATH: path,
          OPENSTRAWBERRY_VERIFY_DEST: expanded
        }
      }
    );
  } catch {
    failSignature(`${path}: could not be expanded, so its signature was not verified`);
    rmSync(expanded, { recursive: true, force: true });
    return;
  }

  try {
    const executable = readdirSync(expanded).find((entry) => entry.toLowerCase().endsWith(".exe"));
    if (executable === undefined) {
      failSignature(`${path}: contains no executable to verify`);
      return;
    }
    verifyAuthenticode(join(expanded, executable), `${path} (${executable})`);
  } finally {
    rmSync(expanded, { recursive: true, force: true });
  }
}

/**
 * The path reaches PowerShell as data, never as part of the command.
 *
 * It used to be interpolated into a single-quoted string inside `-Command`, so a
 * release directory containing an apostrophe - `argv[2]` is caller-supplied, and
 * a checkout under a path like `C:\dev'work\` is a legal Windows path - would
 * close the quote and let the rest be read as PowerShell. This is the same rule
 * `src/main/cli-provider.ts` keeps for the tools it starts: nothing a caller
 * supplied is ever handed to a shell parser. An environment variable crosses as
 * a value and has no syntax to escape from.
 */
function verifyAuthenticode(target, label) {
  let status;
  try {
    status = execFileSync(
      "powershell",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "(Get-AuthenticodeSignature -LiteralPath $env:OPENSTRAWBERRY_VERIFY_PATH).Status"
      ],
      {
        encoding: "utf8",
        env: { ...process.env, OPENSTRAWBERRY_VERIFY_PATH: target }
      }
    ).trim();
  } catch {
    failSignature(`${label}: could not read the Authenticode signature`);
    return;
  }

  if (status === "Valid") pass(`${label}: Authenticode signature Valid`);
  else failSignature(`${label}: Authenticode status is ${status}, not Valid`);
}

/**
 * Verifies a signed macOS artifact, by whichever route its kind allows.
 *
 * A DMG is a disk image and `codesign` reads it directly. A ZIP is not a signed
 * container at all - `codesign` on the archive itself fails whatever is inside
 * it - so the only honest check is to expand it and verify the `.app` that
 * comes out, which is exactly the thing Squirrel.Mac will install. Checking the
 * archive and calling that a signature check would be worse than not checking:
 * it would print a verdict about a file nobody runs.
 *
 * `assessType` differs for the same reason. A DMG is assessed as something being
 * opened; an application bundle is assessed as something being executed.
 */
function verifyMacArtifact(path) {
  if (!path.toLowerCase().endsWith(".zip")) {
    verifyMacBundle(path, path, "open");
    return;
  }

  const expanded = mkdtempSync(join(tmpdir(), "openstrawberry-verify-"));
  try {
    // `ditto -x -k` is the tool that preserves the signed bundle's structure;
    // plain `unzip` can drop extended attributes the signature covers.
    execFileSync("ditto", ["-x", "-k", path, expanded], { stdio: "pipe" });
  } catch {
    failSignature(`${path}: could not be expanded, so its signature was not verified`);
    return;
  }

  try {
    const app = readdirSync(expanded).find((entry) => entry.endsWith(".app"));
    if (app === undefined) {
      failSignature(`${path}: contains no .app bundle to verify`);
      return;
    }
    verifyMacBundle(join(expanded, app), `${path} (${app})`, "execute");
  } finally {
    rmSync(expanded, { recursive: true, force: true });
  }
}

/** The two questions a macOS user's machine will ask of a bundle. */
function verifyMacBundle(target, label, assessType) {
  try {
    execFileSync("codesign", ["--verify", "--deep", "--strict", target], { stdio: "pipe" });
    pass(`${label}: codesign verification passed`);
  } catch {
    failSignature(`${label}: codesign verification failed`);
    return;
  }

  try {
    // Gatekeeper's own judgement, which is what a user's machine applies.
    execFileSync(
      "spctl",
      ["--assess", "--type", assessType, "--context", "context:primary-signature", target],
      { stdio: "pipe" }
    );
    pass(`${label}: Gatekeeper assessment passed (notarised)`);
  } catch {
    failSignature(`${label}: Gatekeeper rejected the artifact — it is signed but not notarised`);
  }
}

/* -------------------------------------------------------------------------- */

async function main() {
  const platform = process.platform;
  const keys = EXPECTED_BY_PLATFORM[platform] ?? [];

  if (keys.length === 0) {
    console.error(`No planned artifacts are defined for ${platform}.`);
    process.exit(1);
  }

  let planned;
  let updateOnly;
  try {
    ({ PLANNED_RELEASE_ARTIFACTS: planned, UPDATE_ONLY_ARTIFACTS: updateOnly } = await import(
      "../dist/shared/desktop-shell.js"
    ));
  } catch {
    console.error("Could not load dist/shared/desktop-shell.js. Run `pnpm build` first.");
    process.exit(1);
  }

  console.log(`\nVerifying ${platform} release artifacts in ${RELEASE_DIR}/\n`);

  const present = [];

  /*
   * Everything this platform must produce: what a person downloads, plus what
   * the update channel installs. The second group is the mac ZIP, and it is
   * verified by exactly the same rules - a signature that is only checked on the
   * artifact a human clicks proves nothing about the one that replaces the
   * application on machines that already trust it.
   */
  const required = [
    ...keys.map((key) => planned[key]),
    ...keys.map((key) => updateOnly[key]).filter((name) => name !== undefined)
  ];

  for (const name of required) {
    const path = join(RELEASE_DIR, name);

    if (!(await exists(path))) {
      fail(`${name}: expected artifact is missing`);
      continue;
    }

    const { size } = await stat(path);
    if (size === 0) {
      fail(`${name}: artifact is empty`);
      continue;
    }

    pass(`${name}: present (${(size / 1024 / 1024).toFixed(1)} MB)`);
    present.push({ name, path });

    if (platform === "win32") verifyWindowsArtifact(path);
    else if (platform === "darwin") verifyMacArtifact(path);
    else note(`${name}: Linux artifacts carry no embedded signature; the checksum is the claim`);
  }

  /* Checksums ------------------------------------------------------------- */

  const sumsPath = join(RELEASE_DIR, "SHA256SUMS.txt");
  if (!(await exists(sumsPath))) {
    fail("SHA256SUMS.txt is missing — run `pnpm checksums`");
  } else {
    const published = new Map(
      (await readFile(sumsPath, "utf8"))
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .map((line) => {
          const [digest, ...rest] = line.trim().split(/\s+/u);
          return [rest.join(" "), digest];
        })
    );

    for (const artifact of present) {
      const claimed = published.get(artifact.name);
      if (claimed === undefined) {
        fail(`${artifact.name}: no published checksum`);
        continue;
      }

      const actual = await sha256(artifact.path);
      if (actual === claimed) pass(`${artifact.name}: checksum matches`);
      else fail(`${artifact.name}: checksum mismatch — the file changed after it was hashed`);
    }
  }

  /* ------------------------------------------------------------------------ */

  console.log("");
  if (failures.length > 0) {
    console.error(`${failures.length} check(s) failed. These artifacts must not be distributed.\n`);
    process.exit(1);
  }

  console.log(
    `All checks passed for ${platform}.` +
      (notes.length > 0 ? ` ${notes.length} note(s) above.` : "") +
      "\n"
  );

  if (ALLOW_UNSIGNED) {
    console.log(
      "These artifacts are UNSIGNED. They are present, correctly named, and match\n" +
        "their checksums, and that is the whole of what has been verified. Publish\n" +
        "them as a prerelease that says so, or not at all.\n"
    );
  }
}

await main();
