#!/usr/bin/env node
/**
 * Validates every platform block in the packaging configuration, including the
 * ones this machine cannot build.
 *
 * This exists because of a bug it would have caught. `signingHashAlgorithms`
 * sat directly on `win`; electron-builder 26 moved the Windows signtool
 * settings into `win.signtoolOptions`, and the schema is validated before
 * anything is packaged - so the effect was not a signing problem but a total
 * refusal to build, with the message "configuration.win should be one of these:
 * null". The repository could not produce an installer at all, and nothing said
 * so until someone tried.
 *
 * The failure mode that matters is the one that stays hidden: a break in the
 * `mac` or `linux` block is invisible on a Windows machine, and would surface
 * only on a release runner, at the moment it is most expensive. Checking the
 * whole configuration against the schema costs nothing and makes a
 * platform-specific break a normal test failure.
 *
 * It reads the schema shipped inside `app-builder-lib` rather than a copy, so
 * it cannot fall out of step with the version actually installed - which is
 * precisely the thing that went wrong.
 */
import { readFileSync } from "node:fs";
import { globSync } from "node:fs";

const CONFIG_BLOCKS = [
  ["win", "WindowsConfiguration"],
  ["mac", "MacConfiguration"],
  ["linux", "LinuxConfiguration"],
  ["nsis", "NsisOptions"],
  ["dmg", "DmgOptions"],
  ["deb", "DebOptions"],
  ["rpm", "LinuxTargetSpecificOptions"],
  ["appImage", "AppImageOptions"]
];

/**
 * The root of the schema is the configuration shape itself.
 *
 * Checked as well as the blocks above, because for a while it was not, and the
 * gap had exactly the shape this script exists to close: an unknown key sitting
 * directly on `build` passed every check here and then stopped electron-builder
 * dead with "configuration has an unknown property". The blocks were validated
 * and the thing containing them was not.
 *
 * It is the same trap the comment keys in `package.json` are arranged around —
 * they live beside `build` rather than inside it — so this is the check that
 * makes that arrangement enforced rather than remembered.
 */
function rootProperties(schema) {
  const names = new Set(Object.keys(schema.properties ?? {}));
  for (const branch of [...(schema.allOf ?? []), ...(schema.anyOf ?? [])]) {
    for (const own of Object.keys(branch.properties ?? {})) names.add(own);
  }
  return names;
}

function loadSchema() {
  const matches = globSync("node_modules/.pnpm/**/app-builder-lib/scheme.json");
  if (matches.length === 0) {
    console.error("Could not find app-builder-lib's schema. Is electron-builder installed?");
    process.exit(1);
  }
  return JSON.parse(readFileSync(matches[0], "utf8"));
}

/**
 * Every property name a definition accepts.
 *
 * Follows `allOf` and `anyOf` composition, because electron-builder's platform
 * configurations inherit shared options that way; reading only `properties`
 * would report inherited options as unknown and make this check cry wolf.
 */
function propertiesOf(schema, name, seen = new Set()) {
  if (seen.has(name)) return new Set();
  seen.add(name);

  const definition = schema.definitions[name];
  if (definition === undefined) return new Set();

  const names = new Set(Object.keys(definition.properties ?? {}));

  for (const branch of [...(definition.allOf ?? []), ...(definition.anyOf ?? [])]) {
    if (typeof branch.$ref === "string") {
      for (const inherited of propertiesOf(schema, branch.$ref.replace("#/definitions/", ""), seen)) {
        names.add(inherited);
      }
    }
    for (const own of Object.keys(branch.properties ?? {})) names.add(own);
  }

  return names;
}

const schema = loadSchema();
const build = JSON.parse(readFileSync("package.json", "utf8")).build ?? {};

console.log("\nValidating packaging configuration against the installed schema\n");

let failures = 0;

/* The root first: an unknown key here refuses every target, not one of them. */
const rootAllowed = rootProperties(schema);
const unknownAtRoot = Object.keys(build).filter((name) => !rootAllowed.has(name));

if (rootAllowed.size === 0) {
  console.log("  warn  build: the schema exposes no root properties to check against");
} else if (unknownAtRoot.length === 0) {
  console.log(`  ok    build: ${Object.keys(build).length} option(s) recognised`);
} else {
  failures += unknownAtRoot.length;
  for (const name of unknownAtRoot) {
    console.log(`  FAIL  build.${name} is not an electron-builder option`);
    if (name.startsWith("comment")) {
      console.log("        Comment keys belong beside `build` in package.json, not inside it.");
    }
  }
}

