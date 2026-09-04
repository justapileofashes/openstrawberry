#!/usr/bin/env node
/**
 * Drives the agent's browser loop in a real application against a real page.
 *
 * The unit suite covers the executor against a fake port, which is the right
 * shape for a decision table and the wrong shape for four questions that are
 * about Chromium rather than about this code. `todo.md` listed them as things
 * only a manual pass could settle, and a manual pass is one nobody repeats:
 *
 *   1. Does `sendInputEvent` reach a `WebContentsView` whose window is not
 *      focused? Every action here is a synthesised input event, and if they were
 *      silently dropped for an unfocused window then an agent working while the
 *      user is in another application would do nothing at all, successfully.
 *   2. Does refusing to act in a detached pane fire where it should, and *only*
 *      there? This app detaches the views of inactive panes, and a view that is
 *      not composited has zero geometry, so every click would land at the
 *      origin. The refusal has to be exact: too broad and it breaks the pane the
 *      user is looking at.
 *   3. Does the element walk find enough on a real page to be worth calling?
 *   4. Does a native `<select>` respond to the keyboard path? Its list is drawn
 *      by the operating system, outside the coordinate space every other action
 *      uses, and it was the one most likely to need a different approach.
 *
 * Two more are checked here because they are the security properties rather than
 * capabilities: a click on a submit control stops for approval every time, and a
 * refused submit does not submit anyway.
 *
 * Nothing is mocked except the user's answer at the gate. Real `BrowserManager`,
 * real `WebContentsView`s, a real page over loopback, and the same
 * `runNamedBrowserTool` entrance an agent reaches over MCP.
 *
 * Run: pnpm verify:agent   (needs `pnpm build` first)
 */
import { app, BrowserWindow, session } from "electron";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const DIST = new URL("../dist/main/", import.meta.url);
const load = (name) => import(new URL(`${name}.js`, DIST).href);

/**
 * The page under test.
 *
 * Deliberately ordinary markup rather than anything clever: a text input, a
 * native select, a checkbox, a plain button, a submit button, links, and a
 * table. Each one is a thing the tools claim to handle.
 */
const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><title>Agent harness</title></head>
<body>
  <h1>Harness</h1>
  <p id="log">untouched</p>
  <form id="f" onsubmit="event.preventDefault(); document.getElementById('log').textContent='submitted';">
    <label for="name">Name</label>
    <input id="name" name="name" type="text" />
    <label for="colour">Colour</label>
    <select id="colour" name="colour">
      <option value="red">Red</option>
      <option value="green">Green</option>
      <option value="blue">Blue</option>
    </select>
    <label><input id="agree" type="checkbox" /> Agree</label>
    <button id="go" type="button" onclick="document.getElementById('log').textContent='clicked'">Press me</button>
    <button id="send" type="submit">Send it</button>
  </form>
  <a href="https://example.com/one">First link</a>
  <a href="https://example.com/two">Second link</a>
  <table><thead><tr><th>City</th><th>Count</th></tr></thead>
    <tbody><tr><td>Oslo</td><td>3</td></tr><tr><td>Lima</td><td>7</td></tr></tbody>
  </table>
