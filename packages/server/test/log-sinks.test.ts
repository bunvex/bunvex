// Log streams (STUDY-59), as Convex's: the `/api/v1/*_log_stream*` API with its checks, audit events and
// answers; the worker that verifies, starts and fails sinks; webhook delivery (V2 JSON, json / jsonl,
// topics, the HMAC signature) and the local sink; the events functions, the audit log and the scheduler send.
import { afterEach, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEPLOYMENT_AUDIT_LOG_TABLE, defineSchema, defineTable, Engine } from "@bunvex/core";
import { MemoryPersistence } from "@bunvex/core/persistence/memory";
import { v } from "@bunvex/values";
import { adminKeyCipherKey, issueAdminKey } from "../src/admin-keys.ts";
import { Functions, mutation } from "../src/functions.ts";
import { addOrUpdateSink } from "../src/log-sinks.ts";
import { logStreamRoute } from "../src/log-sinks-routes.ts";
import { createServer } from "../src/server.ts";

const SECRET = "7c".repeat(32);
const NAME = "sinks-test";
const KEY = issueAdminKey({ instanceName: NAME, cipherKey: adminKeyCipherKey(SECRET), memberId: 2 });
const READ_ONLY = issueAdminKey({ instanceName: NAME, cipherKey: adminKeyCipherKey(SECRET), readOnly: true });

const stops: (() => unknown)[] = [];
afterEach(async () => {
  for (const s of stops.splice(0).reverse()) await s();
});

const until = async <T>(f: () => T | undefined | false | Promise<T | undefined | false>, what = "condition") => {
  for (let i = 0; i < 400; i++) {
    const x = await f();
    if (x) return x;
    await Bun.sleep(10);
  }
  throw new Error(`timed out waiting for ${what}`);
};

/** A webhook endpoint: records each request; `status` decides the answer. */
function receiver() {
  const got: { body: string; signature: string | null; contentType: string | null }[] = [];
  let status = 200;
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      got.push({
        body: await req.text(),
        signature: req.headers.get("x-webhook-signature"),
        contentType: req.headers.get("content-type"),
      });
      return new Response(null, { status });
    },
  });
  stops.push(() => server.stop(true));
  const events = () =>
    got.flatMap((g) => (g.body.startsWith("[") ? JSON.parse(g.body) : g.body.split("\n").map((l) => JSON.parse(l))));
  return { url: `http://127.0.0.1:${server.port}/hook`, got, events, setStatus: (s: number) => (status = s) };
}

