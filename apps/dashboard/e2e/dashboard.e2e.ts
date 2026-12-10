// Smoke tests in a real browser (UI-01 §12.5.10): what happy-dom cannot show — Monaco (its worker, its
// keys), layout (the object editor's popover), colour contrast, reduced motion. Against the built app
// (`vite preview`), in Chromium: the system Chrome locally, Playwright's Chromium in CI
// (`E2E_BROWSER=chromium`). Run with `bun run e2e`.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { type Browser, chromium, type Page } from "playwright-core";

const PORT = 4179;
const ORIGIN = `http://localhost:${PORT}`;
// no live writes and no delay from the mock: a stable page, opened on the demo data without the sign-in page
// (the host takes these out of the address)
const KNOBS = "writes=0&latency=0&demo=1";
const url = (path: string) => `${ORIGIN}${path}${path.includes("?") ? "&" : "?"}${KNOBS}`;
const AXE = readFileSync(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf8");

// The built app (`bun run build`, the script runs it first), served by Bun.serve: its files, and index.html
// for every other path (the SPA fallback a static host gives). It replaced `vite preview`, which died in CI
// mid-run with "write after end" (ERR_STREAM_WRITE_AFTER_END) thrown from Bun's node:http compatibility
// layer (emitResponseFinish → advanceResponsePipeline, Bun 1.4.2), taking every later test down with it.
const DIST = `${import.meta.dir}/../dist`;
let server: ReturnType<typeof Bun.serve>;
let browser: Browser;

beforeAll(async () => {
  server = Bun.serve({
    port: PORT,
    async fetch(req) {
      const path = decodeURIComponent(new URL(req.url).pathname);
      if (!path.includes("..") && path !== "/") {
        const file = Bun.file(`${DIST}${path}`);
        if (await file.exists()) return new Response(file);
      }
      return new Response(Bun.file(`${DIST}/index.html`), { headers: { "content-type": "text/html" } });
    },
  });
  browser = await chromium.launch(process.env.E2E_BROWSER === "chromium" ? {} : { channel: "chrome" });
});

afterAll(async () => {
  await browser?.close();
  await server?.stop(true);
});

/** A page that records every request leaving the app's origin, and every uncaught error. */
async function open(
  path: string,
  opts: { colorScheme?: "light" | "dark"; reducedMotion?: "reduce"; viewport?: { width: number; height: number } } = {},
) {
  const context = await browser.newContext({ viewport: { width: 1400, height: 900 }, ...opts });
  const page = await context.newPage();
  const external: string[] = [];
  const errors: string[] = [];
  page.on("request", (r) => {
    if (!r.url().startsWith(ORIGIN) && !r.url().startsWith("data:") && !r.url().startsWith("blob:"))
      external.push(r.url());
  });
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.goto(url(path));
  return { page, external, errors, close: () => context.close() };
}

/** Retries an assertion for a moment (a hover's effect lands a frame later). */
async function expect_(check: () => Promise<void>, ms = 2000) {
  const until = Date.now() + ms;
  for (;;) {
    try {
      return await check();
    } catch (e) {
      if (Date.now() > until) throw e;
      await new Promise((r) => setTimeout(r, 50));
    }
  }
}

const heading = (page: Page, name: string) => page.getByRole("heading", { level: 1, name }).waitFor();
const cellOf = (page: Page, text: RegExp) => page.getByRole("gridcell").filter({ hasText: text }).first();
const inMonaco = (page: Page) => page.evaluate(() => !!document.activeElement?.closest(".monaco-editor"));
/**
 * Empties the focused editor. (Typing a quote over a selection would wrap it in quotes — Monaco's
 * autoSurround, the default Convex's editor keeps too.)
 */
const clear = async (page: Page) => {
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.press("Backspace");
};

describe("the dashboard in a browser", () => {
  test("the design system's page: every specimen in both themes, no axe violation (contrast included)", async () => {
    const { page, errors, close } = await open("/design-system.html");
    await page.getByRole("heading", { level: 1, name: "bunvex design system" }).waitFor();
    for (const title of ["Colors", "Buttons", "Form controls", "Data"])
      for (const theme of ["light", "dark"])
        await page.getByRole("region", { name: `${title}, ${theme}`, exact: true }).waitFor();
    await page.addScriptTag({ content: AXE });
    const violations = await page.evaluate(async () => {
      // biome-ignore lint/suspicious/noExplicitAny: axe is injected as a global
      const axe = (window as any).axe;
      const r = await axe.run(document, { resultTypes: ["violations"] });
      return r.violations.map((v: { id: string; nodes: unknown[] }) => `${v.id} (${v.nodes.length})`);
    });
    expect(violations).toEqual([]);
    expect(errors).toEqual([]);
    await close();
  });

  test("a phone's width: no screen scrolls sideways; the screens are behind Menu", async () => {
    const phone = { viewport: { width: 390, height: 800 } };
    const { page, errors, close } = await open("/", phone);
    await heading(page, "Overview");
    for (const path of [
      "/database/users",
      "/functions?function=tasks:list",
      "/logs",
      "/settings/general",
      "/settings/apps",
      "/files",
    ]) {
      await page.goto(`${ORIGIN}${path}`);
      await page.locator("main h1").first().waitFor();
      const overflow = await page.evaluate(() => document.scrollingElement!.scrollWidth - innerWidth);
      expect([path, overflow]).toEqual([path, 0]);
    }
    const menu = page.getByRole("button", { name: "Menu" });
    expect(await page.getByRole("link", { name: "History" }).isVisible()).toBe(false);
    await menu.click();
    await page.getByRole("link", { name: "History" }).click();
    await heading(page, "History");
    expect(await menu.getAttribute("aria-expanded")).toBe("false");
    expect(errors).toEqual([]);
    await close();
  });

  test("the main nav is pinned to the viewport: a long page never shows where it ends (UX2-1)", async () => {
    const { page, close } = await open("/settings/snapshots", { viewport: { width: 1400, height: 600 } });
    await page.getByRole("heading", { level: 1, name: "Snapshots" }).waitFor();
    await page.mouse.wheel(0, 2000);
    await page.waitForTimeout(200);
    const nav = await page.getByRole("navigation", { name: "Dashboard" }).evaluate((el) => {
      const r = el.getBoundingClientRect();
      return { top: Math.round(r.top), bottom: Math.round(r.bottom), position: getComputedStyle(el).position };
    });
    expect(nav).toEqual({ top: 0, bottom: 600, position: "sticky" });
    await close();
  });

  test("the first load is the shell: each screen is its own chunk (UI-01 §14.1)", async () => {
    const assets = readdirSync(`${import.meta.dir}/../dist/assets`);
    const entry = assets.filter((f) => /^index-.*\.js$/.test(f));
    expect(entry.length).toBe(1);
    // no screen's own text in the entry: a screen imported eagerly again fails this
    const code = readFileSync(`${import.meta.dir}/../dist/assets/${entry[0]}`, "utf8");
    expect(
      ["Documents in ", "Log lines", "Search functions", "Run a function"].filter((t) => code.includes(t)),
    ).toEqual([]);
    // what the home screen's first load fetches, as the browser counts it: 722 kB before route splitting, ~494 kB
    // after; 583 kB on main on 1 Oct 2026 as screens grew, ~600 kB with the Overview (UI-01 §27: its own
    // ~17 kB; its charts and engine counters are lazy, the charts mounted when scrolled to) and the extension
    // registry's declarations in the shell (Analytics, Feature flags, Workflows: titles, icons, routes — the
    // screens stay lazy); ~641 kB on 2 Oct 2026 with UX review 2 (shared code the Vite split moved into the
    // entry, no screen in it), so the guard went from 640 to 660 kB (the owner's call). It keeps headroom: a
    // screen imported eagerly again adds far more than that.
    const { page, close } = await open("/");
    await heading(page, "Overview");
    const kb = await page.evaluate(
      () =>
        performance
          .getEntriesByType("resource")
          .filter((e) => e.name.endsWith(".js"))
          .reduce((n, e) => n + (e as PerformanceResourceTiming).decodedBodySize, 0) / 1024,
    );
    expect(kb).toBeLessThan(660);
    // the header's theme toggle once pulled Base UI's tooltip (its whole floating-positioning engine, ~83 kB)
    // into this load: no tooltip popup machinery before a screen asks for it
    const loaded = await page.evaluate(() =>
      performance
        .getEntriesByType("resource")
        .map((e) => e.name.split("/").pop() ?? "")
        .filter((n) => n.endsWith(".js")),
    );
    const dist = `${import.meta.dir}/../dist/assets`;
    expect(loaded.filter((n) => readFileSync(`${dist}/${n}`, "utf8").includes("tooltip-trigger"))).toEqual([]);
    await close();
  });

  test("plain paths: a deep link opens, the knobs leave the address, reload and back keep the route", async () => {
    const { page, errors, close } = await open("/database/users?panel=schema");
    await heading(page, "users");
    expect(new URL(page.url()).pathname + new URL(page.url()).search).toBe("/database/users?panel=schema");
    expect(new URL(page.url()).hash).toBe("");
    await page.getByRole("complementary").waitFor();
    await page.reload();
    await heading(page, "users");
    await page.getByRole("link", { name: "Logs" }).first().click();
    await page.waitForURL(`${ORIGIN}/logs`);
    await page.goBack();
    await heading(page, "users");
    expect(page.url()).toBe(`${ORIGIN}/database/users?panel=schema`);
    expect(errors).toEqual([]);
    await close();
  });

  test("Monaco loads from the app itself, with nothing fetched elsewhere; its worker is bundled", async () => {
    const { page, external, errors, close } = await open("/database/tasks");
    await heading(page, "tasks");
    await page.getByRole("button", { name: "Add filter" }).click();
    await page.locator(".monaco-editor").first().waitFor();
    await page.locator(".monaco-editor").first().click();
    await page.keyboard.type("[1, 2]");
    // the worker only starts for language services (bunvex-literal has none), so check it ships with the app
    expect(readdirSync(`${import.meta.dir}/../dist/assets`).some((f) => /^editor\.worker-.*\.js$/.test(f))).toBe(true);
    expect(external).toEqual([]);
    expect(errors).toEqual([]);
    await close();
  });

  test("a cell: Enter edits in Monaco, Enter saves, Tab saves and moves right, Escape leaves it", async () => {
    const { page, errors, close } = await open("/database/users");
    await heading(page, "users");
    await cellOf(page, /@example/).click();
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => !!document.activeElement?.closest(".monaco-editor"));
    await clear(page);
    await page.keyboard.type('"e2e@example.com"');
    await page.keyboard.press("Enter");
    await cellOf(page, /^e2e@example\.com$/).waitFor();
    expect(await inMonaco(page)).toBe(false);
    // Tab: saves and the next cell (admin) is current
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => !!document.activeElement?.closest(".monaco-editor"));
    await clear(page);
    await page.keyboard.type('"tab@example.com"');
    await page.keyboard.press("Tab");
    await cellOf(page, /^tab@example\.com$/).waitFor();
    await page.waitForFunction(() => document.activeElement?.getAttribute("aria-colindex") !== null);
    // Escape: nothing changes
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => !!document.activeElement?.closest(".monaco-editor"));
    await page.keyboard.type("ignored");
    await page.keyboard.press("Escape");
    await cellOf(page, /^tab@example\.com$/).waitFor();
    expect(await inMonaco(page)).toBe(false);
    expect(errors).toEqual([]);
    await close();
  });

  test("an object or list opens a multi-line editor that stays inside the grid", async () => {
    const { page, close } = await open("/database/tasks");
    await heading(page, "tasks");
    const cell = cellOf(page, /^\[/);
    await cell.scrollIntoViewIfNeeded();
    await cell.click();
    await page.keyboard.press("Enter");
    const editor = page.locator(".monaco-editor").first();
    await editor.waitFor();
    const grid = (await page.locator('[data-slot="data-table"]').boundingBox())!;
    const box = (await editor.boundingBox())!;
    expect(box.height).toBeGreaterThan(100);
    expect(box.x + box.width).toBeLessThanOrEqual(grid.x + grid.width + 1);
    await page.keyboard.press("Escape");
    await close();
  });

  test("Add documents: a value that does not fit the schema is marked as it is typed (not enforced: a warning)", async () => {
    const { page, errors, close } = await open("/database/users?panel=add");
    const panel = page.getByRole("complementary", { name: "Add documents to users" });
    await panel.locator(".monaco-editor").first().click();
    await page.waitForFunction(() => !!document.activeElement?.closest(".monaco-editor"));
    await clear(page);
    await page.keyboard.type("{ name: 1 }");
    await panel.getByText("not match the schema, which is not enforced", { exact: false }).waitFor();
    // Monaco's warning underline on the value, not an error's
    await panel.locator(".squiggly-warning").first().waitFor();
    expect(await panel.locator(".squiggly-error").count()).toBe(0);
    expect(await panel.getByRole("button", { name: "Add document" }).isDisabled()).toBe(false);
    expect(errors).toEqual([]);
    await close();
  });

  test("a document: Edit, type fast, Ctrl+Enter saves exactly what was typed", async () => {
    const { page, errors, close } = await open("/database/users");
    await heading(page, "users");
    const tags = Array.from({ length: 12 }, (_, i) => `'tag-${i}'`).join(", ");
    for (let round = 0; round < 3; round++) {
      await page.locator('[role="grid"] a').nth(round).click();
      await page.getByRole("button", { name: "Edit" }).click();
      await page.waitForFunction(() => !!document.activeElement?.closest(".monaco-editor"));
      await clear(page);
      // as fast as keys can go: a controlled editor used to drop keystrokes here and save the rest
      await page.keyboard.type(`{ name: 'E2E ${round}', credits: ${round}n, tags: [${tags}] }`);
      await page.keyboard.press("Control+Enter");
      await page.getByText("Saved.").waitFor();
      const shown = (await page.getByRole("complementary").textContent()) ?? "";
      expect(shown).toContain(`"E2E ${round}"`);
      expect(shown).toContain('"tag-11"');
    }
    expect(errors).toEqual([]);
    await close();
  });

  test("the theme toggle switches the page and Monaco together", async () => {
    const { page, close } = await open("/database/tasks", { colorScheme: "light" });
    await heading(page, "tasks");
    await page.getByRole("button", { name: "Add filter" }).click();
    const editor = page.locator(".monaco-editor .monaco-editor-background").first();
    await editor.waitFor();
    const before = await editor.evaluate((e) => getComputedStyle(e).backgroundColor);
    // system → light → dark
    for (let i = 0; i < 3 && !(await page.evaluate(() => document.documentElement.classList.contains("dark"))); i++)
      await page.getByRole("button", { name: /theme/ }).click();
    expect(await page.evaluate(() => document.documentElement.classList.contains("dark"))).toBe(true);
    await page.waitForFunction(
      (b) =>
        getComputedStyle(document.querySelector(".monaco-editor .monaco-editor-background")!).backgroundColor !== b,
      before,
    );
    await close();
  });

  test("reduced motion: animations and transitions are cut to nothing", async () => {
    const { page, close } = await open("/database/users", { reducedMotion: "reduce" });
    await heading(page, "users");
    const durations = await page
      .getByRole("button", { name: "Schema" })
      .evaluate((e) => [getComputedStyle(e).transitionDuration, getComputedStyle(e).animationDuration]);
    expect(durations.every((d) => d.split(",").every((x) => Number.parseFloat(x) <= 0.00001))).toBe(true);
    await close();
  });

  test("Analytics: the live map drawn offline (no request leaves the app), the breakdowns, axe in both themes", async () => {
    for (const colorScheme of ["light", "dark"] as const) {
      const { page, errors, external, close } = await open("/analytics/realtime", { colorScheme });
      await heading(page, "Realtime");
      // MapLibre draws on a canvas; the bundled countries and the visitors' bubbles are on it
      await page.locator(".maplibregl-canvas").waitFor();
      await page.locator(".maplibregl-marker").first().waitFor();
      expect(await page.getByRole("region", { name: "Countries" }).locator("tbody tr").count()).toBeGreaterThan(2);
      await page.addScriptTag({ content: AXE });
      const violations = await page.evaluate(async () => {
        // biome-ignore lint/suspicious/noExplicitAny: axe is injected as a global
        const axe = (window as any).axe;
        // MapLibre's own canvas and markers are drawn content; the page's text alternatives are the breakdowns
        const r = await axe.run({ exclude: [".maplibregl-map"] }, { resultTypes: ["violations"] });
        return r.violations.map(
          (v: { id: string; nodes: { html: string }[] }) =>
            `${v.id}: ${v.nodes.map((n) => n.html.slice(0, 90)).join(" | ")}`,
        );
      });
      expect([colorScheme, violations]).toEqual([colorScheme, []]);
      // offline basemap and bundled worker: nothing fetched from tile servers or CDNs
      expect([errors, external]).toEqual([[], []]);
      await close();
    }
    // MapLibre loads with the Analytics screen only, never with the shell
    const entry = readdirSync(`${import.meta.dir}/../dist/assets`).find((f) => /^index-.*\.js$/.test(f))!;
    expect(readFileSync(`${import.meta.dir}/../dist/assets/${entry}`, "utf8")).not.toContain("maplibregl");
  });

  test("Workflows: a run's steps drawn as a diagram, its timeline and journal; axe in both themes", async () => {
    for (const colorScheme of ["light", "dark"] as const) {
      const { page, errors, external, close } = await open("/workflows/runs?status=failed", { colorScheme });
      await heading(page, "Runs");
      await page.getByRole("grid", { name: "Workflow runs" }).getByRole("gridcell").first().click();
      await page.getByRole("region", { name: "Journal" }).waitFor();
      await page.locator(".react-flow__node").nth(2).waitFor();
      expect(await page.locator(".react-flow__edge").count()).toBeGreaterThan(1);
      await page.locator(".react-flow__node").first().click();
      await page.waitForURL(/step=0/);
      await page.addScriptTag({ content: AXE });
      const violations = await page.evaluate(async () => {
        // biome-ignore lint/suspicious/noExplicitAny: axe is injected as a global
        const axe = (window as any).axe;
        const r = await axe.run(document, { resultTypes: ["violations"] });
        return r.violations.map(
          (v: { id: string; nodes: { html: string }[] }) =>
            `${v.id}: ${v.nodes.map((n) => n.html.slice(0, 90)).join(" | ")}`,
        );
      });
      expect([colorScheme, violations]).toEqual([colorScheme, []]);
      expect([errors, external]).toEqual([[], []]);
      await close();
    }
  });

  // xyflow draws its own colours from a `light` / `dark` class on its container (`forceColorMode` since 13).
  test("Schema and Topology: the diagram takes the page's theme", async () => {
    for (const path of ["/schema", "/topology"])
      for (const colorScheme of ["light", "dark"] as const) {
        const { page, errors, close } = await open(path, { colorScheme });
        await page.locator(".react-flow__node").first().waitFor();
        const classes = await page.locator(".react-flow").first().getAttribute("class");
        expect([path, colorScheme, classes?.split(" ").includes(colorScheme)]).toEqual([path, colorScheme, true]);
        expect(errors).toEqual([]);
        await close();
      }
  });

  test("Schema: the tables drawn with their references; a table opens with Enter; xyflow stays in its chunk", async () => {
    for (const colorScheme of ["light", "dark"] as const) {
      const { page, errors, external, close } = await open("/schema", { colorScheme });
      await heading(page, "Schema");
      await page.locator(".react-flow__node-table").nth(3).waitFor();
      // edges are drawn once the nodes are measured and laid out (ELK, a worker fetched on first use): wait for
      // them rather than count at once, which raced the layout on a cold first load
      await page.locator(".react-flow__edge").nth(1).waitFor();
      expect(await page.locator(".react-flow__edge").count()).toBe(2);
      await page.addScriptTag({ content: AXE });
      const violations = await page.evaluate(async () => {
        // biome-ignore lint/suspicious/noExplicitAny: axe is injected as a global
        const axe = (window as any).axe;
        const r = await axe.run(document, { resultTypes: ["violations"] });
        return r.violations.map(
          (v: { id: string; nodes: { html: string }[] }) =>
            `${v.id}: ${v.nodes.map((n) => n.html.slice(0, 90)).join(" | ")}`,
        );
      });
      expect([colorScheme, violations]).toEqual([colorScheme, []]);
      await page.locator('.react-flow__node-table[data-id="tasks"]').focus();
      await page.keyboard.press("Enter");
      await page.getByRole("complementary", { name: "tasks" }).waitFor();
      await page.keyboard.press("Escape");
      await page.waitForURL(`${ORIGIN}/schema`);
      expect([errors, external]).toEqual([[], []]);
      await close();
    }
    // the diagram's libraries load with the Schema screen only, never with the shell
    const entry = readdirSync(`${import.meta.dir}/../dist/assets`).find((f) => /^index-.*\.js$/.test(f))!;
    const code = readFileSync(`${import.meta.dir}/../dist/assets/${entry}`, "utf8");
    expect(["react-flow__", "elk.algorithm"].filter((t) => code.includes(t))).toEqual([]);
  });

  test("Topology: the diagram in both themes — nodes, edges, particles, cache strips, the Cache tab", async () => {
    const one = await open("/topology");
    await heading(one.page, "Topology");
    await one.page.getByRole("region", { name: "Topology diagram" }).locator(".react-flow__edge").nth(1).waitFor();
    // the node, the store, and one card per client platform (UI-01 §33)
    expect(await one.page.locator(".react-flow__node-server").count()).toBe(1);
    expect(await one.page.locator(".react-flow__node-clientgroup").count()).toBe(6);
    await one.close();
    for (const colorScheme of ["light", "dark"] as const) {
      const { page, errors, close } = await open("/topology?nodes=4", { colorScheme });
      await heading(page, "Topology");
      const canvas = page.getByRole("region", { name: "Topology diagram" });
      await canvas.locator(".react-flow__edge").nth(6).waitFor();
      expect(await canvas.locator(".react-flow__node-server").count()).toBe(4);
      expect(await canvas.locator(".react-flow__node-clientgroup").count()).toBe(6);
      // three streams, the leader's commits, and at least one link from each client group
      expect(await canvas.locator(".react-flow__edge").count()).toBeGreaterThanOrEqual(10);
      expect(await page.locator("[data-cache-strip]").count()).toBe(4);
      expect(await page.locator("[data-cache-strip]").first().textContent()).toMatch(/^Cache\d+%[\d.]+k?\/5k\d+\/s$/);
      expect(await page.locator("[data-edge-label]").allTextContents()).toContainEqual(
        expect.stringMatching(/commits\/s$/),
      );
      expect(await page.locator("[data-particle]").count()).toBeGreaterThan(0);
      // hovering a follower lights its edges and dims the others
      await canvas.locator('.react-flow__node[data-id="node:node-b"]').hover();
      await expect_(async () =>
        expect(await page.locator('.react-flow__node[data-id="node:node-c"] > div').getAttribute("class")).toContain(
          "opacity-30",
        ),
      );
      await canvas.locator('.react-flow__node[data-id="node:node-b"]').click();
      const panel = page.getByRole("complementary", { name: "node-b" });
      await panel.getByRole("tab", { name: "Cache" }).click();
      await panel.getByText("Most cached queries").waitFor();
      expect(errors).toEqual([]);
      await close();
    }
    // reduced motion: the same edges, no particles
    const still = await open("/topology?nodes=4", { reducedMotion: "reduce" });
    await still.page
      .getByRole("region", { name: "Topology diagram" })
      .locator(".react-flow__edge")
      .nth(6)
      .waitFor({ state: "attached" });
    expect(await still.page.locator("[data-reduced-motion]").count()).toBe(1);
    expect(await still.page.locator("[data-particle]").count()).toBe(0);
    await still.close();
  });

  test("Rooms (AD-43): the list, a room's members, its event tap and actions, its definition and the Overview's counters; axe in both themes", async () => {
    const axeOn = async (page: Page) => {
      await page.addScriptTag({ content: AXE });
      return page.evaluate(async () => {
        // once what moves has settled: mid-fade, colours are not yet their own (a dialog fading in, the tap's
        // Clear going from disabled, half opaque, to enabled). The finite ones: the Live dot pulses forever.
        await Promise.all(
          document
            .getAnimations()
            .filter((a) => a.effect?.getTiming().iterations !== Number.POSITIVE_INFINITY)
            .map((a) => a.finished),
        );
        // biome-ignore lint/suspicious/noExplicitAny: axe is injected as a global
        const r = await (window as any).axe.run(document, { resultTypes: ["violations"] });
        return r.violations.map((v: { id: string; nodes: unknown[] }) => `${v.id} (${v.nodes.length})`);
      });
    };
    for (const colorScheme of ["light", "dark"] as const) {
      const { page, errors, external, close } = await open("/rooms", { colorScheme });
      await heading(page, "Rooms");
      const grid = page.getByRole("grid", { name: "Open rooms" });
      await cellOf(page, /^rooms:doc$/).waitFor();
      expect(await page.getByTestId("rooms-summary").textContent()).toBe(
        "2 open (1 room, 1 presence scope) · 8 members · 9 connections",
      );
      expect(await grid.getByRole("row").count()).toBe(3);
      // a room opens in the docked panel, its members polled: a cursor moves within a few seconds
      await cellOf(page, /^rooms:doc$/).click();
      const panel = page.getByRole("complementary", { name: "rooms:doc" });
      const members = panel.getByRole("region", { name: "Members" });
      await members.getByRole("listitem").nth(4).waitFor();
      const first = members.getByRole("listitem").first().locator("summary");
      const before = await first.textContent();
      await expect_(async () => expect(await first.textContent()).not.toBe(before), 5000);
      await first.click();
      await members.getByRole("listitem").first().locator("pre").waitFor();
      // the event tap (step 5): the mock's waves arrive, newest first
      const tap = panel.getByRole("grid", { name: "Room events" });
      await tap
        .getByRole("gridcell")
        .filter({ hasText: /^wave$/ })
        .first()
        .waitFor({ timeout: 10_000 });
      // after the first wave: it enables the tap's Clear, which fades from half opaque (disabled) to its own
      // colours; scanned before, the wave could land mid-scan, the button caught mid-fade (CI run 39367529452)
      expect(await axeOn(page)).toEqual([]);
      // a test event (step 6), confirmed in a dialog: it shows in the tap, from the server
      await panel.getByRole("button", { name: "Send test event" }).click();
      const dialog = page.getByRole("alertdialog", { name: "Send a test event to rooms:doc?" });
      await dialog.getByRole("combobox", { name: "Event" }).fill("reaction");
      await dialog.getByRole("textbox", { name: "Data (JSON)" }).fill('{"emoji": "tada"}');
      // once the dialog has faded in (axeOn waits for it)
      expect(await axeOn(page)).toEqual([]);
      await dialog.getByRole("button", { name: "Send event" }).click();
      await dialog.waitFor({ state: "hidden" });
      await tap
        .getByRole("gridcell")
        .filter({ hasText: /^reaction$/ })
        .first()
        .waitFor();
      expect(await panel.getByTestId("room-outcome").textContent()).toBe(
        "Sent reaction to 5 members, from the server.",
      );
      // closing asks first, with the counts: kept open here
      await panel.getByRole("button", { name: "Close room" }).click();
      const closing = page.getByRole("alertdialog", { name: "Close rooms:doc?" });
      await closing.getByText(/Its 5 members and their 5 connections end now/).waitFor();
      await closing.getByRole("button", { name: "Keep it open" }).click();
      await closing.waitFor({ state: "hidden" });
      // its definition on the Functions screen, apart from the function tree
      await page.goto(url("/functions?room=rooms:doc"));
      await heading(page, "rooms:doc");
      await page.getByRole("navigation", { name: "Rooms and presence" }).waitFor();
      await page.getByRole("region", { name: "Events" }).getByText("reaction").waitFor();
      expect(await axeOn(page)).toEqual([]);
      // the Overview's Rooms section, open
      await page.goto(url("/"));
      await heading(page, "Overview");
      await page.getByText(/— 2 open, 8 members, 9 connections/).click();
      await page.getByRole("region", { name: "Rooms now, and counters since the server started" }).waitFor();
      await page
        .getByText(/^[\d.]+\/s · [\d,]+ dropped by the rate limit$/)
        .first()
        .waitFor({ timeout: 10_000 });
      expect(await axeOn(page)).toEqual([]);
      expect(errors).toEqual([]);
      expect(external).toEqual([]);
      await close();
    }
  });

  test("Topology: clients by platform, by app on request; a group's panel says which SDKs are outdated", async () => {
    const { page, errors, close } = await open("/topology?nodes=4");
    await heading(page, "Topology");
    const canvas = page.getByRole("region", { name: "Topology diagram" });
    await canvas.locator('.react-flow__node[data-id="group:platform:web"]').waitFor();
    // a group's links are drawn, labelled when it is lit
    await canvas.locator('.react-flow__node[data-id="group:platform:web"]').hover();
    await expect_(async () =>
      expect(await page.locator('[data-edge-label^="ws:platform:web:"]').count()).toBeGreaterThan(0),
    );
    await page.getByRole("button", { name: "App" }).click();
    await canvas.locator('.react-flow__node[data-id="group:unregistered:expo"]').waitFor();
    expect(page.url()).toContain("clientsBy=app");
    await canvas.locator('.react-flow__node[data-id="group:unregistered:node"]').click();
    const panel = page.getByRole("complementary", { name: "Unregistered · Node" });
    await panel.getByText("Upgrade required").waitFor();
    expect(errors).toEqual([]);
    await close();
  });

  test("Clients: Logs filtered by platform, a line's client; calls by platform; Settings → Apps", async () => {
    const { page, errors, close } = await open("/logs");
    await heading(page, "Logs");
    const filters = page.getByRole("navigation", { name: "Log filters" });
    await filters.getByRole("region", { name: "Platform" }).getByRole("button", { name: "Only ios" }).click();
    await expect_(async () => expect(page.url()).toContain("platform=ios"));
    await page.getByRole("grid", { name: "Log lines" }).getByRole("row").nth(1).getByRole("gridcell").nth(5).click();
    await expect_(async () => expect(await page.getByTestId("log-client").textContent()).toContain("bunvex-swift"));
    await page.goto(`${ORIGIN}/functions?function=tasks:list`);
    await page.getByRole("table", { name: "Calls and errors by platform" }).waitFor();
    await page.goto(`${ORIGIN}/settings/apps`);
    await heading(page, "Apps");
    expect(await page.getByTestId("client-app").count()).toBe(3);
    await page.getByTestId("client-app").nth(1).getByRole("button", { name: "Remove" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Keep it" }).click();
    expect(await page.getByTestId("client-app").count()).toBe(3);
    expect(errors).toEqual([]);
    await close();
  });

  test("Topology on a phone: one column framed to the width, readable, panned vertically; a tap opens a node", async () => {
    const { page, errors, close } = await open("/topology?nodes=4", { viewport: { width: 390, height: 844 } });
    await heading(page, "Topology");
    const canvas = page.getByRole("region", { name: "Topology diagram" });
    expect(await canvas.getAttribute("data-layout")).toBe("narrow");
    const first = canvas.locator('.react-flow__node[data-id="node:node-b"]');
    await first.waitFor();
    await page.waitForTimeout(300);
    const box = (await first.boundingBox())!;
    // the cards are drawn near their real size (readable), inside the screen's width
    expect(box.width).toBeGreaterThan(220);
    expect(box.x + box.width).toBeLessThanOrEqual(390);
    await first.click();
    await page.getByRole("complementary", { name: "node-b" }).waitFor();
    expect(errors).toEqual([]);
    await close();
  });

  test("side panels are docked beside the content (it shrinks), resizable; a full-screen sheet on a phone", async () => {
    for (const [path, name, content] of [
      ["/database/users?panel=indexes", "Indexes of users", '[data-slot="data-table"]'],
      ["/topology?nodes=4&node=node-b", "node-b", '[aria-label="Topology diagram"]'],
    ] as const) {
      const { page, errors, close } = await open(path, { viewport: { width: 1440, height: 900 } });
      const panel = page.getByRole("complementary", { name });
      await panel.waitFor();
      await page.locator(content).first().waitFor();
      const p = (await panel.boundingBox())!;
      const c = (await page.locator(content).first().boundingBox())!;
      // side by side: the content ends where the panel starts, nothing under the panel
      expect(c.x + c.width).toBeLessThanOrEqual(p.x + 1);
      expect(p.x + p.width).toBeGreaterThanOrEqual(1439);
      // drag its edge 100 px right: the panel narrows, the content widens to match (it never passes 45 % of its row)
      const handle = panel.getByRole("separator", { name: "Resize the panel" });
      const h = (await handle.boundingBox())!;
      await page.mouse.move(h.x + h.width / 2, h.y + h.height / 2);
      await page.mouse.down();
      await page.mouse.move(h.x + h.width / 2 + 100, h.y + h.height / 2, { steps: 5 });
      await page.mouse.up();
      await expect_(async () => expect((await panel.boundingBox())!.width).toBeCloseTo(p.width - 100, -1));
      const c2 = (await page.locator(content).first().boundingBox())!;
      expect(c2.width).toBeGreaterThan(c.width + 50);
      expect(c2.x + c2.width).toBeLessThanOrEqual((await panel.boundingBox())!.x + 1);
      expect(errors).toEqual([]);
      await close();
    }
    const phone = await open("/database/users?panel=indexes", { viewport: { width: 390, height: 844 } });
    const sheet = phone.page.getByRole("complementary", { name: "Indexes of users" });
    await sheet.waitFor();
    const s = (await sheet.boundingBox())!;
    expect([Math.round(s.x), Math.round(s.width)]).toEqual([0, 390]);
    expect(await sheet.getByRole("separator").isVisible()).toBe(false);
    await phone.close();
  });

  test("Database: the index list's three sections, a staged vector index's backfill; axe with contrast, both themes", async () => {
    for (const colorScheme of ["light", "dark"] as const) {
      const { page, errors, close } = await open("/database/messages?panel=indexes", { colorScheme });
      const panel = page.getByRole("complementary", { name: "Indexes of messages" });
      await panel.getByRole("listitem", { name: "by_channel" }).waitFor();
      for (const name of ["Indexes", "Search indexes", "Vector indexes"])
        await panel.getByRole("region", { name, exact: true }).waitFor();
      const vector = panel
        .getByRole("region", { name: "Vector indexes" })
        .getByRole("listitem", { name: "by_embedding" });
      expect(await vector.textContent()).toContain("Dimensions:1536");
      // 120 of the 400 messages
      expect(await vector.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("30");
      await page.addScriptTag({ content: AXE });
      const violations = await page.evaluate(async () => {
        // biome-ignore lint/suspicious/noExplicitAny: axe is injected as a global
        const axe = (window as any).axe;
        const r = await axe.run("aside", { resultTypes: ["violations"] });
        return r.violations.map((v: { id: string; nodes: { html: string }[] }) => `${v.id}: ${v.nodes[0]?.html}`);
      });
      expect(violations).toEqual([]);
      expect(errors).toEqual([]);
      await close();
    }
  });

  test("Database: a search index in the filter, as Convex's: the word found, by relevance; axe with contrast", async () => {
    const { page, errors, close } = await open("/database/messages");
    await heading(page, "messages");
    const filters = page.getByRole("region", { name: "Filters" });
    await filters.getByRole("combobox", { name: "Index" }).click();
    await page.getByRole("option", { name: "search_body (search)" }).click();
    const box = filters.getByRole("searchbox", { name: "Search body" });
    await box.waitFor();
    await filters.getByText("By relevance").waitFor();
    // a word the demo messages are made of (and its prefix: the last word is one)
    await box.fill("fsync");
    const grid = page.getByRole("grid", { name: "Documents in messages" });
    await expect_(async () => {
      const bodies = await grid
        .getByRole("gridcell")
        .filter({ hasText: /\bthe\b|\bcommit\b|\bgroup\b|fsynced/ })
        .allTextContents();
      expect(bodies.length).toBeGreaterThan(0);
      expect(bodies.filter((b) => b.includes("fsynced")).length).toBeGreaterThan(0);
    }, 5000);
    await expect_(async () => expect(new URL(page.url()).searchParams.get("filter")).toBeTruthy());
    // an empty search finds nothing, as a search query
    await box.fill("");
    await page.getByText("No document matches these filters.").waitFor();
    await page.addScriptTag({ content: AXE });
    const violations = await page.evaluate(async () => {
      // biome-ignore lint/suspicious/noExplicitAny: axe is injected as a global
      const axe = (window as any).axe;
      const r = await axe.run('[aria-label="Filters"]', { resultTypes: ["violations"] });
      return r.violations.map((v: { id: string; nodes: { html: string }[] }) => `${v.id}: ${v.nodes[0]?.html}`);
    });
    expect(violations).toEqual([]);
    expect(errors).toEqual([]);
    await close();
  });

  test('Schema: an Id<"users"> type pans to users, lights it and focuses it', async () => {
    const { page, errors, close } = await open("/schema");
    await heading(page, "Schema");
    const users = page.locator('.react-flow__node-table[data-id="users"]');
    await users.waitFor();
    await page.getByRole("button", { name: 'owner: Id<"users">, go to table users' }).click();
    await expect_(async () => expect(await users.locator(":scope > div").getAttribute("class")).toContain("ring-info"));
    await expect_(async () => expect(await users.evaluate((n) => n === document.activeElement)).toBe(true));
    const box = (await users.boundingBox())!;
    const canvas = (await page.locator(".react-flow").first().boundingBox())!;
    // in view after the pan
    expect(box.x).toBeGreaterThanOrEqual(canvas.x);
    expect(box.x + box.width).toBeLessThanOrEqual(canvas.x + canvas.width);
    expect(errors).toEqual([]);
    await close();
  });

  test("Schema: a group's header drags the group and its tables; kept after a reload; Reset layout restores", async () => {
    const { page, errors, close } = await open("/schema");
    await heading(page, "Schema");
    const tasks = page.locator('.react-flow__node-table[data-id="tasks"]');
    const imports = page.locator('.react-flow__node-table[data-id="imports"]');
    await tasks.waitFor();
    await imports.waitFor();
    // tasks (in a group) measured against imports (in none), in diagram units: a reload's fit does not matter
    const rel = async () => {
      const t = (await tasks.boundingBox())!;
      const i = (await imports.boundingBox())!;
      const scale = t.width / 272; // a card is 272 px wide at zoom 1
      return { dx: (t.x - i.x) / scale, dy: (t.y - i.y) / scale };
    };
    const near = (a: { dx: number; dy: number }, b: { dx: number; dy: number }) =>
      Math.abs(a.dx - b.dx) < 2 && Math.abs(a.dy - b.dy) < 2;
    const rel0 = await rel();
    const handle = page.locator(".schema-group-handle").first();
    const h = (await handle.boundingBox())!;
    await page.mouse.move(h.x + 12, h.y + h.height / 2);
    await page.mouse.down();
    await page.mouse.move(h.x + 132, h.y + h.height / 2 + 90, { steps: 8 });
    await page.mouse.up();
    // the group's tables moved with it
    const rel1 = await rel();
    expect(rel1.dx - rel0.dx).toBeGreaterThan(20);
    expect(rel1.dy - rel0.dy).toBeGreaterThan(10);
    await page.reload();
    await heading(page, "Schema");
    await tasks.waitFor();
    await expect_(async () => expect(near(await rel(), rel1)).toBe(true));
    await page.getByRole("button", { name: "Reset layout" }).click();
    await expect_(async () => expect(near(await rel(), rel0)).toBe(true));
    expect(await page.evaluate(() => localStorage.getItem("bunvex:schema-layout:default"))).toBeNull();
    expect(errors).toEqual([]);
    await close();
  });

  test("Overview: the cache hit rate opens as a heatmap; axe with contrast on it, in both themes", async () => {
    for (const colorScheme of ["light", "dark"] as const) {
      const { page, errors, close } = await open("/", { colorScheme });
      await heading(page, "Overview");
      // the charts mount when the Metrics section scrolls into view (they are lazy)
      await page.getByRole("heading", { level: 2, name: "Metrics" }).scrollIntoViewIfNeeded();
      await page.mouse.wheel(0, 400);
      await page.getByRole("region", { name: "Cache hit rate" }).waitFor({ timeout: 20_000 });
      await page.locator('[data-slot="heatmap"] td[data-step]').first().waitFor({ timeout: 20_000 });
      await page.addScriptTag({ content: AXE });
      const violations = await page.evaluate(async () => {
        // biome-ignore lint/suspicious/noExplicitAny: axe is injected as a global
        const axe = (window as any).axe;
        const r = await axe.run('[data-slot="heatmap"]', { resultTypes: ["violations"] });
        return r.violations.map((v: { id: string; nodes: unknown[] }) => `${v.id} (${v.nodes.length})`);
      });
      expect(violations).toEqual([]);
      // the steps are the theme's tokens, painted
      const bg = await page
        .locator('[data-slot="heatmap"] td[data-step]')
        .first()
        .evaluate((td) => getComputedStyle(td).backgroundColor);
      expect(bg).not.toBe("rgba(0, 0, 0, 0)");
      expect(errors).toEqual([]);
      await close();
    }
  });

  test("Database: the grid fills to the bottom, the bars line up with the panel's header, the panel follows the row", async () => {
    for (const [table, width] of [
      ["tasks", 1440],
      ["imports", 1440],
      ["tasks", 1024],
    ] as const) {
      const { page, errors, close } = await open(`/database/${table}`, { viewport: { width, height: 900 } });
      await heading(page, table);
      const grid = page.getByRole("grid", { name: `Documents in ${table}` });
      await grid.getByRole("row").nth(3).waitFor();
      await grid.getByRole("link").first().click();
      const panel = page.getByRole("complementary");
      await panel.waitFor();
      const m = await page.evaluate(() => {
        const region = document.querySelector('[data-slot="data-table"]')!.getBoundingClientRect();
        const bar1 = document.querySelector("h1")!.parentElement!.getBoundingClientRect();
        const header = document.querySelector('[data-slot="side-panel"] header')!.getBoundingClientRect();
        return {
          gridBottom: region.bottom,
          bar1Bottom: bar1.bottom,
          panelHeaderBottom: header.bottom,
          viewport: innerHeight,
          pageScrolls: document.documentElement.scrollHeight > innerHeight,
        };
      });
      expect(Math.abs(m.gridBottom - m.viewport)).toBeLessThanOrEqual(1);
      expect(Math.abs(m.bar1Bottom - m.panelHeaderBottom)).toBeLessThanOrEqual(1);
      expect(m.pageScrolls).toBe(false);
      // a click on any cell of another row: the panel shows that row's document
      const third = grid.getByRole("row").nth(3);
      const id = await third.getByRole("link").textContent();
      await third.getByRole("gridcell").nth(2).click();
      await page.getByRole("complementary", { name: id! }).waitFor();
      expect(new URL(page.url()).searchParams.get("doc")).toBe(id);
      expect(errors).toEqual([]);
      await close();
    }
  });

  test("Schedules: the scheduled runs and a cron job's recent runs", async () => {
    const { page, errors, close } = await open("/schedules");
    await heading(page, "Scheduled functions");
    await page.waitForURL(`${ORIGIN}/schedules/functions`);
    await page.getByRole("grid", { name: "Scheduled functions" }).getByRole("row").nth(3).waitFor();
    await page.getByRole("link", { name: "Cron jobs" }).click();
    await page.getByRole("gridcell", { name: "summarize tasks" }).click();
    const panel = page.getByRole("complementary", { name: "summarize tasks" });
    await panel.getByRole("listitem").first().waitFor();
    expect(await panel.getByRole("listitem").count()).toBe(5);
    expect(errors).toEqual([]);
    await close();
  });

  test("Files: upload one, see it first, preview an image", async () => {
    const { page, errors, close } = await open("/files");
    await heading(page, "Files");
    await page
      .getByLabel("Files to upload")
      .setInputFiles({ name: "note.txt", mimeType: "text/plain", buffer: Buffer.from("hi\n") });
    await page.getByText("Uploaded 1 file.").waitFor();
    const grid = page.getByRole("grid", { name: "Files" });
    expect(await grid.getByRole("row").nth(1).textContent()).toContain("text/plain");
    await grid.getByRole("gridcell", { name: "image/svg+xml" }).first().click();
    const img = page.getByRole("complementary", { name: "File" }).getByRole("img");
    await img.waitFor();
    // the preview really loaded (a broken image has no natural width)
    await page.waitForFunction(
      () => (document.querySelector("aside img") as HTMLImageElement | null)?.naturalWidth === 96,
    );
    expect(errors).toEqual([]);
    await close();
  });

  test("Settings: show a hidden value, add a variable and save", async () => {
    const { page, errors, close } = await open("/settings/environment-variables");
    await heading(page, "Environment variables");
    await page.getByRole("button", { name: "Show the value of LOG_LEVEL" }).click();
    await page.getByText("info", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Add a variable" }).click();
    await page.getByRole("textbox", { name: "Name" }).fill("E2E_FLAG");
    await page.getByRole("textbox", { name: "Value" }).fill("yes");
    await page.getByRole("button", { name: "Save" }).click();
    await page.getByText("Saved 1 change.").waitFor();
    await page.getByRole("listitem").filter({ hasText: "E2E_FLAG" }).waitFor();
    expect(errors).toEqual([]);
    await close();
  });

  test("Settings: ?var=NAME (the CLI's link) opens a row for it; the parameter leaves the address", async () => {
    const { page, errors, close } = await open("/settings/environment-variables?var=ISSUER_DOMAIN");
    await heading(page, "Environment variables");
    const name = page.getByRole("textbox", { name: "Name" });
    await expect_(async () => expect(await name.inputValue()).toBe("ISSUER_DOMAIN"));
    await expect_(async () => expect(new URL(page.url()).search).toBe(""));
    await page.getByRole("textbox", { name: "Value" }).fill("example.com");
    await page.getByRole("button", { name: "Save" }).click();
    await page.getByText("Saved 1 change.").waitFor();
    // a reload (the demo data start over) does not add the row again
    await page.reload();
    await heading(page, "Environment variables");
    await page.getByRole("listitem").filter({ hasText: "LOG_LEVEL" }).waitFor();
    expect(await page.getByRole("textbox", { name: "Name" }).count()).toBe(0);
    expect(errors).toEqual([]);
    await close();
  });

  test("History: a change made in Settings is recorded", async () => {
    const { page, errors, close } = await open("/settings/environment-variables");
    await page.getByRole("button", { name: "Delete LOG_LEVEL" }).click();
    await page.getByRole("button", { name: "Save" }).click();
    await page.getByText("Saved 1 change.").waitFor();
    await page.getByRole("link", { name: "History" }).click();
    await heading(page, "History");
    const first = page.getByRole("grid", { name: "Audit log" }).getByRole("row").nth(1);
    await first.getByText("Deleted environment variable LOG_LEVEL").waitFor();
    expect(errors).toEqual([]);
    await close();
  });

  test("Overview: the deployment, its indicators and the Engine section, with nothing fetched elsewhere", async () => {
    const { page, external, errors, close } = await open("/");
    await heading(page, "Overview");
    await page.getByText("Calls per minute", { exact: true }).waitFor();
    await page.getByRole("heading", { name: "Needs attention" }).waitFor();
    await page.locator("summary", { hasText: "Engine" }).click();
    await page
      .getByText(/Commit timestamp/i)
      .first()
      .waitFor();
    expect(external).toEqual([]);
    expect(errors).toEqual([]);
    await close();
  });

  test("Feature flags (an extension): the list and a flag's details with its chart, in both themes", async () => {
    for (const colorScheme of ["light", "dark"] as const) {
      const { page, errors, close } = await open("/flags?flag=new-dashboard", { colorScheme });
      await heading(page, "Feature flags");
      await page.getByRole("grid", { name: "Feature flags" }).getByText("checkout-flow").waitFor();
      const panel = page.getByRole("complementary", { name: /new-dashboard/ });
      await panel.getByRole("figure", { name: /Evaluations of new-dashboard/ }).waitFor();
      expect(errors).toEqual([]);
      await close();
    }
  });

  test("Functions: a function's page, then its query subscribed in the runner", async () => {
    const { page, errors, close } = await open("/functions?function=tasks:list");
    await page.getByRole("heading", { level: 1, name: "list" }).waitFor();
    await page.getByRole("button", { name: "Run", exact: true }).click();
    const runner = page.getByRole("region", { name: "Run a function" });
    // a query is not run but subscribed, as in Convex: its result arrives and updates by itself
    await runner.getByText(/^Subscribed: the result updates/).waitFor();
    expect(errors).toEqual([]);
    await close();
  });

  test("Logs: a line's details open beside the list and follow the arrows", async () => {
    const { page, errors, close } = await open("/logs");
    await heading(page, "Logs");
    const grid = page.getByRole("grid", { name: "Log lines" });
    await grid.getByRole("gridcell").nth(5).click();
    const details = page.getByRole("complementary");
    await details.waitFor();
    const before = await details.innerText();
    await page.keyboard.press("ArrowDown");
    for (let i = 0; i < 50 && (await details.innerText()) === before; i++) await page.waitForTimeout(50);
    expect(await details.innerText()).not.toBe(before);
    expect(errors).toEqual([]);
    await close();
  });

  test("Logs at 1440: filters on the left, the bars line up with the panel's header, the grid fills to the bottom", async () => {
    const { page, errors, close } = await open("/logs", { viewport: { width: 1440, height: 900 } });
    await heading(page, "Logs");
    const grid = page.getByRole("grid", { name: "Log lines" });
    await grid.getByRole("row").nth(3).waitFor();
    // no details until a line is picked
    expect(await page.getByRole("complementary").count()).toBe(0);
    await grid.getByRole("gridcell").nth(5).click();
    await page.getByRole("complementary").waitFor();
    const m = await page.evaluate(() => {
      const box = (s: string) => document.querySelector(s)!.getBoundingClientRect();
      return {
        bar1: document.querySelector("h1")!.parentElement!.getBoundingClientRect().bottom,
        filtersBar: box('[data-slot="section-column-header"]').bottom,
        panelHeader: box('[data-slot="side-panel"] header').bottom,
        gridBottom: box('[data-slot="data-table"]').bottom,
        filtersRight: box('[data-slot="section-column"]').right,
        gridLeft: box('[data-slot="data-table"]').left,
        viewport: innerHeight,
        pageScrolls: document.documentElement.scrollHeight > innerHeight,
      };
    });
    expect(Math.abs(m.bar1 - m.panelHeader)).toBeLessThanOrEqual(1);
    expect(Math.abs(m.filtersBar - m.panelHeader)).toBeLessThanOrEqual(1);
    expect(Math.abs(m.gridBottom - m.viewport)).toBeLessThanOrEqual(1);
    expect(Math.abs(m.gridLeft - m.filtersRight)).toBeLessThanOrEqual(1);
    expect(m.pageScrolls).toBe(false);
    expect(errors).toEqual([]);
    await close();
  });

  test("History, Schedules, Files: full-bleed grids, Bar 1 on the panel header's line, details follow the row", async () => {
    // 1280: the bars beside the filters and a docked panel are narrow, and must still fold onto one line
    for (const [path, grid, column, width] of [
      ["/history", "Audit log", "History filters", 1440],
      ["/schedules/functions", "Scheduled functions", "Schedule filters", 1440],
      ["/schedules/crons", "Cron jobs", undefined, 1440],
      ["/files", "Files", undefined, 1440],
      ["/history", "Audit log", "History filters", 1280],
      ["/schedules/functions", "Scheduled functions", "Schedule filters", 1280],
      ["/files", "Files", undefined, 1280],
    ] as const) {
      const { page, errors, close } = await open(path, { viewport: { width, height: 900 } });
      const g = page.getByRole("grid", { name: grid });
      await g.getByRole("row").nth(2).waitFor();
      // a cell that is not a link or a checkbox
      await g.getByRole("row").nth(1).getByRole("gridcell").last().click();
      const panel = page.getByRole("complementary");
      await panel.waitFor();
      const m = await page.evaluate((column) => {
        const bottom = (e: Element | null | undefined) => e?.getBoundingClientRect().bottom;
        return {
          bar1: bottom(document.querySelector("h1")!.closest("div")),
          panelHeader: bottom(document.querySelector('[data-slot="side-panel"] header')),
          filters: column ? bottom(document.querySelector('[data-slot="section-column-header"]')) : undefined,
          gridBottom: bottom(document.querySelector('[data-slot="data-table"]')),
          viewport: innerHeight,
          pageScrolls: document.documentElement.scrollHeight > innerHeight,
        };
      }, column);
      expect([path, width, Math.round(Math.abs(m.bar1! - m.panelHeader!))]).toEqual([path, width, 0]);
      if (column) expect(Math.abs(m.filters! - m.panelHeader!)).toBeLessThanOrEqual(1);
      expect(Math.abs(m.gridBottom! - m.viewport)).toBeLessThanOrEqual(1);
      expect(m.pageScrolls).toBe(false);
      // ↓ moves the details to the next row
      const before = new URL(page.url()).search;
      await page.keyboard.press("ArrowDown");
      await expect_(async () => expect(new URL(page.url()).search).not.toBe(before));
      expect(errors).toEqual([]);
      await close();
    }
  });

  test("the section column: its header on Bar 1's line on every migrated screen; a sheet on a phone", async () => {
    for (const [path, title, h1] of [
      ["/database/tasks", "Database", "tasks"],
      ["/settings/general", "Settings", "General"],
      ["/schedules/crons", "Schedules", "Cron jobs"],
      ["/logs", "Logs", "Logs"],
      ["/history", "History", "History"],
      ["/files?view=images", "Files", "Files"],
      ["/auth/users", "Authentication", "Users"],
      ["/auth/rate-limits", "Authentication", "Rate limits"],
    ] as const) {
      const { page, errors, close } = await open(path, { viewport: { width: 1440, height: 900 } });
      await heading(page, h1);
      const m = await page.evaluate(() => ({
        column: document.querySelector('[data-slot="section-column-header"]')!.getBoundingClientRect().bottom,
        title: document.querySelector('[data-slot="section-column-header"] h2')!.textContent,
        bar1: document.querySelector("h1")!.parentElement!.getBoundingClientRect().bottom,
        pageScrolls: document.documentElement.scrollHeight > innerHeight,
      }));
      expect([path, m.title, Math.round(Math.abs(m.column - m.bar1)), m.pageScrolls]).toEqual([path, title, 0, false]);
      expect(errors).toEqual([]);
      await close();
    }
    const { page, errors, close } = await open("/settings/general", { viewport: { width: 390, height: 844 } });
    await heading(page, "General");
    expect(await page.locator('[data-slot="section-column"]').isVisible()).toBe(false);
    await page.getByRole("button", { name: "Settings" }).click();
    await page.getByRole("complementary", { name: "Settings" }).getByRole("link", { name: "Snapshots" }).click();
    await heading(page, "Snapshots");
    expect(errors).toEqual([]);
    await close();
  });

  test("Authentication: the users grid to the bottom, a user's panel on Bar 1's line, the Danger zone", async () => {
    const { page, errors, close } = await open("/auth/users", { viewport: { width: 1440, height: 900 } });
    await heading(page, "Users");
    const grid = page.getByRole("grid", { name: "Users" });
    await grid.getByRole("row").nth(3).waitFor();
    await grid.getByRole("row").nth(1).getByRole("gridcell").nth(1).click();
    const panel = page.getByRole("complementary");
    await panel.getByRole("region", { name: "Danger zone" }).waitFor();
    const m = await page.evaluate(() => ({
      bar1: document.querySelector("h1")!.parentElement!.getBoundingClientRect().bottom,
      panelHeader: document.querySelector('[data-slot="side-panel"] header')!.getBoundingClientRect().bottom,
      gridBottom: document.querySelector('[data-slot="data-table"]')!.getBoundingClientRect().bottom,
      pageScrolls: document.documentElement.scrollHeight > innerHeight,
    }));
    expect(Math.round(Math.abs(m.bar1 - m.panelHeader))).toBe(0);
    expect(Math.abs(m.gridBottom - 900)).toBeLessThanOrEqual(1);
    expect(m.pageScrolls).toBe(false);
    await panel.getByRole("tab", { name: "Raw JSON" }).click();
    await panel.getByRole("figure", { name: "This user as JSON" }).waitFor();
    expect(errors).toEqual([]);
    await close();
  });

  test("Functions: Bar 1 holds the function and its tabs; the screen does not scroll", async () => {
    const { page, errors, close } = await open("/functions?function=tasks:list", {
      viewport: { width: 1440, height: 900 },
    });
    await heading(page, "list");
    const m = await page.evaluate(() => ({
      bar1: document.querySelector("h1")!.parentElement!.getBoundingClientRect().height,
      tabs: !!document.querySelector("h1")!.parentElement!.querySelector('[role="tablist"]'),
      pageScrolls: document.documentElement.scrollHeight > innerHeight,
    }));
    expect(Math.round(m.bar1)).toBe(44); // as tall as the panel header, its bottom line included
    expect(m.tabs).toBe(true);
    expect(m.pageScrolls).toBe(false);
    expect(errors).toEqual([]);
    await close();
  });

  test("Logs: the histogram draws stacked buckets; dragging across it filters the list and goes into the URL", async () => {
    const { page, errors, close } = await open("/logs", { viewport: { width: 1440, height: 900 } });
    await heading(page, "Logs");
    const plot = page.getByRole("application", { name: "Log lines per time bucket" });
    await plot.waitFor();
    await expect_(async () => expect(await page.locator('[data-outcome="ok"]').count()).toBeGreaterThan(5));
    const count = page.getByText(/^[\d,]+ (of [\d,]+ )?lines$/);
    const r = (await plot.boundingBox())!;
    await plot.hover({ position: { x: r.width * 0.9, y: r.height / 2 } });
    await page.getByRole("tooltip").waitFor();
    await page.mouse.move(r.x + r.width * 0.5, r.y + r.height / 2);
    await page.mouse.down();
    await page.mouse.move(r.x + r.width * 0.75, r.y + r.height / 2, { steps: 5 });
    await page.mouse.up();
    await expect_(async () => expect(new URL(page.url()).searchParams.get("from")).not.toBeNull());
    await page.locator('[data-slot="log-histogram-window"]').waitFor();
    await expect_(async () => expect(await count.textContent()).toMatch(/ of /));
    await page.getByRole("button", { name: "Clear selection" }).click();
    await expect_(async () => expect(new URL(page.url()).searchParams.get("from")).toBeNull());
    expect(errors).toEqual([]);
    await close();
  });

  test("Functions: a function's Logs tab is the same view, with its own filter column", async () => {
    const { page, errors, close } = await open("/functions?function=tasks:list&tab=logs", {
      viewport: { width: 1440, height: 900 },
    });
    await heading(page, "list");
    const filters = page.getByRole("navigation", { name: "Log filters" });
    await filters.getByRole("radio", { name: "Last hour" }).click();
    await expect_(async () => expect(new URL(page.url()).searchParams.get("range")).toBe("1h"));
    expect(await filters.getByRole("checkbox", { name: "failure" }).count()).toBe(1);
    expect(await filters.getByRole("region", { name: "Function kind" }).count()).toBe(0);
    await page.getByRole("application", { name: "Log lines per time bucket" }).waitFor();
    await page.getByRole("grid", { name: "Log lines of tasks:list" }).getByRole("row").nth(1).waitFor();
    // a screen's height of its own: the list scrolls inside, the page does not grow with the lines
    const height = await page.evaluate(() => document.querySelector('[data-slot="data-table"]')!.clientHeight);
    expect(height).toBeLessThan(900);
    expect(errors).toEqual([]);
    await close();
  });

  test("Settings: pause the deployment, see it said on every screen, resume", async () => {
    const { page, errors, close } = await open("/settings/general");
    await heading(page, "General");
    const pause = page.getByRole("region", { name: "Pause deployment" });
    await pause.getByRole("button", { name: "Pause deployment" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Pause deployment" }).click();
    await page
      .getByText(/This deployment is paused/)
      .first()
      .waitFor();
    await page.getByRole("link", { name: "Logs" }).first().click();
    await page
      .getByText(/This deployment is paused/)
      .first()
      .waitFor();
    await page.getByRole("link", { name: "Settings" }).first().click();
    await pause.getByRole("button", { name: "Resume deployment" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Resume deployment" }).click();
    await pause.getByText("running").waitFor();
    expect(errors).toEqual([]);
    await close();
  });

  test("Settings: the authentication providers, each value copyable", async () => {
    const { page, errors, close } = await open("/settings/authentication");
    await page.getByRole("listitem", { name: /^Custom JWT provider/ }).waitFor();
    expect(await page.getByRole("button", { name: /^Copy the / }).count()).toBeGreaterThan(4);
    expect(errors).toEqual([]);
    await close();
  });

  test("Settings: export a snapshot, download the zip, import a file and confirm", async () => {
    const context = await browser.newContext({ viewport: { width: 1400, height: 900 }, acceptDownloads: true });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    await page.goto(url("/settings/snapshots"));
    const exp = page.getByRole("region", { name: "Export" });
    await exp.getByRole("button", { name: "Export a snapshot" }).click();
    await exp.getByText(/^Snapshot of tables/).waitFor({ timeout: 15_000 });
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      exp.getByRole("button", { name: "Download" }).click(),
    ]);
    expect(download.suggestedFilename()).toMatch(/^snapshot-.*\.zip$/);
    const zip = readFileSync((await download.path())!);
    expect(zip.subarray(0, 2).toString()).toBe("PK");
    const imp = page.getByRole("region", { name: "Import" });
    await imp.getByLabel("File", { exact: true }).setInputFiles({
      name: "notes.jsonl",
      mimeType: "application/jsonl",
      buffer: Buffer.from('{"t":"a"}\n{"t":"b"}\n'),
    });
    await imp.getByRole("button", { name: "Upload and review" }).click();
    await imp.getByRole("table").waitFor();
    await imp.getByRole("button", { name: "Import", exact: true }).click();
    await imp.getByText("Imported 2 documents.").waitFor({ timeout: 15_000 });
    expect(errors).toEqual([]);
    await context.close();
  });

  for (const colorScheme of ["light", "dark"] as const)
    test(`axe, colour contrast included, on the main screens (${colorScheme})`, async () => {
      const found: string[] = [];
      for (const [path, name] of [
        ["/", "Overview"],
        ["/database/users", "users"],
        ["/database/users?panel=schema", "users"],
        ["/database/users?panel=add", "users"],
        ["/schedules/functions", "Scheduled functions"],
        ["/schedules/crons?cron=summarize+tasks", "Cron jobs"],
        ["/files", "Files"],
        ["/settings/environment-variables", "Environment variables"],
        ["/history", "History"],
        ["/functions?function=tasks:list", "list"],
        ["/logs", "Logs"],
        ["/settings/general", "General"],
        ["/settings/authentication", "Sign in / Providers"], // moved to Authentication (UI-01 §25)
        ["/settings/snapshots", "Snapshots"],
        ["/settings/apps", "Apps"],
        ["/logs?platform=ios", "Logs"],
        ["/auth/users", "Users"],
        ["/auth/providers", "Sign in / Providers"],
        ["/topology?nodes=4", "Topology"],
        ["/topology?nodes=4&node=node-b", "Topology"],
        ["/flags?flag=new-dashboard", "Feature flags"],
        ["/auth/sessions", "Sessions"],
      ] as const) {
        const { page, close } = await open(path, { colorScheme });
        await heading(page, name);
        await page.waitForTimeout(300);
        await page.addScriptTag({ content: AXE });
        const violations = await page.evaluate(async () => {
          // biome-ignore lint/suspicious/noExplicitAny: axe is injected as a global
          const axe = (window as any).axe;
          const r = await axe.run(document, { resultTypes: ["violations"] });
          return r.violations.map((v: { id: string; nodes: unknown[] }) => `${v.id} (${v.nodes.length})`);
        });
        found.push(...violations.map((v: string) => `${path}: ${v}`));
        await close();
      }
      expect(found).toEqual([]);
    });
});

describe("the sign-in page (STUDY-12 §19)", () => {
  /** A fresh tab on `path` with no knob, so the host starts signed out. */
  async function fresh(
    path = "/",
    opts: { colorScheme?: "light" | "dark"; viewport?: { width: number; height: number } } = {},
  ) {
    const context = await browser.newContext({ viewport: { width: 1400, height: 900 }, ...opts });
    const page = await context.newPage();
    const errors: string[] = [];
    const external: string[] = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    page.on("request", (r) => {
      if (!r.url().startsWith(ORIGIN) && !r.url().startsWith("data:") && !r.url().startsWith("blob:"))
        external.push(r.url());
    });
    await page.goto(`${ORIGIN}${path}?writes=0&latency=0`);
    return { page, errors, external, close: () => context.close() };
  }
  const axeViolations = async (page: Page) => {
    await page.addScriptTag({ content: AXE });
    return page.evaluate(async () => {
      // biome-ignore lint/suspicious/noExplicitAny: axe is injected as a global
      const r = await (window as any).axe.run(document, { resultTypes: ["violations"] });
      return r.violations.map((v: { id: string; nodes: unknown[] }) => `${v.id} (${v.nodes.length})`);
    });
  };

  // Signing in to a real deployment, and the screens on it, are tested against a live server in
  // packages/sync-e2e/dashboard/app.e2e.ts (STUDY-149 PR 6).
  test("signed out: the page asks for a URL and an admin key; a bad URL is said; a deployment that does not answer refuses", async () => {
    const { page, errors, external, close } = await fresh("/database/users");
    await heading(page, "Sign in to a deployment");
    const signIn = page.getByRole("button", { name: "Sign in" });
    expect(await signIn.isDisabled()).toBe(true);
    await page.getByLabel("Deployment URL", { exact: true }).fill("ftp://nope");
    await page.getByLabel("Admin key", { exact: true }).fill("dev|abc");
    await signIn.click();
    await page.getByText("The URL must start with http:// or https://.").waitFor();
    // nothing listens there: the real verifier tries 3 times, 500 ms apart, then refuses (Convex's words)
    await page.getByLabel("Deployment URL", { exact: true }).fill(`127.0.0.1:${PORT + 1}`);
    await signIn.click();
    await page.getByRole("alert").filter({ hasText: "The deployment URL or admin key is invalid" }).waitFor();
    expect(external.length).toBeGreaterThan(0);
    expect(external.filter((u) => !u.startsWith(`http://127.0.0.1:${PORT + 1}/`))).toEqual([]);
    // the key is masked until shown
    expect(await page.getByLabel("Admin key", { exact: true }).getAttribute("type")).toBe("password");
    await page.getByRole("button", { name: "Show the admin key" }).click();
    expect(await page.getByLabel("Admin key", { exact: true }).getAttribute("type")).toBe("text");
    expect(errors).toEqual([]);
    await close();
  });

  test("the demo data: opens the screens, survives a reload, and Leave the demo goes back", async () => {
    const { page, errors, close } = await fresh("/");
    await page.getByRole("button", { name: "Use the demo data" }).click();
    await heading(page, "Overview");
    await page.reload();
    await heading(page, "Overview");
    await page.getByRole("button", { name: "Signed in: Demo data" }).click();
    await page.getByRole("menuitem", { name: "Leave the demo" }).click();
    await heading(page, "Sign in to a deployment");
    await page.reload();
    await heading(page, "Sign in to a deployment");
    expect(errors).toEqual([]);
    await close();
  });

  test("axe, colour contrast included, in both themes; a phone's width does not scroll sideways", async () => {
    for (const colorScheme of ["light", "dark"] as const) {
      const { page, close } = await fresh("/", { colorScheme });
      await heading(page, "Sign in to a deployment");
      expect(await axeViolations(page)).toEqual([]);
      await close();
    }
    const { page, close } = await fresh("/", { viewport: { width: 390, height: 800 } });
    await heading(page, "Sign in to a deployment");
    expect(await page.evaluate(() => document.scrollingElement!.scrollWidth - innerWidth)).toBe(0);
    await close();
  });
});

describe("the command palette (UI-01 §32)", () => {
  test("a file's id opens Files with that file, as Convex's reference link (STUDY-163 §2)", async () => {
    const { page, errors, close } = await open("/files");
    await heading(page, "Files");
    await page.getByRole("grid", { name: "Files" }).getByRole("row").nth(1).getByRole("gridcell").first().click();
    await expect_(async () => expect(new URL(page.url()).searchParams.get("file")).toBeTruthy());
    const id = new URL(page.url()).searchParams.get("file")!;
    await page.goto(url("/database/users"));
    await heading(page, "users");
    await page.keyboard.press("Control+k");
    await page.getByRole("combobox", { name: "Search screens, tables, functions and actions" }).fill(id);
    await page.getByRole("option", { name: new RegExp(`Open document ${id}`) }).click();
    await heading(page, "Files");
    await expect_(async () => expect(new URL(page.url()).searchParams.get("file")).toBe(id));
    await page.getByRole("complementary", { name: "File" }).waitFor();
    expect(errors).toEqual([]);
    await close();
  });

  test("Ctrl+K from the Database screen: find a table, go, reopen, theme action, Escape; no freeze; axe in both themes", async () => {
    const { page, errors, close } = await open("/database/users");
    await heading(page, "users");
    await page.keyboard.press("Control+k");
    const box = page.getByRole("combobox", { name: "Search screens, tables, functions and actions" });
    await box.waitFor();
    expect(await box.evaluate((el) => el === document.activeElement)).toBe(true);
    await box.fill("tasks");
    await page.getByRole("option").first().waitFor();
    await page.keyboard.press("Enter");
    await heading(page, "tasks");
    await box.waitFor({ state: "detached" });
    // reopened: the pick is recent; the header's button opens it too
    await page.getByRole("button", { name: /^Search/ }).click();
    await page.getByText("Recent").waitFor();
    expect(await axeOf(page)).toEqual([]);
    await box.fill("dark theme");
    await page.getByRole("option", { name: /theme/ }).first().waitFor();
    await page.keyboard.press("Escape");
    await box.waitFor({ state: "detached" });
    // the grid still answers (no focus fight with the dialog)
    await page.getByRole("gridcell").first().click();
    expect(errors).toEqual([]);
    await close();
    // the dark theme, opened fresh (not switched mid-page, where colours are still transitioning)
    const dark = await open("/database/users", { colorScheme: "dark" });
    await heading(dark.page, "users");
    await dark.page.keyboard.press("Control+k");
    await dark.page.getByRole("combobox", { name: "Search screens, tables, functions and actions" }).waitFor();
    await dark.page.getByRole("option").first().waitFor();
    expect(await axeOf(dark.page)).toEqual([]);
    await dark.close();
  });
});

async function axeOf(page: Page) {
  await page.addScriptTag({ content: AXE });
  return page.evaluate(async () => {
    // biome-ignore lint/suspicious/noExplicitAny: axe is injected as a global
    const r = await (window as any).axe.run(document, { resultTypes: ["violations"] });
    return r.violations.map((v: { id: string; nodes: unknown[] }) => `${v.id} (${v.nodes.length})`);
  });
}
