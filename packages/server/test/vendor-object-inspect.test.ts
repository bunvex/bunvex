// The vendored object-inspect (src/vendor/object-inspect.cjs): Convex's console renders a logged object with
// object-inspect 1.13.4 in one V8 realm, so a plain object is `{ … }`. bunvex runs functions in a vm context, whose
// objects have that realm's Object.prototype; the vendored copy renders them as this realm's. It is vendored, not
// patched, because a patch applies only in the project that declares it: an app installing @bunvex/server got the
// unpatched package, and every object a function logged read `Object [Object: null prototype] { … }`.
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";
import inspect from "../src/vendor/object-inspect.cjs";

const opts = { indent: 2 as const, customInspect: true };

test("an object from another realm renders as one of this realm's", () => {
  const ctx = vm.createContext({});
  const o = vm.runInContext("({ a: 1, inner: { b: [2] } })", ctx);
  expect(inspect(o, opts)).toBe(inspect({ a: 1, inner: { b: [2] } }, opts));
  expect(inspect(o, opts)).toBe("{\n  a: 1,\n  inner: {\n    b: [ 2 ]\n  }\n}");
  expect(inspect(vm.runInContext("new (class Point { constructor() { this.x = 1 } })()", ctx), opts)).toBe(
    "Point {\n  x: 1\n}",
  );
  // A real null prototype keeps its tag, from either realm.
  expect(inspect(Object.create(null), opts)).toBe("[Object: null prototype] {}");
  expect(inspect(vm.runInContext("Object.create(null)", ctx), opts)).toBe("[Object: null prototype] {}");
  expect(inspect({ c: 3 }, opts)).toBe("{\n  c: 3\n}");
});

test("@bunvex/server renders with its own copy: no object-inspect dependency, no import of the package", () => {
  const pkg = JSON.parse(readFileSync(join(import.meta.dir, "../package.json"), "utf8"));
  const deps = { ...pkg.dependencies, ...pkg.peerDependencies, ...pkg.optionalDependencies };
  expect(Object.keys(deps).filter((d) => d.includes("object-inspect"))).toEqual([]);
  const src = join(import.meta.dir, "../src");
  const files = readdirSync(src, { recursive: true })
    .map(String)
    .filter((f) => /\.(ts|tsx|js|cjs|mjs)$/.test(f));
  const importing = files.filter((f) =>
    /from\s+["']object-inspect["']|require\(\s*["']object-inspect["']/.test(readFileSync(join(src, f), "utf8")),
  );
  expect(importing).toEqual([]);
});
