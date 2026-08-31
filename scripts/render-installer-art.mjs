/**
 * Renders the Windows installer's artwork: two BMPs and two ICOs.
 *
 * NSIS is the one surface in this project that cannot be styled with CSS. What
 * it does accept is four images, and until now the build supplied none of them,
 * so a person installing a browser about warm monochrome light met stock grey.
 * This script produces them from the same design tokens the app uses.
 *
 * Run with:  pnpm installer:art
 *
 * Two formats, and both are old:
 *
 *   - **BMP, 24-bit, uncompressed.** MUI's header and sidebar slots take
 *     nothing else. No alpha channel exists in this format, which is why both
 *     images are drawn on an opaque `--bg-deep` ground rather than composited.
 *   - **ICO with BMP entries.** An .ico may embed PNG data, but only Vista and
 *     later read it, and NSIS itself parses the icon at compile time. Classic
 *     DIB entries are what every consumer of this file understands.
 *
 * Rendering goes through SVG on a canvas, the way `render-icon.mjs` does, rather
 * than through `capturePage`: the capture path returns an image at the display's
 * scale factor, so the same command would emit 164x314 on one machine and
 * 328x628 on another. A canvas is told its size and obeys.
 */
import { app, BrowserWindow } from "electron";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

/* The tokens, copied from src/renderer/styles.css :root. */
const BG_DEEP = "#08080a";
const INK_STRONG = "#faf6ec";
const INK_MUTED = "#a09a8e";
const SHINE = "219, 230, 250";
const ACCENT_WARM = "214, 205, 182";
const BAD = "160, 130, 120";

const ICO_SIZES = [16, 32, 48, 64, 128, 256];

function fail(reason) {
  console.error(`installer art failed: ${reason}`);
  app.exit(1);
}

process.on("uncaughtException", (error) => fail(String(error?.stack ?? error)));
setTimeout(() => fail("timed out after 45s"), 45_000).unref?.();

/**
 * The ambient field, as an SVG filter rather than a CSS one.
 *
 * `stdDeviation` is scaled to the artwork rather than fixed, so the header's
 * single pool reads as the same material as the sidebar's pair instead of as a
 * hard-edged circle on a smaller canvas.
 */
function pool({ cx, cy, r, rgb, alpha, blur }) {
  return `
    <g filter="url(#soften)">
      <radialGradient id="g${cx}${cy}" cx="50%" cy="50%" r="50%">
        <stop offset="0%" stop-color="rgb(${rgb})" stop-opacity="${alpha}"/>
        <stop offset="52%" stop-color="rgb(${rgb})" stop-opacity="${alpha * 0.32}"/>
        <stop offset="76%" stop-color="rgb(${rgb})" stop-opacity="0"/>
      </radialGradient>
      <circle cx="${cx}" cy="${cy}" r="${r}" fill="url(#g${cx}${cy})"/>
    </g>`.replace("soften", `soften${blur}`);
}

function filterDef(blur) {
  return `<filter id="soften${blur}" x="-60%" y="-60%" width="220%" height="220%">
    <feGaussianBlur stdDeviation="${blur}"/>
  </filter>`;
}

/**
 * The app's own mark, embedded rather than redrawn.
 *
 * An earlier version of this script drew an approximation here, and the result
 * was an installer wearing a different logo from the application it installs -
 * the exact inconsistency the artwork exists to remove. `resources/icon.svg` is
 * the one mark, so it is rasterised once and placed as an image.
 */
function mark(x, y, size, iconPng) {
  return `<image x="${x}" y="${y}" width="${size}" height="${size}" href="${iconPng}"/>`;
}