async function setup(
  opts: { localLogSink?: string; engine?: Engine; fetch?: typeof fetch; changeWakeMs?: number } = {},
) {
  const engine =
    opts.engine ??
    (await new Engine(
      defineSchema({ items: defineTable(v.any()) }),
      await MemoryPersistence.open(null, { durable: false }),
      { instanceName: NAME, instanceSecret: SECRET },
    ).init());
  const functions = new Functions(engine).register("m", {
    add: mutation(async ({ db }) => {
      console.log("adding", 1);
      return db.insert("items", {});
    }),
    fail: mutation(() => {
      throw new Error("nope");
    }),
  });
  const s = createServer({
    engine,
    functions,
    port: 0,
    ...(opts.localLogSink ? { localLogSink: opts.localLogSink } : {}),
    logSinks: {
      aggregationMs: 20,
      webhookBackoffMs: [1, 2],
      localBackoffMs: [1, 2],
      providerBackoffMs: [1, 2],
      random: () => 0,
      ...(opts.changeWakeMs === undefined ? {} : { changeWakeMs: opts.changeWakeMs }),
      // Never the real providers: a test that does not route them gets a refusal.
      fetch: opts.fetch ?? ((async () => new Response(null, { status: 403 })) as unknown as typeof fetch),
    },
  });
  stops.push(() => s.stop());
  await s.logSinksReady;
  const api = `http://127.0.0.1:${s.server.port}/api`;
  const req = async (path: string, body?: unknown, key = KEY) => {
    const r = await fetch(`${api}/v1/${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bunvex ${key}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await r.text();
    return { status: r.status, body: text ? JSON.parse(text) : null };
  };
  const call = (path: string) =>
    fetch(`${api}/mutation`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path, args: {} }),
    }).then((r) => r.json());
  const status = async (id: string) => (await req(`get_log_stream/${id}`)).body?.status;
  const audit = async () =>
    ((await engine.query((db) => db.asSystem(() => db.query(DEPLOYMENT_AUDIT_LOG_TABLE).collect()))) as any[]).map(
      (e) => [e.action, e.metadata],
    );
  return { engine, s, req, call, status, audit };
}

test("a webhook stream: created, verified and signed; functions' events as V2 JSON Lines", async () => {
  const hook = receiver();
  const t = await setup();
  const created = await t.req("create_log_stream", { logStreamType: "webhook", url: hook.url, format: "jsonl" });
  expect(created.status).toBe(200);
  const { id, hmacSecret } = created.body;
  expect(created.body.logStreamType).toBe("webhook");
  expect(hmacSecret).toMatch(/^[0-9a-f]{32}$/);
  await until(async () => (await t.status(id))?.type === "active", "the stream to be active");
  // The verification event, signed with the secret over the exact body.
  const first = hook.got[0]!;
  expect(first.signature).toBe(`sha256=${createHmac("sha256", hmacSecret).update(first.body).digest("hex")}`);
  expect(first.contentType).toBe("application/json");
  expect(JSON.parse(first.body)).toMatchObject({
    topic: "verification",
    message: "Log stream connection test",
    deployment: { deployment_name: NAME },
  });
  await t.call("m:add");
  await t.call("m:fail");
  const events = await until(() => {
    const e = hook.events();
    return e.filter((x) => x.topic === "function_execution").length >= 2 && e;
  }, "the function events");
  // `jsonl`: one object per line, no array.
  expect(hook.got.every((g) => g.body.startsWith("{"))).toBe(true);
  expect(hook.got.some((g) => g.body.includes("\n"))).toBe(true);
  const console_ = events.find((e) => e.topic === "console")!;
  expect(console_).toMatchObject({
    topic: "console",
    function: { path: "m:add", type: "mutation", cached: null, mutation_queue_length: null },
    log_level: "LOG",
    message: "'adding' 1",
    is_truncated: false,
    system_code: null,
  });
  const execs = events.filter((e) => e.topic === "function_execution");
  expect(execs.map((e) => [e.function.path, e.status, e.run_reason])).toEqual([
    ["m:add", "success", "httpApi"],
    ["m:fail", "failure", "httpApi"],
  ]);
  expect(execs[1].error_message).toContain("nope");
  expect(Object.keys(execs[0].usage)).toContain("database_write_documents");
  // Exceptions only go to the local sink (and error trackers).
  expect(events.some((e) => e._topic === "_exception")).toBe(false);
  // The sink's configuration as an audit snapshot (Convex's 3a958a4): its URL cut to its origin, no secret.
  expect(await t.audit()).toEqual([
    [
      "create_integration",
      {
        id,
        type: "webhook",
        config: { type: "webhook", url_origin: new URL(hook.url).origin, format: "jsonl", topics: null },
      },
    ],
  ]);
});

test("topics: only those subscribed (verification always); json format; the audit log streamed", async () => {
  const hook = receiver();
  const t = await setup();
  const { id } = (
    await t.req("create_log_stream", { logStreamType: "webhook", url: hook.url, format: "json", topics: ["audit_log"] })
  ).body;
  await until(async () => (await t.status(id))?.type === "active");
  await t.call("m:add");
  await t.req(`rotate_webhook_secret/${id}`, {});
  const events = await until(() => {
    const e = hook.events();
    return e.some((x) => x.topic === "audit_log") && e;
  }, "the audit event");
  expect(events.map((e) => e.topic).sort()).toEqual(["audit_log", "verification"]);
  // `json`: every body is a JSON array.
  expect(hook.got.every((g) => g.body.startsWith("["))).toBe(true);
  const a = events.find((e) => e.topic === "audit_log");
  expect(a.audit_log_action).toBe("update_integration");
  // A rotated secret: the same configuration before and after, the secret's change flagged.
  const snapshot = { type: "webhook", url_origin: new URL(hook.url).origin, format: "json", topics: ["audit_log"] };
  expect(JSON.parse(a.audit_log_metadata)).toEqual({
    id,
    type: "webhook",
    previous: snapshot,
    current: snapshot,
    credential_changes: { type: "webhook", hmac_secret_changed: true, url_changed: false },
  });
});

test("a failing verification fails the stream with Convex's reason; an update verifies again", async () => {
  const hook = receiver();
  hook.setStatus(404);
  const t = await setup();
  const { id } = (await t.req("create_log_stream", { logStreamType: "webhook", url: hook.url, format: "json" })).body;
  const failed = await until(async () => {
    const s = await t.status(id);
    return s?.type === "failed" && s;
  });
  expect(failed.reason).toBe("endpoint rejected the request with 404 Not Found");
  hook.setStatus(503);
  await t.req(`update_log_stream/${id}`, { logStreamType: "webhook", format: "jsonl" });
  const again = await until(async () => {
    const s = await t.status(id);
    return s?.type === "failed" && s;
  });
  expect(again.reason).toBe("gave up after 3 attempts, last failure: endpoint returned 503 Service Unavailable");
  hook.setStatus(200);
  await t.req(`update_log_stream/${id}`, { logStreamType: "webhook" });
  await until(async () => (await t.status(id))?.type === "active");
});

test("the API's checks and errors", async () => {
  const hook = receiver();
  const t = await setup();
  const create = (b: object, key?: string) => t.req("create_log_stream", { logStreamType: "webhook", ...b }, key);
  expect(await create({ url: "nope", format: "json" })).toEqual({
    status: 400,
    body: { code: "InvalidWebhookUrl", message: "The URL passed was invalid" },
  });
  expect((await create({ url: hook.url, format: "json", topics: [] })).body.code).toBe("EmptyLogTopics");
  expect((await create({ url: hook.url, format: "json", topics: ["exception"] })).body).toEqual({
    code: "InvalidLogTopic",
    message: "Log stream topic `exception` cannot be subscribed to",
  });
  expect((await create({ url: hook.url, format: "json", topics: ["custom_audit"] })).status).toBe(403);
  expect((await create({ url: hook.url })).body).toEqual({
    code: "BadJsonBody",
    message: "Failed to deserialize the JSON body into the target type: missing field `format`",
  });
  expect((await create({ url: hook.url, format: "json" }, READ_ONLY)).body.code).toBe("OperationNotPermitted");
  const { id } = (await create({ url: hook.url, format: "json" })).body;
  expect(await create({ url: hook.url, format: "json" })).toEqual({
    status: 409,
    body: {
      code: "LogStreamAlreadyExists",
      message: "This deployment already has this integration. Delete the existing one first.",
    },
  });
  expect((await t.req(`update_log_stream/${id}`, { logStreamType: "sentry" })).body).toEqual({
    code: "LogStreamTypeMismatch",
    message: "Cannot update a Webhook log stream with arguments for a different log stream type",
  });
  expect((await t.req("get_log_stream/abc")).body.code).toBe("InvalidLogStreamId");
  expect((await t.req("create_log_stream", { logStreamType: "sentry", dsn: "x" })).body.code).toBe("InvalidSentryDsn");
  expect(
    (
      await t.req("create_log_stream", {
        logStreamType: "axiom",
        apiKey: "k",
        datasetName: "d",
        attributes: [],
        ingestUrl: "https://x",
      })
    ).body.code,
  ).toBe("InvalidAxiomIngestUrl");
  // Another type: stored and listed (no API key); here its endpoint refuses the key.
  const dd = await t.req("create_log_stream", {
    logStreamType: "datadog",
    siteLocation: "EU",
    ddApiKey: "secret",
    ddTags: ["a"],
  });
  const ddStatus = await until(async () => {
    const s = await t.status(dd.body.id);
    return s?.type === "failed" && s;
  });
  expect(ddStatus.reason).toBe("endpoint rejected the request with 403 Forbidden");
  const list = (await t.req("list_log_streams")).body;
  expect(list.map((x: any) => x.logStreamType).sort()).toEqual(["datadog", "webhook"]);
  expect(list.find((x: any) => x.logStreamType === "datadog")).not.toHaveProperty("ddApiKey");
  expect((await t.req(`rotate_webhook_secret/${dd.body.id}`, {})).body.code).toBe("NoSecretToRotate");
  // Delete: gone from the table once the worker ran; 404 after.
  expect((await t.req(`delete_log_stream/${id}`, {})).status).toBe(200);
  expect((await t.req(`get_log_stream/${id}`)).status).toBe(404);
  await until(async () => (await t.req("list_log_streams")).body.length === 1, "the row to go");
  expect((await t.audit()).map(([a]) => a)).toEqual(["create_integration", "create_integration", "delete_integration"]);
});

test("an S3 export's create and update also need ViewData (Convex 4933aa2)", async () => {
  const engine = await new Engine(
    defineSchema({ items: defineTable(v.any()) }),
    await MemoryPersistence.open(null, { durable: false }),
    { instanceName: NAME, instanceSecret: SECRET },
  ).init();
  const functions = new Functions(engine);
  const admin = (allowedOps: string[]) =>
    ({
      identity: null,
      key: "",
      admin: { kind: "admin", memberId: 1, readOnly: false, allowedOps, issuedS: 0 },
    }) as never;
  // No key bunvex issues has WriteIntegrations without ViewData; Convex's scoped tokens do.
  const integrationsOnly = admin(["WriteIntegrations"]);
  const route = (path: string, id: string | undefined, body: object, caller: never) =>
    logStreamRoute(
      { engine, functions, wake: () => {} },
      path,
      id,
      new Request("http://x/", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      caller,
    ).catch((e) => e);
  const s3 = {
    logStreamType: "s3Export",
    bucket: "my-bucket",
    region: "us-east-1",
    accessKeyId: "a",
    secretAccessKey: "s",
    period: "daily",
  };
  const refused = await route("create_log_stream", undefined, s3, integrationsOnly);
  expect([refused.code, refused.message]).toEqual([
    "OperationNotPermitted",
    "You do not have permission to perform this operation (deployment:data:view).",
  ]);
  const made = await route("create_log_stream", undefined, s3, admin([]));
  const { id } = (await made.json()) as { id: string };
  const update = await route(
    "update_log_stream",
    id,
    { logStreamType: "s3Export", period: "hourly" },
    integrationsOnly,
  );
  expect(update.code).toBe("OperationNotPermitted");
  // Another type needs only WriteIntegrations.
  const hook = await route(
    "create_log_stream",
    undefined,
    { logStreamType: "webhook", url: "https://example.com/h", format: "json" },
    integrationsOnly,
  );
  expect(hook.status).toBe(200);
});

test("an S3 export's arguments, stored config and status, as Convex's binary answers them (STUDY-185 §2.2)", async () => {
  const t = await setup();
  const s3 = {
    logStreamType: "s3Export",
    region: "us-east-1",
    accessKeyId: "AK",
    secretAccessKey: "SK",
    period: "daily",
  };
  const refused = async (b: object) => (await t.req("create_log_stream", { ...s3, bucket: "bkt", ...b })).body;
  const body = (message: string) => ({
    code: "BadJsonBody",
    message: `Failed to deserialize the JSON body into the target type: ${message}`,
  });
  // AWS's bucket rules: an IPv4 address (as Rust parses one) and the reserved prefixes and suffixes too.
  for (const bucket of ["192.168.1.1", "0.0.0.0", "xn--abc", "sthree-abc", "abc-s3alias", "abc--ol-s3", "ab", "a..b"])
    expect(await refused({ bucket })).toEqual({
      code: "InvalidS3Bucket",
      message: `\`${bucket}\` is not a valid S3 bucket name`,
    });
  // The region, by its UTF-8 length (Convex 3ab21d1), checked after the bucket.
  const region = { code: "InvalidS3Region", message: "Region must be between 1 and 63 bytes" };
  expect(await refused({ region: "" })).toEqual(region);
  expect(await refused({ region: "r".repeat(64) })).toEqual(region);
  expect(await refused({ region: "é".repeat(32) })).toEqual(region);
  expect(await refused({ bucket: "ab", region: "" })).toMatchObject({ code: "InvalidS3Bucket" });
  // Whole tables only.
  const filter = { code: "FieldFiltersUnsupported", message: expect.stringContaining("Select whole tables instead.") };
  expect(
    await refused({ selection: { _other: "excl", "": { _other: "excl", t: { _other: "incl", c: "excl" } } } }),
  ).toEqual(filter);
  expect(await refused({ selection: { _other: "incl", "": { _other: "incl", t: { _other: "excluded" } } } })).toEqual(
    filter,
  );
  // The selection's shape, as serde reads it: `_other` first, then each component as an untagged enum.
  expect(await refused({ selection: { "": "included" } })).toEqual(body("missing field `_other`"));
  expect(await refused({ selection: { _other: "incl", "": "included" } })).toEqual(
    body("data did not match any variant of untagged enum ComponentSelection"),
  );
  expect(await refused({ selection: { c: 5, _other: "maybe" } })).toEqual(
    body("unknown variant `maybe`, expected one of `excl`, `excluded`, `incl`, `included`"),
  );
  expect(await refused({ selection: [] })).toEqual(body("invalid type: sequence, expected struct Selection"));
  expect(await refused({ selection: { _other: {} } })).toEqual(
    body("invalid value: map, expected map with a single key"),
  );
  expect(await refused({ selection: { _other: { included: 1 } } })).toEqual(
    body("invalid type: integer `1`, expected unit"),
  );
  // A shape error comes before the bucket's rules; fields in the body's order, then the missing ones.
  expect(await refused({ bucket: "ab", selection: { _other: "x" } })).toEqual(
    body("unknown variant `x`, expected one of `excl`, `excluded`, `incl`, `included`"),
  );
  expect((await t.req("create_log_stream", { logStreamType: "s3Export", period: "x", bucket: 5 })).body).toEqual(
    body("unknown variant `x`, expected one of `continuous`, `hourly`, `daily`"),
  );
  expect(
    (await t.req("create_log_stream", { logStreamType: "s3Export", bucket: "b", region: "r", accessKeyId: "a" })).body,
  ).toEqual(body("missing field `secretAccessKey`"));
  expect(await refused({ bucket: null })).toEqual(body("invalid type: null, expected a string"));
  expect((await t.engine.query((db) => db.asSystem(() => db.query("_log_sinks").collect()))).length).toBe(0);

  // Created: everything selected by default, no prefix; `pending` until the worker runs, as on Convex. The worker
  // runs right after the commit: under load it may have made it `active` before the list (the `pending` is pinned by
  // the test below, with the worker held back).
  const { id } = (await t.req("create_log_stream", { ...s3, bucket: "1.2.3.04" })).body;
  const listed = (await t.req("list_log_streams")).body;
  expect(["pending", "active"]).toContain(listed[0]?.status.type);
  expect(listed).toEqual([
    {
      logStreamType: "s3Export",
      id,
      status: listed[0].status,
      bucket: "1.2.3.04",
      region: "us-east-1",
      accessKeyId: "AK",
      selection: { _other: "included" },
      period: "daily",
    },
  ]);
  await until(async () => (await t.status(id))?.type === "active", "active");
  const [row] = (await t.engine.query((db) => db.asSystem(() => db.query("_log_sinks").collect()))) as any[];
  expect(row.config).toEqual({
    type: "s3Export",
    bucket: "1.2.3.04",
    region: "us-east-1",
    prefix: null,
    accessKeyId: "AK",
    secretAccessKey: "SK",
    selection: { _other: "included" },
    period: "daily",
  });

  // An update takes only the secret, the selection and the period, read with the body before anything else.
  const update = (b: object, path = `update_log_stream/${id}`) => t.req(path, { logStreamType: "s3Export", ...b });
  const unknown = (k: string) =>
    body(`unknown field \`${k}\`, expected one of \`secretAccessKey\`, \`selection\`, \`period\``);
  for (const k of ["bucket", "region", "prefix", "accessKeyId"])
    expect((await update({ [k]: "x" })).body).toEqual(unknown(k));
  expect((await update({ region: "x" }, "update_log_stream/nope")).body).toEqual(unknown("region"));
  expect((await t.req(`update_log_stream/${id}`, { logStreamType: "s3Export", region: "x" }, READ_ONLY)).body).toEqual(
    unknown("region"),
  );
  expect((await update({ period: "weekly", bucket: "x" })).body).toEqual(
    body("unknown variant `weekly`, expected one of `continuous`, `hourly`, `daily`"),
  );
  expect((await update({ selection: { _other: "incl", "": { _other: "incl", t: { _other: "excl" } } } })).body).toEqual(
    filter,
  );
  // `null` keeps a field; a selection is stored with its aliases spelled out, and listed in Convex's order.
  expect((await update({ period: null, secretAccessKey: null, selection: null })).status).toBe(200);
  expect(
    (
      await update({
        secretAccessKey: "S2",
        selection: { _other: "incl", "": { _other: "excl", u: { _other: "incl" }, B: "excl" } },
      })
    ).status,
  ).toBe(200);
  const got = (await t.req(`get_log_stream/${id}`)).body;
  // The worker restarts the stream `changeWakeMs` after the update: under load it may have done so already (the next
  // test pins the `pending`).
  expect(["pending", "active"]).toContain(got.status.type);
  expect(JSON.stringify(got.selection)).toBe(
    '{"":{"B":"excluded","u":{"_other":"included"},"_other":"excluded"},"_other":"included"}',
  );
  expect([got.bucket, got.period, "prefix" in got]).toEqual(["1.2.3.04", "daily", false]);
  const [after] = (await t.engine.query((db) => db.asSystem(() => db.query("_log_sinks").collect()))) as any[];
  expect(after.config.secretAccessKey).toBe("S2");
  // A prefix given is listed.
  await t.req(`delete_log_stream/${id}`, {});
  await until(async () => (await t.req("list_log_streams")).body.length === 0, "the row to go");
  const made = await t.req("create_log_stream", { ...s3, bucket: "bkt", prefix: "" });
  expect((await t.req(`get_log_stream/${made.body.id}`)).body.prefix).toBe("");
});

