// An app error whose stack Bun's GC wrote (oven-sh/bun#50358): once the JIT recompiled the code an error points at,
// the collector writes the stacks of such errors without calling the context's `Error.prepareStackTrace`, so the
// stack is the runtime's own text — the app's frames under their `bunvex:/` URLs, the server's kept. Found by the
// execution-worker differential check (worker-boundary.test.ts, `BunvexError(false)`): the worker's error crossed
// with that text, the in-thread one formatted. Where an app error leaves its call, its stack crosses formatted.
import { expect, test } from "bun:test";
import vm from "node:vm";
import { BunvexError } from "@bunvex/values";
import { decodeCallError, encodeCallError } from "../src/call-errors.ts";
import { appStack } from "../src/errors.ts";
import { SourceMapTokens } from "../src/source-position.ts";
import { moduleUrl, registerModules } from "../src/stack-map.ts";

// messages.js's map, as stack-map.test.ts's: generated line 1 col 4 → ../bunvex/lib/check.ts line 2 col 2 (0-based).
const MAP = JSON.stringify({
  version: 3,
  sources: ["../bunvex/messages.ts", "../bunvex/lib/check.ts"],
  mappings: "AAAA;ICEEI",
  names: [],
});
const maps = new SourceMapTokens((path) => (path === "messages.js" ? MAP : undefined));
const loaded = { maps, version: registerModules(maps) };
const at = (line: number, col: number) => `${moduleUrl(loaded.version, "messages.js")}:${line}:${col}`;

/** The app's error, made in a function's realm, its stack the runtime's own text: what the GC writes. */
function gcWritten(cls: string, message: string): Error {
  const e = vm.runInContext(`new ${cls}(${JSON.stringify(message)})`, vm.createContext({})) as Error;
  const raw = [
    `${cls}: ${message}`,
    `    at handler (${at(2, 6)})`,
    "    at new Promise (native:1:11)",
    "    at run (node:async_hooks:144:29)",
    "    at runQuery (/srv/packages/server/src/functions.ts:812:20)",
  ].join("\n");
  Object.defineProperty(e, "stack", { value: raw, writable: true, configurable: true });
  return e;
}

test("a stack the GC wrote is formatted as the app's hook formats it: the app's frames, mapped, no header", () => {
  Bun.gc(true);
  expect(loaded.maps).toBe(maps);
  expect(appStack(gcWritten("Error", "boom"))).toBe("    at handler (../bunvex/lib/check.ts:3:3)");
  expect(appStack(gcWritten("TypeError", "false"))).toBe("    at handler (../bunvex/lib/check.ts:3:3)");
  // Already formatted by the hook, or with no frame of the app's: as it is.
  const formatted = new Error("x");
  Object.defineProperty(formatted, "stack", { value: "    at handler (b.js:21:86)" });
  expect(appStack(formatted)).toBe("    at handler (b.js:21:86)");
  const server = new Error("y");
  Object.defineProperty(server, "stack", { value: "Error: y\n    at f (/srv/packages/server/src/x.ts:1:1)" });
  expect(appStack(server)).toBe("Error: y\n    at f (/srv/packages/server/src/x.ts:1:1)");
});

test("an app error crosses the call boundary with its stack formatted, whichever side wrote it", () => {
  const e = gcWritten("Error", "boom");
  const back = decodeCallError(encodeCallError(e)) as Error;
  expect(back.message).toBe("boom");
  expect(back.stack).toBe("    at handler (../bunvex/lib/check.ts:3:3)");
  // A server error keeps its own frames: a system error is reported with them.
  const server = new BunvexError("data");
  const stack = String(server.stack);
  expect((decodeCallError(encodeCallError(server)) as Error).stack).toBe(stack);
});