</body></html>`;

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok });
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name}${detail === undefined ? "" : ` — ${detail}`}`);
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(PAGE);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}/`;

  const { BrowserManager } = await load("browser-manager");
  const { runNamedBrowserTool } = await load("browser-tools");
  const { SnapshotRegistry } = await load("snapshot-registry");

  console.log(`\nDriving the browser tools against ${origin}\n`);

  const window = new BrowserWindow({
    width: 1200,
    height: 900,
    show: true,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false }
  });

  const stateDir = mkdtempSync(join(tmpdir(), "openstrawberry-verify-agent-"));
  const manager = new BrowserManager({
    window,
    profile: session.fromPartition("persist:openstrawberry-verify-agent"),
    sessionFilePath: join(stateDir, "session.json"),
    publish: () => undefined
  });

  // Without a viewport the views are never composited, every rectangle is zero,
  // and every click lands at the origin — which is the failure mode question 2
  // is about, so it must not be the accidental state of the whole run.
  manager.setViewport("primary", { x: 0, y: 0, width: 1200, height: 800 });

  // The adapter `src/main/index.ts` builds. The manager is deliberately not a
  // port itself; two of the port's methods are named differently on it.
  const port = {
    snapshot: () => manager.snapshot(),
    createTab: (paneId, url) => manager.createTab(paneId, url),
    closeTab: (tabId) => manager.closeTab(tabId),
    navigate: (tabId, address) => manager.navigate(tabId, address),
    goBack: (tabId) => manager.goBack(tabId),
    goForward: (tabId) => manager.goForward(tabId),
    reload: (tabId) => manager.reload(tabId),
    contentsFor: (tabId) => manager.contentsFor(tabId),
    generationFor: (tabId) => manager.navigationGenerationFor(tabId),
    viewportFor: (tabId) => manager.drawnViewportFor(tabId)
  };

  const tabId = manager.createTab("primary", origin, { activate: true }).tabs.at(-1).id;
  await wait(2500);

  const approvals = [];
  const allowing = {
    agentName: "Verifier",
    granted: () => true,
    grant: () => undefined,
    ownTabs: () => new Set(),
    snapshots: new SnapshotRegistry(),
    approve: (toolName) => {
      approvals.push(toolName);
      return Promise.resolve(true);
    },
    mayInteract: () => Promise.resolve(true)
  };

  const call = (name, args) => runNamedBrowserTool(port, allowing, name, args);
  const read = (expression) => manager.contentsFor(tabId).executeJavaScript(expression);

  /* 3. The element walk ---------------------------------------------------- */

  const shot = await call("snapshot", { tabId });
  const lines = shot.text.split("\n");
  check(
    "the element walk finds the interactive elements on a real page",
    !shot.isError && [...shot.text.matchAll(/\be\d+\b/gu)].length >= 5,
    `${lines.length} lines`
  );

  /*
   * References are resolved by role *and* accessible name.
   *
   * Not by substring: a `region` node's accessible name is everything inside it
   * concatenated, so searching for "Press me" finds the container before the
   * button and the click lands on the wrong thing. Worth stating because it is
   * the mistake a naive agent makes too.
   */
  const nodes = lines
    .map((line) => /^\[(e\d+)\]\s+(\S+)\s+"([^"]*)"/u.exec(line))
    .filter((match) => match !== null)
    .map((match) => ({ ref: match[1], role: match[2], name: match[3] }));
  const refFor = (role, name) =>
    nodes.find((node) => node.role === role && node.name === name)?.ref ?? null;

  /* 1. Input events into an unfocused, minimised window --------------------- */

  window.blur();
  window.minimize();
  await wait(400);
  await call("act", { tabId, steps: [{ kind: "click", ref: refFor("button", "Press me") }] });
  check(
    "input events reach a view whose window is minimised and unfocused",
    (await read("document.getElementById('log').textContent")) === "clicked"
  );
  window.restore();
  await wait(300);

  /* Typing, which must produce the events a framework listens for ----------- */

  await call("act", {
    tabId,
    steps: [{ kind: "fill", ref: refFor("textbox", "Name"), text: "Ada" }]
  });
  check(
    "typing puts a real value into a text input",
    (await read("document.getElementById('name').value")) === "Ada"
  );

  /* 4. The native select --------------------------------------------------- */

  await call("act", { tabId, steps: [{ kind: "select", ref: refFor("option", "Blue") }] });
  check(
    "a native select takes a value through the keyboard path",
    (await read("document.getElementById('colour').value")) === "blue"
  );

  /* The submit gate, which is the security property ------------------------ */

  const submitRef = refFor("button", "Send it");
  const before = approvals.length;
  await call("act", { tabId, steps: [{ kind: "click", ref: submitRef }] });
  check(
    "clicking a submit control stops for approval",
    approvals.length === before + 1 && approvals.at(-1) === "act",
    `approvals=${JSON.stringify(approvals)}`
  );

  await read("document.getElementById('log').textContent='reset'");
  const refused = await runNamedBrowserTool(
    port,
    { ...allowing, approve: () => Promise.resolve(false) },
    "act",
    { tabId, steps: [{ kind: "click", ref: submitRef }] }
  );
  check(
    "a refused submit does not submit anyway",
    (await read("document.getElementById('log').textContent")) === "reset" && refused.isError
  );

  /* Reads, and the untrusted-content boundary ------------------------------ */

  const links = await call("page_links", { tabId });
  check(
    "page_links reads real anchors, wrapped as untrusted content",
    links.text.includes("example.com/one") && links.text.includes("untrusted-page-content")
  );

  const rows = await call("page_rows", { tabId });
  check("page_rows finds a real table", rows.text.includes("Oslo") && rows.text.includes("Lima"));

  const picture = await call("screenshot", { tabId });
  check(
    "screenshot captures a composited view",
    picture.image !== null && picture.image.data.length > 1000,
    `${picture.image === null ? 0 : picture.image.data.length} base64 chars`
  );

  /* 2. The detached pane --------------------------------------------------- */

  const detachedId = manager.createTab("secondary", origin, { activate: false }).tabs.at(-1).id;
  await wait(1200);
  const detached = await call("act", {
    tabId: detachedId,
    steps: [{ kind: "click", ref: "e1" }]
  });
  check(
    "acting in a detached pane is refused rather than clicking the origin",
    manager.drawnViewportFor(detachedId) === null && detached.isError
  );
  check(
    "that refusal does not leak onto the pane that is on screen",
    !(await call("snapshot", { tabId })).isError
  );

  /* ------------------------------------------------------------------------ */

  const failed = results.filter((result) => !result.ok).length;
  console.log(
    failed === 0
      ? `\nAll ${results.length} checks passed against a real page.\n`
      : `\n${failed} of ${results.length} checks failed.\n`
  );

  manager.destroy();
  if (!window.isDestroyed()) window.destroy();
  server.close();
  rmSync(stateDir, { recursive: true, force: true });
  app.exit(failed === 0 ? 0 : 1);
}

app.whenReady().then(() =>
  main().catch((error) => {
    console.error("The agent verification could not run:", error);
    app.exit(2);
  })
);