test("an S3 export reads `pending` until the worker runs after the commit (STUDY-185 §2.2)", async () => {
  // The worker held back: what a read right after the create or an update sees, before it runs.
  const t = await setup({ changeWakeMs: 60_000 });
  const made = await t.req("create_log_stream", {
    logStreamType: "s3Export",
    bucket: "bkt",
    region: "us-east-1",
    accessKeyId: "AK",
    secretAccessKey: "SK",
    period: "daily",
  });
  expect(await t.status(made.body.id)).toEqual({ type: "pending" });
  expect(
    (await t.req(`update_log_stream/${made.body.id}`, { logStreamType: "s3Export", period: "hourly" })).status,
  ).toBe(200);
  expect(await t.status(made.body.id)).toEqual({ type: "pending" });
});
test("a second S3 export is refused inside the insert's transaction too (Convex f8b62ad)", async () => {
  const engine = await new Engine(
    defineSchema({ items: defineTable(v.any()) }),
    await MemoryPersistence.open(null, { durable: false }),
    { instanceName: NAME, instanceSecret: SECRET },
  ).init();
  const config = { type: "s3Export" as const, bucket: "bkt" };
  await engine.mutation((db) => addOrUpdateSink(db, config));
  const err = await engine.mutation((db) => addOrUpdateSink(db, config)).catch((e) => e);
  expect([err.status, err.code, err.message]).toEqual([
    409,
    "LogStreamAlreadyExists",
    "An S3 export already exists. Delete it before creating a new one.",
  ]);
  // Another type is replaced, as before.
  const hook = { type: "webhook" as const, url: "https://x", format: "json" as const, hmacSecret: "s" };
  await engine.mutation((db) => addOrUpdateSink(db, hook));
  expect(typeof (await engine.mutation((db) => addOrUpdateSink(db, hook)))).toBe("string");
});