for (const [key, definition] of CONFIG_BLOCKS) {
  const configured = build[key];
  if (configured === undefined || typeof configured !== "object") continue;

  const allowed = propertiesOf(schema, definition);
  if (allowed.size === 0) {
    console.log(`  warn  ${key}: the schema has no definition named ${definition}`);
    continue;
  }

  const unknown = Object.keys(configured).filter((name) => !allowed.has(name));

  if (unknown.length === 0) {
    console.log(`  ok    ${key}: ${Object.keys(configured).length} option(s) recognised`);
    continue;
  }

  failures += unknown.length;
  for (const name of unknown) {
    console.log(`  FAIL  ${key}.${name} is not a ${definition} option`);
  }
}

if (failures > 0) {
  console.log(
    `\n${failures} unrecognised option(s). electron-builder validates the whole ` +
      "configuration before packaging, so this refuses every target, not just the " +
      "one the option belongs to.\n"
  );
}

/**
 * Expands the `!define`s a script declares about itself.
 *
 * The registry paths below are assembled from defines, so comparing the raw
 * text of a write against the raw text of a delete would call
 * `${OPENSTRAWBERRY_CAPABILITIES_KEY}` unrelated to `${OPENSTRAWBERRY_CLIENT_KEY}`
 * when one is literally built from the other. Defines electron-builder supplies
 * are left alone: they appear identically on both sides, so they compare fine
 * unexpanded.
 */
function expandDefines(source) {
  const defines = new Map();
  for (const [, name, value] of source.matchAll(/^\s*!define\s+(\w+)\s+"([^"]*)"/gmu)) {
    defines.set(name, value);
  }

  const expand = (value) => {
    let current = value;
    for (let pass = 0; pass < defines.size + 1; pass += 1) {
      const next = current.replace(/\$\{(\w+)\}/gu, (whole, name) => defines.get(name) ?? whole);
      if (next === current) break;
      current = next;
    }
    return current;
  };

  return expand;
}

/**
 * Checks the Windows installer script, as a script rather than as a filename.
 *
 * This exists because every way it can break is quiet. The registration it
 * performs is what puts OpenStrawberry in Settings > Default apps; nothing in a
 * build, a test, or a launch touches it, and its absence looks exactly like a
 * successful install right up until someone opens Default apps and finds
 * nothing there. Four failures are worth naming:
 *
 *   - The script is not referenced at all. `nsis.include` is optional, and an
 *     installer that includes nothing builds and installs perfectly.
 *   - A registry root is hardcoded. The installer is per-user, so a write to
 *     HKLM fails for want of elevation - and NSIS does not abort on a failed
 *     registry write, so the installer still reports success.
 *   - A key is created on install and not removed on uninstall, leaving a
 *     browser in the machine's Default apps list that is no longer installed.
 *   - `description` is dropped from package.json, which turns `APP_DESCRIPTION`
 *     into literal text inside the registration rather than a description.
 */
