#!/usr/bin/env node
/**
 * Generates the Scoop manifest from artifacts that actually exist.
 *
 * A Scoop manifest is a URL and a SHA-256, and the hash is the whole of its
 * integrity claim — there is no signature in this channel. A hand-maintained
 * manifest is therefore a file whose one load-bearing field silently goes stale
 * the moment a build is rerun, and a wrong hash is not a small error: Scoop
 * refuses the install outright and the failure looks like a corrupt download.
 *
 * So the hash is read from `SHA256SUMS.txt` rather than typed, which means this
 * runs after `pnpm checksums` and cannot describe a build that was never made.
 *
 * What Scoop gives up, stated here because it is the reason the NSIS installer
 * stays: Scoop extracts an archive into its own directory. The `shortcuts` entry
 * below is what puts OpenStrawberry in the Start menu, and therefore in taskbar
 * search — but nothing here registers a default browser or claims a file type,
 * because a portable extraction touches no registry keys. A Scoop install can be
 * launched and found; it cannot be made the system default.
 *
 * Run: pnpm scoop:manifest [tag]
 * The tag defaults to `v${version}` from package.json.
 */
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const RELEASE_DIR = process.env["OPENSTRAWBERRY_RELEASE_DIR"] ?? "release";
const REPOSITORY = "justapileofashes/openstrawberry";

/** The executable Scoop points its Start-menu shortcut at, inside the archive. */
const EXECUTABLE = "OpenStrawberry.exe";

async function main() {
  const packageJson = JSON.parse(
    await readFile(new URL("../package.json", import.meta.url), "utf8")
  );

  /*
   * The tag, not the version.
   *
   * These differ on purpose: `package.json` carries `0.1.2` while the release is
   * tagged `v0.1.2-alpha.2`, because the prerelease suffix is what authorises an
   * unsigned build in the release workflow. Scoop's `$version` is substituted
   * into the download URL, so the manifest has to carry whatever the tag says or
   * autoupdate resolves to a URL that 404s.
   *
   * Which is why there is no default. This used to fall back to
   * `v${packageJson.version}` — `v0.1.2`, a tag that has never existed — and
   * silently wrote a manifest whose every URL pointed at nothing. A wrong hash
   * reads to a user as a corrupt download; a wrong tag reads as a missing
   * release. Neither is worth guessing at, so the tag is required.
   */
  const tag = process.argv[2];
  if (tag === undefined || tag.trim() === "") {
    console.error(
      "No tag given. Pass the release tag this manifest is for:\n\n" +
        "    pnpm scoop:manifest v0.1.2-alpha.3\n\n" +
        "It is not derivable from package.json, which carries no prerelease suffix."
    );
    process.exit(1);
  }
  if (!tag.startsWith("v")) {
    console.error(`Expected a tag beginning with "v", got ${tag}.`);
    process.exit(1);
  }
  const version = tag.slice(1);

  const artifact = "OpenStrawberry-win-x64.zip";
  const hash = await hashFor(artifact);
  if (hash === null) {
    console.error(
      `No checksum for ${artifact} in ${RELEASE_DIR}/SHA256SUMS.txt.\n` +
        "Build the Windows targets and run `pnpm checksums` first."
    );
    process.exit(1);
  }

  const base = `https://github.com/${REPOSITORY}/releases/download`;

  const manifest = {
    // Declared so an editor validates this file, and so a future field name is
    // checked against Scoop's own schema rather than against memory.
    $schema: "https://raw.githubusercontent.com/ScoopInstaller/Scoop/master/schema.json",
    version,
    description: packageJson.description,
    homepage: `https://github.com/${REPOSITORY}`,
    license: packageJson.license,
    architecture: {
      "64bit": {
        url: `${base}/${tag}/${artifact}`,
        hash
      }
    },
    // What puts it in the Start menu, and so in taskbar search.
    shortcuts: [[EXECUTABLE, "OpenStrawberry"]],
    /*
     * User data lives in %APPDATA%\OpenStrawberry, which Electron owns and which
     * is outside Scoop's directory, so there is no `persist` block: an update
     * replaces the application and leaves tabs, credentials, and settings where
     * they were. Listing them here would move them and orphan the originals.
     */
    checkver: {
      url: `https://api.github.com/repos/${REPOSITORY}/releases`,
      // Prereleases are the only releases so far, and the GitHub checkver
      // shorthand follows the *latest* release, which skips them.
      jsonpath: "$[0].tag_name",
      regex: "v([\\d.]+(?:-[\\w.]+)?)"
    },
    autoupdate: {
      architecture: {
        "64bit": {
          url: `${base}/v$version/${artifact}`
        }
      },
      hash: {
        url: `${base}/v$version/SHA256SUMS.txt`,
        // `extract` fetches that file and reads the digest out of it, which is
        // what makes autoupdate safe: the new hash comes from the release's own
        // published manifest rather than from hashing whatever was downloaded.
        mode: "extract",
        // The manifest is `<digest>  <name>` per line, so the file name is the
        // anchor. Escaped, because the name contains a dot.
        find: `([a-fA-F0-9]{64})\\s+${artifact.replace(/\./gu, "\\.")}`
      }
    }
  };

  const destination = join(RELEASE_DIR, "openstrawberry.json");
  await writeFile(destination, `${JSON.stringify(manifest, null, 4)}\n`, "utf8");

  console.log(`Wrote ${destination} for ${tag}`);
  console.log(`  ${artifact}`);
  console.log(`  sha256 ${hash}`);
  console.log(
    "\nInstall from it directly with:\n" +
      `  scoop install ${base.replace("/releases/download", "")}/releases/download/${tag}/openstrawberry.json\n`
  );
}

/** The published digest for one artifact, or null when it was never hashed. */
async function hashFor(name) {
  let text;
  try {
    text = await readFile(join(RELEASE_DIR, "SHA256SUMS.txt"), "utf8");
  } catch {
    return null;
  }

  for (const line of text.split("\n")) {
    const [digest, ...rest] = line.trim().split(/\s+/u);
    if (rest.join(" ") === name && /^[a-fA-F0-9]{64}$/u.test(digest ?? "")) return digest;
  }
  return null;
}

await main();