test("listConfiguredSinks: an S3 export's `_s3_export_state` progress as `exportProgress`, none without a row (Convex ea8497f)", async () => {
  const t = await setup();
  const list = async () =>
    (
      await t.req("../query", { path: "_system/frontend/listConfiguredSinks", args: {}, format: "json" })
    ).body.value.map(({ _creationTime: _, ...s }: Record<string, unknown>) => s);
  const { id } = (
    await t.req("create_log_stream", {
      logStreamType: "s3Export",
      bucket: "bkt",
      region: "us-east-1",
      accessKeyId: "AK",
      secretAccessKey: "SK",
      period: "daily",
    })
  ).body;
  await until(async () => (await t.status(id))?.type === "active", "active");
  // No row yet (bunvex runs no export worker, DV-571): no `exportProgress` key, as Convex's.
  const [before] = await list();
  expect(before._id).toBe(id);
  expect("exportProgress" in before).toBe(false);
  expect("secretAccessKey" in before.config).toBe(false);
  // A row as Convex's worker writes one (a Convex store opened here), and one for another id, which is not read.
  await t.engine.mutation((db) =>
    db.asSystem(async () => {
      await db.insert("_s3_export_state", { configId: id, checkpoint: { progress: { type: "upToDate", ts: 7n } } });
      await db.insert("_s3_export_state", {
        configId: "elsewhere",
        checkpoint: { progress: { type: "stale", ts: 1n } },
      });
    }),
  );
  const [after] = await list();
  expect(after.exportProgress).toEqual({ type: "upToDate", ts: "7" }); // an int64, as `format: "json"` writes one
  expect({ ...after, exportProgress: undefined }).toEqual({ ...before, exportProgress: undefined });
});