function verifyInstallerScript(build, manifest) {
  console.log("\nValidating the Windows installer script\n");

  const problems = [];
  const configured = build.nsis?.include;

  if (typeof configured !== "string") {
    problems.push(
      "nsis.include is not set, so the installer registers nothing with Windows " +
        "and the app cannot appear in Default apps"
    );
    return problems;
  }

  let source;
  try {
    source = readFileSync(configured, "utf8");
  } catch {
    problems.push(`nsis.include names ${configured}, which does not exist`);
    return problems;
  }

  for (const macro of ["customInstall", "customUnInstall"]) {
    if (!new RegExp(`^\\s*!macro\\s+${macro}\\b`, "mu").test(source)) {
      problems.push(`${configured} defines no ${macro} macro, so electron-builder skips it silently`);
    }
  }

  if (typeof manifest.description !== "string" || manifest.description === "") {
    problems.push("package.json has no description, which APP_DESCRIPTION interpolates into the registration");
  }

  // The name in `Software\RegisteredApplications` is also the name the app puts
  // in its Settings deep link, and the two live in different languages in
  // different files. Nothing at runtime would notice them drifting: Settings
  // answers an unrecognised name by opening the undifferentiated list, which is
  // exactly what the link did before it named anything.
  const navigation = readFileSync("src/shared/navigation.ts", "utf8");
  const registeredByInstaller = /^\s*!define\s+OPENSTRAWBERRY_CLIENT\s+"([^"]*)"/mu.exec(source);
  const registeredByApp = /WINDOWS_REGISTERED_APPLICATION\s*=\s*"([^"]*)"/u.exec(
    readFileSync("src/shared/default-browser.ts", "utf8")
  );

  if (registeredByInstaller === null) {
    problems.push(`${configured} defines no OPENSTRAWBERRY_CLIENT to register the app under`);
  } else if (registeredByApp === null) {
    problems.push("src/shared/default-browser.ts declares no WINDOWS_REGISTERED_APPLICATION");
  } else if (registeredByInstaller[1] !== registeredByApp[1]) {
    problems.push(
      `the installer registers "${registeredByInstaller[1]}" but the app links to ` +
        `"${registeredByApp[1]}", so its Settings link opens the full application list`
    );
  }

  // The file types the installer claims must be the ones the app will render.
  // This is the sharpest edge in the whole registration: an extension claimed
  // here and not honoured there means someone picks OpenStrawberry for their
  // .html files and gets an empty tab on every double-click, and nothing in a
  // build or a test would say so - the registry is right, the code is right,
  // and only the pair is wrong.
  const claimed = [...source.matchAll(/FileAssociations"\s+"(\.[a-z]+)"/gu)].map((m) => m[1]).sort();
  const rendered = /LOCAL_DOCUMENT_EXTENSIONS\s*=\s*\[([^\]]*)\]/u.exec(navigation);

  if (rendered === null) {
    problems.push("src/shared/navigation.ts declares no LOCAL_DOCUMENT_EXTENSIONS");
  } else {
    const honoured = [...rendered[1].matchAll(/"(\.[a-z]+)"/gu)].map((m) => m[1]).sort();
    const missing = claimed.filter((extension) => !honoured.includes(extension));
    const unclaimed = honoured.filter((extension) => !claimed.includes(extension));

    if (missing.length > 0) {
      problems.push(
        `${configured} registers ${missing.join(", ")}, which the app will not open - ` +
          "choosing OpenStrawberry for those files would open an empty tab"
      );
    }
    if (unclaimed.length > 0) {
      problems.push(
        `the app opens ${unclaimed.join(", ")} but the installer does not register it, ` +
          "so Windows never offers OpenStrawberry for those files"
      );
    }
  }

  const expand = expandDefines(source);
  const [install = "", uninstall = ""] = source.split(/^\s*!macro\s+customUnInstall\b/mu);

  const written = [];
  for (const [, root, key] of install.matchAll(/^\s*WriteReg\w+\s+(\S+)\s+"([^"]*)"/gmu)) {
    if (root !== "SHELL_CONTEXT") {
      problems.push(`${key} is written to ${root} rather than SHELL_CONTEXT, which a per-user install cannot reach`);
    }
    written.push(expand(key));
  }

  if (written.length === 0) {
    problems.push(`${configured} writes no registry keys at all`);
  }

  const removed = [];
  for (const [, root, key] of uninstall.matchAll(/^\s*DeleteReg\w+\s+(?:\/ifempty\s+)?(\S+)\s+"([^"]*)"/gmu)) {
    if (root !== "SHELL_CONTEXT") {
      problems.push(`${key} is removed from ${root} rather than SHELL_CONTEXT`);
    }
    removed.push(expand(key));
  }

  // electron-builder's own uninstaller deletes the Add/Remove Programs entry
  // wholesale, so a value this script adds to it needs no removal here.
  const removedByElectronBuilder = expand("${UNINSTALL_REGISTRY_KEY}");

  for (const key of new Set(written)) {
    if (key === removedByElectronBuilder) continue;
    const covered = removed.some((gone) => key === gone || key.startsWith(`${gone}\\`));
    if (!covered) problems.push(`${key} is created on install and never removed on uninstall`);
  }

  return problems;
}

/**
 * Every artifact name a release actually produces.
 *
 * Read out of the source rather than imported from `dist/`, because this script
 * runs before `pnpm build` in both the release chain and CI. It is the same
 * table `verify:artifacts` imports once a build exists, so a README link and the
 * release gate cannot disagree about what a release contains.
 */
function releaseArtifactNames() {
  // The tables carry prose between their entries; a comment is not a name.
  const source = readFileSync("src/shared/desktop-shell.ts", "utf8").replace(
    /\/\*[\s\S]*?\*\//gu,
    ""
  );

  const names = new Set();

  for (const table of ["PLANNED_RELEASE_ARTIFACTS", "UPDATE_ONLY_ARTIFACTS"]) {
    const body = new RegExp(`${table}[^{]*\\{([^}]*)\\}`, "u").exec(source);
    if (body === null) return null;
    for (const [, name] of body[1].matchAll(/:\s*"([^"]+)"/gu)) names.add(name);
  }

  return names;
}

