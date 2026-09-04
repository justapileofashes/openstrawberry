/**
 * Stable desktop identity and the release artifact names OpenStrawberry intends
 * to publish. These names are documented so packaging and release tooling agree
 * on them, but naming an artifact here does not mean it exists or is signed.
 */

export const APP_ID = "io.openstrawberry.browser";
export const PRODUCT_NAME = "OpenStrawberry";
export const DESKTOP_NAME = "openstrawberry";

/** The persistent, app-owned session partition every guest view renders into. */
export const PROFILE_PARTITION = "persist:openstrawberry-default";

/**
 * The neutral internal page used for first launch, new tabs, and any empty
 * restore slot. This is the only non-HTTP(S) URL the navigation policy allows.
 */
export const BLANK_PAGE = "about:blank";

/**
 * Whether OpenStrawberry draws its own window controls on this platform.
 *
 * macOS keeps its native traffic lights, which sit inset over the chrome and are
 * what users there expect. Everywhere else the system title bar is hidden and
 * the chrome supplies minimise, maximise, and close itself.
 *
 * Both sides read this one function: the main process to decide the title-bar
 * style, the renderer to decide whether to render the controls. They cannot
 * disagree and leave a window with two sets of buttons, or none.
 */
export function usesCustomWindowControls(platform: string): boolean {
  return platform !== "darwin";
}

export type ReleasePlatform =
  | "mac-universal"
  | "win-x64"
  | "win-x64-portable"
  | "linux-appimage"
  | "linux-deb"
  | "linux-rpm";

export const PLANNED_RELEASE_ARTIFACTS: Readonly<Record<ReleasePlatform, string>> = Object.freeze({
  "mac-universal": "OpenStrawberry-mac-universal.dmg",
  "win-x64": "OpenStrawberry-win-x64.exe",
  /*
   * The portable Windows build, which exists for Scoop.
   *
   * Scoop extracts an archive rather than running an installer, and that is the
   * whole reason this target is here: an unsigned NSIS installer downloaded and
   * executed is what SmartScreen inspects, while an archive Scoop unpacks is
   * not. It is the one Windows channel that works today without a certificate.
   *
   * What it gives up is what the installer does *besides* copying files. The
   * NSIS script registers OpenStrawberry as a candidate browser and claims the
   * local-document file types; a portable extraction touches none of that, so a
   * Scoop install can be launched and searched for but cannot be made the
   * system default. The Start-menu entry is the manifest's doing rather than
   * this build's - see `scripts/scoop-manifest.mjs`, which generates it.
   */
  "win-x64-portable": "OpenStrawberry-win-x64.zip",
  "linux-appimage": "OpenStrawberry-linux-x86_64.AppImage",
  "linux-deb": "OpenStrawberry-linux-amd64.deb",
  "linux-rpm": "OpenStrawberry-linux-x86_64.rpm"
});

/**
 * Artifacts the update channel installs, which nobody downloads by hand.
 *
 * The list above is what a *person* fetches from a releases page. This is the
 * other half, and leaving it out of that list was a hole in the release gate
 * rather than a tidiness question: Squirrel.Mac can only apply an update
 * delivered as a ZIP, so on macOS the DMG is what someone installs once and this
 * ZIP is what every already-installed copy silently replaces itself with.
 *
 * `verify:artifacts` checked only the planned list, so the DMG's signature and
 * notarisation were proven and the ZIP's were never looked at - and the run
 * still printed "All checks passed". The artifact carrying code onto machines
 * that already trust this application was the one artifact nothing verified.
 *
 * Windows and Linux need no equivalent. NSIS updates are delivered as the same
 * `.exe` that is already checked, and Linux artifacts carry no embedded
 * signature at all.
 */
export const UPDATE_ONLY_ARTIFACTS: Readonly<Partial<Record<ReleasePlatform, string>>> =
  Object.freeze({
    "mac-universal": "OpenStrawberry-mac-universal.zip"
  });

/**
 * Whether published artifacts and update metadata exist for this build to talk
 * to at all.
 *
 * True since v0.1.0-alpha.1: installers are published for all three platforms,
 * with `latest*.yml` beside them, and the update channel resolves against real
 * files rather than a 404.
 *
 * It does **not** mean signed. Those artifacts are an unsigned prerelease, and
 * the signing gate in `docs/RELEASES.md` is still open - which matters most
 * exactly here, because an unsigned update is code fetched from the network and
 * run. What holds in the meantime is transport security and the checksums in
 * the published metadata, and that is a weaker claim than a signature. The two
 * facts are tracked separately on purpose: this constant is about whether there
 * is a channel, `docs/RELEASES.md` is about whether its contents are vouched
 * for, and conflating them is how an unsigned update ships while a boolean
 * claims otherwise.
 */
export const RELEASE_READY = true;

/**
 * Whether the artifacts this channel would fetch are signed.
 *
 * The fourth fact in the gate, and the one that was missing. The comment above
 * already said that "there is a channel" and "its contents are vouched for" are
 * separate facts and that conflating them is how an unsigned update ships while
 * a boolean claims otherwise - but only the first of the two was ever consulted,
 * so the second was documentation rather than a control. An update is the one
 * feature that fetches code and runs it, and the whole of what stood between a
 * published artifact and execution was a checksum in metadata served from the
 * same place as the artifact.
 *
 * False until `docs/RELEASES.md`'s signing gate closes. Two platforms make the
 * cost of leaving it true concrete: on Windows, `electron-updater` can only
 * check a publisher name when there is a signature to read it from; on macOS,
 * Squirrel.Mac cannot apply an unsigned update at all, so the channel there was
 * offering a download that could never install.
 */
export const ARTIFACTS_SIGNED = false;

/**
 * Whether the channel may offer prereleases.
 *
 * False, and separate from the gate above rather than folded into it: these are
 * different questions. The gate asks whether this build may update at all; this
 * asks which releases count. It was hard-coded true at the one call site, which
 * meant a stable channel silently included every alpha - and, with the gate
 * open, that an unsigned prerelease was the *most likely* thing to be installed.
 */
export const ALLOW_PRERELEASE_UPDATES = false;

/**
 * The update channel's own switch, mirroring `openstrawberryUpdateChannel` in
 * `package.json`.
 *
 * Held here as well as there because the gate is a conjunction of three
 * independent facts, and a conjunction is only worth something if its parts are
 * genuinely separate. This one is the maintainer's intent to publish updates at
 * all; `RELEASE_READY` is whether the artifacts justify it; `app.isPackaged` is
 * whether this build could sensibly replace itself.
 */
export const UPDATE_CHANNEL_ENABLED = true;

export function plannedArtifactName(platform: ReleasePlatform): string {
  return PLANNED_RELEASE_ARTIFACTS[platform];
}