/** 164x314: the welcome and finish pages. The only slot with room to breathe. */
function sidebarSvg(tone, iconPng) {
  const rgb = tone === "remove" ? BAD : ACCENT_WARM;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="164" height="314" viewBox="0 0 164 314">
    <defs>${filterDef(34)}</defs>
    <rect width="164" height="314" fill="${BG_DEEP}"/>
    ${pool({ cx: 26, cy: 54, r: 118, rgb: SHINE, alpha: 0.5, blur: 34 })}
    ${pool({ cx: 150, cy: 268, r: 96, rgb, alpha: 0.34, blur: 34 })}
    ${mark(18, 194, 28, iconPng)}
    <text x="18" y="248" fill="${INK_STRONG}" font-family="Segoe UI, sans-serif"
          font-size="19" font-weight="200" letter-spacing="-0.6">Open</text>
    <text x="18" y="268" fill="${INK_STRONG}" font-family="Segoe UI, sans-serif"
          font-size="19" font-weight="200" letter-spacing="-0.6">Strawberry</text>
    <text x="18" y="288" fill="${INK_MUTED}" font-family="Segoe UI, sans-serif"
          font-size="9.5">A local-first agentic browser.</text>
  </svg>`;
}

/** 150x57: the strip above every inner page. */
function headerSvg(tone, iconPng) {
  const rgb = tone === "remove" ? BAD : SHINE;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="150" height="57" viewBox="0 0 150 57">
    <defs>${filterDef(22)}</defs>
    <rect width="150" height="57" fill="${BG_DEEP}"/>
    ${pool({ cx: 132, cy: 2, r: 62, rgb, alpha: 0.44, blur: 22 })}
    ${mark(12, 18, 21, iconPng)}
    <text x="40" y="33" fill="${INK_STRONG}" font-family="Segoe UI, sans-serif"
          font-size="11" font-weight="300">OpenStrawberry</text>
  </svg>`;
}

/**
 * 24-bit BMP from RGBA pixels.
 *
 * Rows run bottom-up and each is padded to a four-byte boundary - both are
 * properties of the format rather than choices. Alpha is dropped onto the
 * opaque ground the artwork already carries.
 */
function encodeBmp(rgba, width, height) {
  const rowBytes = width * 3;
  const padding = (4 - (rowBytes % 4)) % 4;
  const imageSize = (rowBytes + padding) * height;
  const out = Buffer.alloc(54 + imageSize);

  out.write("BM", 0, "ascii");
  out.writeUInt32LE(out.length, 2);
  out.writeUInt32LE(54, 10);
  out.writeUInt32LE(40, 14);
  out.writeInt32LE(width, 18);
  out.writeInt32LE(height, 22);
  out.writeUInt16LE(1, 26);
  out.writeUInt16LE(24, 28);
  out.writeUInt32LE(imageSize, 34);
  out.writeInt32LE(2835, 38);
  out.writeInt32LE(2835, 42);

  let at = 54;
  for (let y = height - 1; y >= 0; y -= 1) {
    for (let x = 0; x < width; x += 1) {
      const from = (y * width + x) * 4;
      out[at] = rgba[from + 2];
      out[at + 1] = rgba[from + 1];
      out[at + 2] = rgba[from];
      at += 3;
    }
    at += padding;
  }
  return out;
}

/**
 * ICO with 32-bit DIB entries.
 *
 * The header in each entry declares twice the real height, which is the
 * format's way of saying the colour rows are followed by an AND mask. The mask
 * is fully transparent-to-opaque nonsense on a 32-bit icon and every reader
 * ignores it, but a file without one is rejected.
 */