test("the local sink: every event as a V2 line, exceptions too, kept across a restart without verifying", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bunvex-sink-"));
  const path = join(dir, "logs.jsonl");
  const t = await setup({ localLogSink: path });
  await t.call("m:add");
  await t.call("m:fail");
  const lines = await until(() => {
    let text = "";
    try {
      text = readFileSync(path, "utf8");
    } catch {}
    const ls = text
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    return ls.some((l) => l._topic === "_exception") && ls;
  }, "the local log lines");
  expect(lines.map((l) => l.topic ?? l._topic)).toEqual([
    "console",
    "function_execution",
    "function_execution",
    "_exception",
  ]);
  // The local sink is not in the API.
  expect((await t.req("list_log_streams")).body).toEqual([]);
  // A webhook made active, then a restart on the same store: started again without verification.
  const hook = receiver();
  const { id } = (await t.req("create_log_stream", { logStreamType: "webhook", url: hook.url, format: "json" })).body;
  await until(async () => (await t.status(id))?.type === "active");
  // Verification events only: the stream also receives the deployment's events (its own creation's audit
  // event among them), whenever they come.
  const verifications = () => hook.events().filter((e) => e.topic === "verification").length;
  expect(verifications()).toBe(1);
  t.s.stop();
  const again = await setup({ engine: t.engine });
  await until(async () => (await again.status(id))?.type === "active");
  await Bun.sleep(100);
  expect(verifications()).toBe(1);
});