/**
 * Checks that the README advertises a release that will actually exist.
 *
 * This exists because of a bug it would have caught. The README names the
 * release tag in ten places — three download buttons, five table rows, and the
 * `scoop install` command — and that tag is the only thing tying those URLs to
 * real files. A branch bumped every one of them to `v0.1.2-alpha.3` while the
 * newest published tag was still `v0.1.2-alpha.2`, and nothing objected: the
 * links are well formed, the build is green, and the failure is a 404 that only
 * someone clicking the front page ever sees.
 *
 * Four checks, and the last is the one that matters at release time:
 *
 *   - Every download URL names the same tag. A partial bump is worse than none,
 *     because some buttons work and the rest read as a broken mirror.
 *   - Every artifact named is one a release produces.
 *   - The tag is `v<version>` from package.json, optionally with a prerelease
 *     suffix. This catches the reverse drift — a version bumped in package.json
 *     and forgotten in the README — and it is why defaulting a generated
 *     manifest to `v${version}` was wrong: `v0.1.2` is a tag that never existed.
 *   - When OPENSTRAWBERRY_RELEASE_TAG is set, the README's tag equals it. The
 *     release workflow sets it from the pushed tag, so tagging a release whose
 *     README points elsewhere fails here rather than publishing.
 */
function verifyDownloadLinks(manifest) {
  console.log("\nValidating the release the README advertises\n");

  const problems = [];
  const readme = readFileSync("README.md", "utf8");
  const links = [...readme.matchAll(/releases\/download\/([^/\s)]+)\/([^)\s"']+)/gu)];

  if (links.length === 0) {
    console.log("  FAIL  README.md links to no release artifacts at all");
    return 1;
  }

  const tags = [...new Set(links.map((link) => link[1]))];
  const artifacts = [...new Set(links.map((link) => link[2]))];

  if (tags.length > 1) {
    problems.push(
      `README.md advertises ${tags.length} different tags (${tags.join(", ")}) — a partial ` +
        "version bump leaves some download links working and the rest returning 404"
    );
  }

  const known = releaseArtifactNames();
  if (known === null) {
    problems.push(
      "src/shared/desktop-shell.ts declares no PLANNED_RELEASE_ARTIFACTS or " +
        "UPDATE_ONLY_ARTIFACTS to check the linked names against"
    );
  } else {
    // A release asset rather than a build artifact, so it is not in that table:
    // `scoop install <url>` fetches this manifest straight from the release.
    known.add("openstrawberry.json");
    for (const artifact of artifacts) {
      if (!known.has(artifact)) {
        problems.push(`README.md links to ${artifact}, which no release produces`);
      }
    }
  }

  for (const tag of tags) {
    if (tag !== `v${manifest.version}` && !tag.startsWith(`v${manifest.version}-`)) {
      problems.push(
        `README.md advertises ${tag}, which is neither v${manifest.version} nor a ` +
          "prerelease of it — package.json and the README disagree about which release this is"
      );
    }
  }

  const expected = (process.env.OPENSTRAWBERRY_RELEASE_TAG ?? "").trim();
  if (expected.length > 0 && !tags.includes(expected)) {
    problems.push(
      `this release is tagged ${expected}, but README.md points at ${tags.join(", ")} — ` +
        "publishing it would ship a front page whose download links miss this very release"
    );
  }

  for (const problem of problems) console.log(`  FAIL  ${problem}`);

  if (problems.length === 0) {
    console.log(
      `  ok    README.md advertises ${tags[0]}: ${artifacts.length} artifact(s), ` +
        "each one a release produces"
    );
  }

  return problems.length;
}

const manifest = JSON.parse(readFileSync("package.json", "utf8"));
const installerProblems = verifyInstallerScript(build, manifest);

for (const problem of installerProblems) console.log(`  FAIL  ${problem}`);
if (installerProblems.length === 0) {
  console.log(`  ok    ${build.nsis.include} registers OpenStrawberry with Windows and unregisters it cleanly`);
}

const downloadProblems = verifyDownloadLinks(manifest);

if (failures > 0 || installerProblems.length > 0 || downloadProblems > 0) process.exit(1);

console.log("\nEvery platform block validates, including those this machine cannot build.\n");