function encodeIco(images) {
  const entries = images.map(({ rgba, size }) => {
    const rowBytes = size * 4;
    const maskRow = Math.ceil(size / 32) * 4;
    const body = Buffer.alloc(40 + rowBytes * size + maskRow * size);

    body.writeUInt32LE(40, 0);
    body.writeInt32LE(size, 4);
    body.writeInt32LE(size * 2, 8);
    body.writeUInt16LE(1, 12);
    body.writeUInt16LE(32, 14);
    body.writeUInt32LE(rowBytes * size, 20);

    let at = 40;
    for (let y = size - 1; y >= 0; y -= 1) {
      for (let x = 0; x < size; x += 1) {
        const from = (y * size + x) * 4;
        body[at] = rgba[from + 2];
        body[at + 1] = rgba[from + 1];
        body[at + 2] = rgba[from];
        body[at + 3] = rgba[from + 3];
        at += 4;
      }
    }
    return { size, body };
  });

  const dir = Buffer.alloc(6 + entries.length * 16);
  dir.writeUInt16LE(0, 0);
  dir.writeUInt16LE(1, 2);
  dir.writeUInt16LE(entries.length, 4);

  let offset = dir.length;
  entries.forEach((entry, index) => {
    const at = 6 + index * 16;
    // 256 is written as 0: the field is one byte and the format predates it.
    dir.writeUInt8(entry.size >= 256 ? 0 : entry.size, at);
    dir.writeUInt8(entry.size >= 256 ? 0 : entry.size, at + 1);
    dir.writeUInt16LE(1, at + 4);
    dir.writeUInt16LE(32, at + 6);
    dir.writeUInt32LE(entry.body.length, at + 8);
    dir.writeUInt32LE(offset, at + 12);
    offset += entry.body.length;
  });

  return Buffer.concat([dir, ...entries.map((entry) => entry.body)]);
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 400,
    height: 400,
    show: false,
    webPreferences: { sandbox: true, contextIsolation: true, offscreen: true }
  });
  await win.loadURL("data:text/html;charset=utf-8,<meta charset=utf-8><body></body>");

  /** Rasterise one SVG at an exact pixel size and hand back raw RGBA. */
  const raster = async (svg, width, height) => {
    const encoded = await win.webContents.executeJavaScript(`
      (async () => {
        const url = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(${JSON.stringify(svg)});
        const image = new Image();
        await new Promise((resolve, reject) => {
          image.onload = resolve;
          image.onerror = () => reject(new Error("svg failed to decode"));
          image.src = url;
        });
        const canvas = document.createElement("canvas");
        canvas.width = ${width};
        canvas.height = ${height};
        const ctx = canvas.getContext("2d");
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = "high";
        ctx.clearRect(0, 0, ${width}, ${height});
        ctx.drawImage(image, 0, 0, ${width}, ${height});
        const data = ctx.getImageData(0, 0, ${width}, ${height}).data;
        let binary = "";
        for (let i = 0; i < data.length; i += 1) binary += String.fromCharCode(data[i]);
        return btoa(binary);
      })()
    `);
    return Buffer.from(encoded, "base64");
  };

  const written = [];
  const write = (name, buffer) => {
    writeFileSync(join(root, "resources", name), buffer);
    written.push(`${name} (${buffer.length.toLocaleString()} bytes)`);
  };

  /*
   * The mark, as a PNG data URI the artwork SVGs can place.
   *
   * Rendered at 4x the largest use and scaled down by the `<image>`, because the
   * sidebar is rasterised once at 164px wide and a mark drawn at its final 28px
   * would carry that resolution into a canvas doing its own smoothing.
   */
  const iconSource = readFileSync(join(root, "resources", "icon.svg"), "utf8");
  const iconPng = await win.webContents.executeJavaScript(`
    (async () => {
      const url = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(${JSON.stringify(iconSource)});
      const image = new Image();
      await new Promise((resolve, reject) => {
        image.onload = resolve;
        image.onerror = () => reject(new Error("icon failed to decode"));
        image.src = url;
      });
      const canvas = document.createElement("canvas");
      canvas.width = 112;
      canvas.height = 112;
      const ctx = canvas.getContext("2d");
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(image, 0, 0, 112, 112);
      return canvas.toDataURL("image/png");
    })()
  `);

  write("installer-sidebar.bmp", encodeBmp(await raster(sidebarSvg("install", iconPng), 164, 314), 164, 314));
  write("installer-header.bmp", encodeBmp(await raster(headerSvg("install", iconPng), 150, 57), 150, 57));
  write("uninstaller-sidebar.bmp", encodeBmp(await raster(sidebarSvg("remove", iconPng), 164, 314), 164, 314));
  write("uninstaller-header.bmp", encodeBmp(await raster(headerSvg("remove", iconPng), 150, 57), 150, 57));

  const frames = [];
  for (const size of ICO_SIZES) {
    frames.push({ size, rgba: await raster(iconSource, size, size) });
  }
  const ico = encodeIco(frames);
  write("installer-icon.ico", ico);
  write("uninstaller-icon.ico", ico);

  console.log(`rendered installer artwork:\n  ${written.join("\n  ")}`);

  win.destroy();
  app.exit(0);
});
