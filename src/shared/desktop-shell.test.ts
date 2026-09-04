import { describe, expect, it } from "vitest";
import {
  APP_ID,
  BLANK_PAGE,
  DESKTOP_NAME,
  PLANNED_RELEASE_ARTIFACTS,
  PRODUCT_NAME,
  PROFILE_PARTITION,
  RELEASE_READY,
  UPDATE_CHANNEL_ENABLED,
  UPDATE_ONLY_ARTIFACTS,
  plannedArtifactName,
  usesCustomWindowControls
} from "./desktop-shell.js";

describe("desktop identity", () => {
  it("uses the stable native identity", () => {
    expect(APP_ID).toBe("io.openstrawberry.browser");
    expect(PRODUCT_NAME).toBe("OpenStrawberry");
    expect(DESKTOP_NAME).toBe("openstrawberry");
  });

  it("renders guest content in an app-owned persistent partition", () => {
    expect(PROFILE_PARTITION).toBe("persist:openstrawberry-default");
    expect(PROFILE_PARTITION.startsWith("persist:")).toBe(true);
  });

  it("uses a neutral blank start page rather than a live example domain", () => {
    expect(BLANK_PAGE).toBe("about:blank");
  });
});

describe("window controls", () => {
  it("leaves macOS its native traffic lights", () => {
    expect(usesCustomWindowControls("darwin")).toBe(false);
  });

  it("draws its own controls everywhere the title bar is hidden", () => {
    expect(usesCustomWindowControls("win32")).toBe(true);
    expect(usesCustomWindowControls("linux")).toBe(true);
    // An unrecognised platform gets the hidden title bar and the controls that
    // go with it, never a hidden title bar with no way to close the window.
    expect(usesCustomWindowControls("freebsd")).toBe(true);
  });
});

describe("planned release artifacts", () => {
  it("matches the documented per-platform names", () => {
    expect(plannedArtifactName("mac-universal")).toBe("OpenStrawberry-mac-universal.dmg");
    expect(plannedArtifactName("win-x64")).toBe("OpenStrawberry-win-x64.exe");
    expect(plannedArtifactName("linux-appimage")).toBe("OpenStrawberry-linux-x86_64.AppImage");
    expect(plannedArtifactName("linux-deb")).toBe("OpenStrawberry-linux-amd64.deb");
    expect(plannedArtifactName("linux-rpm")).toBe("OpenStrawberry-linux-x86_64.rpm");
  });

  it("ships a portable Windows archive for Scoop alongside the installer", () => {
    /*
     * Two Windows artifacts, and the pair is the point. The installer is the
     * only one that registers the browser with Windows; the archive is the only
     * one that installs without a certificate, because Scoop extracts it rather
     * than executing a downloaded installer. Neither replaces the other.
     */
    expect(plannedArtifactName("win-x64")).toBe("OpenStrawberry-win-x64.exe");
    expect(plannedArtifactName("win-x64-portable")).toBe("OpenStrawberry-win-x64.zip");
  });

  it("keeps the two Windows artifacts to one name and two extensions", () => {
    // electron-builder is configured with `OpenStrawberry-win-x64.${ext}`, so
    // asserting the relation rather than the second literal means a rename
    // cannot leave the Scoop manifest pointing at a file that is not built.
    const installer = plannedArtifactName("win-x64");
    expect(plannedArtifactName("win-x64-portable")).toBe(installer.replace(/\.exe$/u, ".zip"));
  });

  it("cannot be mutated at runtime", () => {
    expect(Object.isFrozen(PLANNED_RELEASE_ARTIFACTS)).toBe(true);
  });

  it("names the artifact the macOS update channel actually installs", () => {
    /*
     * Squirrel.Mac can only apply an update delivered as a ZIP, so this is the
     * file that replaces the application on every Mac that already has it. It
     * was absent from the planned list, and `verify:artifacts` checks only what
     * is listed - so its signature and notarisation went unverified while the
     * run reported that everything had passed.
     */
    expect(UPDATE_ONLY_ARTIFACTS["mac-universal"]).toBe("OpenStrawberry-mac-universal.zip");
  });

  it("keeps the two macOS artifacts to one name and two extensions", () => {
    // electron-builder is configured with `OpenStrawberry-mac-universal.${ext}`,
    // so the DMG and the ZIP differ only in extension. Asserting the relation
    // rather than the second literal means the pair cannot drift apart.
    const dmg = plannedArtifactName("mac-universal");
    expect(UPDATE_ONLY_ARTIFACTS["mac-universal"]).toBe(dmg.replace(/\.dmg$/u, ".zip"));
  });

  it("claims no update-only artifact where the platform has none", () => {
    // Windows updates through the same .exe that is already checked, and Linux
    // artifacts carry no embedded signature to check at all. An entry here would
    // make `verify:artifacts` demand a file the build never produces.
    expect(UPDATE_ONLY_ARTIFACTS["win-x64"]).toBeUndefined();
    // The portable zip is distributed, not update metadata: Scoop installs from
    // it. Listing it here would say the opposite.
    expect(UPDATE_ONLY_ARTIFACTS["win-x64-portable"]).toBeUndefined();
    expect(UPDATE_ONLY_ARTIFACTS["linux-appimage"]).toBeUndefined();
    expect(UPDATE_ONLY_ARTIFACTS["linux-deb"]).toBeUndefined();
    expect(UPDATE_ONLY_ARTIFACTS["linux-rpm"]).toBeUndefined();
    expect(Object.isFrozen(UPDATE_ONLY_ARTIFACTS)).toBe(true);
  });

  it("only claims release readiness while a published channel exists", () => {
    // Both halves of the gate move together or not at all. Release readiness
    // means there is a channel to talk to; an enabled channel with nothing
    // published resolves 404s, and a published channel the app will not read is
    // a release nobody receives. The pair is asserted rather than each value,
    // so this test says what the invariant is instead of restating a constant.
    expect(UPDATE_CHANNEL_ENABLED).toBe(RELEASE_READY);
  });
});
