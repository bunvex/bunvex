// Function log lines: what a query, mutation or action writes with `console.*` is captured and returned to
// the caller with its result (`logLines`), as Convex does (crates/common/src/log_lines.rs,
// crates/isolate/src/ops/console.rs, npm-packages/udf-runtime/src/02_console.ts; STUDY-20).
//
// Convex gives each function its own isolate and its own `console`. bunvex shares one process, so the
// console methods are replaced once and each call looks up the current invocation in an
// AsyncLocalStorage; outside an invocation they are the originals. As in Convex, a function's lines are not
// printed to the server's own output: they reach the caller, the function log and the log stream
// (`bunvex logs`, `dev`, the dashboard; STUDY-47).
//
// Lines are kept structured, as Convex's `LogLineStructured`: clients get them as `[LEVEL] message`
// strings, the function log (function-log.ts, STUDY-47) as they are.
import { AsyncLocalStorage } from "node:async_hooks";
import { inspect as nodeInspect } from "node:util";
import { knob, wallClock } from "@bunvex/core";
import { withoutLoneSurrogates } from "@bunvex/values";
import { mapStack } from "./stack-map.ts";
import inspect from "./vendor/object-inspect.cjs";

// Convex's knobs of crates/common/src/knobs.rs (`04e9983` + `0e4f90d`); Convex sends its node executor
// `MAX_LOG_LINES_NODE_ACTIONS` as `maxLogLines`.
/**
 * At most this many lines per execution, the last one the overflow notice, by kind: a query's or mutation's
 * (`MAX_LOG_LINES_DATABASE_UDFS`, 256), a V8 action's or HTTP action's (`MAX_LOG_LINES_V8_ACTIONS`, 1024) and a
 * "use node" action's (`MAX_LOG_LINES_NODE_ACTIONS`, 1024). Each at least 1.
 */
export const MAX_LOG_LINES_DATABASE_UDFS = Math.max(1, knob("MAX_LOG_LINES_DATABASE_UDFS", 256));
export const MAX_LOG_LINES_V8_ACTIONS = Math.max(1, knob("MAX_LOG_LINES_V8_ACTIONS", 1024));
export const MAX_LOG_LINES_NODE_ACTIONS = Math.max(1, knob("MAX_LOG_LINES_NODE_ACTIONS", 1024));
// Convex's MAX_LOG_LINE_LENGTH.
/** A line's messages are cut at this many UTF-8 bytes (32 KiB). */
export const MAX_LOG_LINE_LENGTH = 32768;
const TRUNCATED_LINE_SUFFIX = " (truncated due to length)";

export type LogLevel = "DEBUG" | "ERROR" | "WARN" | "INFO" | "LOG";

// Convex's `LogLineStructured`.
/** One line: `timestamp` in wall-clock ms, `isTruncated` when it was cut. */
export type LogLine = {
  level: LogLevel;
  messages: string[];
  isTruncated: boolean;
  timestamp: number;
  /**
   * A line the system wrote, not the function (Convex's `SystemLogMetadata`): its code, e.g.
   * `warning:TooManyReads` (STUDY-76). Never cut, and not counted against the line limit.
   */
  systemCode?: string;
  /**
   * The nested function that wrote it (Convex's `LogLine::SubFunction`, STUDY-155): its component's path (null for
   * the app's) and its name. Absent for the executing function's own lines.
   */
  subFunction?: SubFunction;
};

/** A nested call's function, as its lines name it. */
export type SubFunction = { componentPath: string | null; path: string };
const subFunctions = new AsyncLocalStorage<SubFunction>();
/** Run a nested call so the lines it writes name it. */
export const withSubFunction = <T>(sub: SubFunction, fn: () => T): T => subFunctions.run(sub, fn);

/**
 * The function execution lines belong to, for the function log (STUDY-47). Set on the executions the
 * server logs; every execution under one (attempts, cached runs) shares its owner, until a nested logged
 * execution starts its own. `onLine` sees each line as it is logged (an action's lines stream out as
 * they come); `cached` is set when a cached query result answered it; `tx` is the transaction it ran in.
 */
export type LogOwner = {
  onLine: ((line: LogLine) => void) | null;
  cached: boolean;
  tx: unknown;
  timer?: unknown;
  /** Where it runs: a "use node" action's lines are written as Convex's node executor writes them. */
  environment?: "isolate" | "node";
  /**
   * What it is, for its line limit (`maxLogLines`). None: a sandbox child's capture, whose lines the host counts
   * (a query's or mutation's limit for what it collects).
   */
  readonly udfType?: "Query" | "Mutation" | "Action" | "HttpAction";
  /** Its run's figures, fixed when its result is kept for the cache, so its own entry gives the same ones. */
  ran?(): RunFigures;
  /** On a cache hit, the figures of the run it reused (null when none were kept). */
  reused?: RunFigures | null;
};

/**
 * What a log entry says of the run behind it, kept with a cached result so a hit is logged with them, as
 * Convex's `log_query` logs a hit with the cached outcome's user time, memory, start time and identity
 * (crates/application/src/function_log.rs, STUDY-174 F4). Times in seconds.
 */
export type RunFigures = {
  userExecutionTime: number;
  memoryUsedMb: number;
  executionTimestamp: number;
  identityType: string;
};

/** What a cached query result keeps for its hits: its run's lines and figures. */
export type CachedRun = { lines: LogLine[]; run: RunFigures | null };

/**
 * The lines of one execution. A mutation re-run after a conflict replaces its previous attempt's lines (an
 * aborted attempt never happened, as far as the caller can tell); a function called from an action nests
 * its execution as an entry of the action's, the way Convex keeps sub-function lines in place.
 */
type Execution = { entries: (LogLine | Execution)[]; timers: Map<string, number>; owner: LogOwner | null };

const current = new AsyncLocalStorage<Execution>();
const newExecution = (owner: LogOwner | null): Execution => ({ entries: [], timers: new Map(), owner });
const isLine = (e: LogLine | Execution): e is LogLine => "level" in e;

export type WithLogLines<T> = ({ ok: true; value: T } | { ok: false; error: unknown }) & { logLines: string[] };

/** Run one invocation (an HTTP call, a WebSocket mutation) and collect the lines it logs. */
export async function collectLogs<T>(run: () => Promise<T> | T): Promise<WithLogLines<T>> {
  installLogCapture();
  const execution = newExecution(null);
  try {
    const value = await current.run(execution, run);
    return { ok: true, value, logLines: logLinesOf(execution) };
  } catch (error) {
    return { ok: false, error, logLines: logLinesOf(execution) };
  }
}

/**
 * Run one logged function execution under `owner`. Its lines join the current invocation's, if any, as
 * before; `lines` are its own — not those of a logged execution it started.
 */
export async function withOwner<T>(
  owner: LogOwner,
  run: () => Promise<T>,
): Promise<({ ok: true; value: T } | { ok: false; error: unknown }) & { lines: LogLine[] }> {
  installLogCapture();
  const execution = newExecution(owner);
  current.getStore()?.entries.push(execution);
  try {
    const value = await current.run(execution, run);
    return { ok: true, value, lines: ownLinesOf(execution) };
  } catch (error) {
    return { ok: false, error, lines: ownLinesOf(execution) };
  }
}

// STUDY-171 §11.
/**
 * Run `fn` with its console lines handed to `onLine` as they are logged, each made as any function's (rendered, cut,
 * stamped), and kept nowhere else: the function sandbox's child, whose host logs them.
 */
export function captureLines<T>(onLine: (line: LogLine) => void, fn: () => T): T {
  installLogCapture();
  return current.run(newExecution({ onLine, cached: false, tx: null }), fn);
}

/**
 * A line a sandboxed function logged in its child (`captureLines`), logged here as the console would have logged it
 * at that point: in the current execution, naming the nested call that runs, seen by the owner.
 */
export function logChildLine(line: LogLine) {
  const e = current.getStore();
  if (!e) return;
  const sub = subFunctions.getStore();
  if (sub) line.subFunction = sub;
  e.entries.push(line);
  stream(e.owner, line);
}

/**
 * Run a call's body with its lines kept apart from the current execution's, for the call's outcome (STUDY-194 §10.2,
 * 2b commit 0b): `replayLines` puts them in on the dispatcher's side, as a worker's will be. Without the logged
 * execution's owner, as in a worker: what the owner learns of the run comes in the outcome.
 */
export function apartLines<T>(fn: () => T): { result: T; lines(): LogLine[] } {
  installLogCapture();
  const apart = newExecution(null);
  return { result: current.run(apart, fn), lines: () => capped(allLines(apart), limitOf(apart)) };
}

/** A call's lines (`apartLines`) into the current execution, where its run would have logged them. */
export function replayLines(lines: LogLine[]) {
  const e = current.getStore();
  if (e && lines.length > 0) e.entries.push(...lines);
}

/** The owner of the current execution, if it runs under a logged one. */
export const currentOwner = (): LogOwner | null => current.getStore()?.owner ?? null;

/** The current execution's own lines so far (none outside a logged execution). */
export function currentOwnLines(): LogLine[] {
  const e = current.getStore();
  return e?.owner ? ownLinesOf(e) : [];
}

/**
 * Wrap a transaction body the engine may run more than once (a mutation retried after a conflict): each
 * run's lines replace the previous run's, so the caller sees the lines of the attempt that committed.
 */
export function perAttempt<A extends unknown[], R>(body: (...args: A) => R): (...args: A) => R {
  let attempt: Execution | undefined;
  return (...args) => {
    const parent = current.getStore();
    if (!parent) return body(...args);
    if (attempt) {
      attempt.entries = [];
      attempt.timers.clear();
    } else {
      attempt = newExecution(parent.owner);
      parent.entries.push(attempt);
    }
    return current.run(attempt, () => body(...args));
  };
}

/**
 * Run `fn`, a nested call, with its lines kept where they are logged; `drop()` takes them back. Convex emits a nested
 * call's lines once the call returns to its caller, and none when the return itself is refused (a second paginated
 * query, `runUdf` in crates/isolate/src/environment/udf/async_syscall.rs). Its console timers stay the caller's.
 */
export function droppableLines(): { run<T>(fn: () => T): T; drop(): void } {
  const parent = current.getStore();
  if (!parent) return { run: (fn) => fn(), drop: () => {} };
  const own: Execution = { entries: [], timers: parent.timers, owner: parent.owner };
  parent.entries.push(own);
  return {
    run: (fn) => current.run(own, fn),
    drop: () => {
      own.entries = [];
    },
  };
}

/**
 * Run `fn` outside any invocation: its lines go only to the server's console. For work that is not the
 * caller's even though it starts inside the caller's call, such as re-running subscriptions after a commit.
 */
export function withoutLogs<T>(fn: () => T): T {
  return current.exit(fn);
}

const NOTHING_KEPT: CachedRun = { lines: [], run: null };

/**
 * A query's lines kept with its cached result (STUDY-20 D2), for `Engine` queries: on a miss the body runs in
 * its own execution, whose lines are stored with the result; on a hit the stored lines join the current
 * invocation, and its logged execution is a cache hit with the figures of the run it reused. One shared
 * object, so a cache hit allocates nothing for it.
 */
export const cachedQueryLogs = {
  wrap<A extends unknown[], R>(body: (...args: A) => R): { body: (...args: A) => R; capture(): CachedRun } {
    let own: Execution | undefined;
    return {
      body: (...args) => {
        const parent = current.getStore();
        if (!parent) return body(...args);
        own = newExecution(parent.owner);
        parent.entries.push(own);
        return current.run(own, () => body(...args));
      },
      capture: () =>
        own ? { lines: capped(allLines(own), limitOf(own)), run: own.owner?.ran?.() ?? null } : NOTHING_KEPT,
    };
  },
  /** A cached run's lines into the current invocation; `hit`: it is served from the cache (the default). */
  replay(extra: unknown, hit = true) {
    const parent = current.getStore();
    if (!parent) return;
    const kept = extra as CachedRun | undefined;
    if (parent.owner && hit) {
      parent.owner.cached = true;
      parent.owner.reused = kept?.run ?? null;
    }
    if (kept && kept.lines.length > 0) parent.entries.push(...kept.lines);
  },
};

/** The lines the current invocation has logged so far (none outside an invocation). */
export function currentLogLines(): string[] {
  const e = current.getStore();
  return e ? logLinesOf(e) : [];
}

/** Every line of `execution`, nested executions included. */
function allLines(execution: Execution): LogLine[] {
  const lines: LogLine[] = [];
  const walk = (e: Execution) => {
    for (const entry of e.entries)
      if (isLine(entry)) lines.push(entry);
      else walk(entry);
  };
  walk(execution);
  return lines;
}

/** The lines of `execution` that are its owner's: nested logged executions left out. */
function ownLinesOf(execution: Execution): LogLine[] {
  const lines: LogLine[] = [];
  const walk = (e: Execution) => {
    for (const entry of e.entries)
      if (isLine(entry)) lines.push(entry);
      else if (entry.owner === execution.owner) walk(entry);
  };
  walk(execution);
  return capped(lines, limitOf(execution));
}

const logLinesOf = (execution: Execution): string[] =>
  capped(allLines(execution), limitOf(execution)).map(prettyLogLine);

/** The line limit of `owner`'s executions, by its kind (a query's or mutation's when it has none). */
export function maxLogLines(owner: LogOwner | null | undefined): number {
  if (owner?.udfType === "Action")
    return owner.environment === "node" ? MAX_LOG_LINES_NODE_ACTIONS : MAX_LOG_LINES_V8_ACTIONS;
  if (owner?.udfType === "HttpAction") return MAX_LOG_LINES_V8_ACTIONS;
  return MAX_LOG_LINES_DATABASE_UDFS;
}

/** An invocation's limit: its own owner's, else that of the first logged execution it ran (its function). */
function limitOf(execution: Execution): number {
  if (execution.owner) return maxLogLines(execution.owner);
  const first = execution.entries.find((e): e is Execution => !isLine(e) && e.owner !== null);
  return first ? limitOf(first) : MAX_LOG_LINES_DATABASE_UDFS;
}

/** Convex's notice in the last of `max` lines (`log_overflow_log_line`). */
const overflowLine = (max: number, timestamp: number): LogLine => ({
  level: "ERROR",
  messages: [`Log overflow (maximum ${max}). Remaining log lines omitted.`],
  isTruncated: false,
  timestamp,
});

/**
 * Convex keeps `max` - 1 lines and spends the last on an [ERROR] notice. System lines are not the
 * function's: they are kept whatever its count (Convex writes them past the limit).
 */
function capped(all: LogLine[], max: number): LogLine[] {
  const lines = all.filter((l) => l.systemCode === undefined);
  if (lines.length < max) return lines.length === all.length ? all : [...lines, ...systemLines(all)];
  const kept = lines.slice(0, max - 1);
  kept.push(overflowLine(max, (kept[kept.length - 1] ?? lines[0]!).timestamp));
  return [...kept, ...systemLines(all)];
}

const systemLines = (lines: LogLine[]) => lines.filter((l) => l.systemCode !== undefined);

/**
 * A system warning on the running function's lines (Convex's `SystemWarning`, STUDY-76): a WARN line with its
 * code, after the function's own lines, never cut. Outside a logged function, nothing.
 */
export function logSystemLine(level: LogLevel, message: string, systemCode: string) {
  const e = current.getStore();
  if (!e) return;
  const line: LogLine = { level, messages: [message], isTruncated: false, timestamp: wallClock(), systemCode };
  e.entries.push(line);
  e.owner?.onLine?.(line);
}

const utf8 = new TextEncoder();
const byteLength = (s: string) => utf8.encode(s).length;

/** The longest prefix of `s` that fits in `bytes` UTF-8 bytes, cut on a character boundary. */
function cutToBytes(s: string, bytes: number): string {
  let used = 0;
  let end = 0;
  for (const ch of s) {
    const n = byteLength(ch);
    if (used + n > bytes) break;
    used += n;
    end += ch.length;
  }
  return s.slice(0, end);
}

// Convex's `LogLineStructured::new_developer_log_line`.
/** A line of `messages`, cut at MAX_LOG_LINE_LENGTH bytes. */
export function makeLogLine(level: LogLevel, raw: string[], timestamp = wallClock()): LogLine {
  // Convex reads each message into Rust with a lossy conversion: a lone surrogate becomes U+FFFD (STUDY-135).
  const messages = raw.map(withoutLoneSurrogates);
  const total = messages.reduce((n, m) => n + byteLength(m) + 1, 0) - 1;
  if (total <= MAX_LOG_LINE_LENGTH) return { level, messages, isTruncated: false, timestamp };
  const kept: string[] = [];
  let used = 0;
  for (const m of messages) {
    const room = Math.max(0, MAX_LOG_LINE_LENGTH - used);
    const n = byteLength(m);
    if (n <= room) {
      kept.push(m);
      used += n + 1;
    } else {
      kept.push(cutToBytes(m, room));
      break;
    }
  }
  return { level, messages: kept, isTruncated: true, timestamp };
}

/** A line as clients get it: `[LEVEL] msg1 msg2…`, with the truncation notice (Convex's `to_pretty_string`). */
export const prettyLogLine = (l: LogLine): string =>
  `[${l.level}] ${l.messages.join(" ")}${l.isTruncated ? TRUNCATED_LINE_SUFFIX : ""}`;

/** One line as the client sees it, cut at MAX_LOG_LINE_LENGTH bytes. */
export const formatLogLine = (level: LogLevel, messages: string[]): string =>
  prettyLogLine(makeLogLine(level, messages));

const inNode = (e: Execution) => e.owner?.environment === "node";

/**
 * Each console argument as Convex renders it: in V8, object-inspect (strings quoted, nested objects indented);
 * in a "use node" action, Node's `util.inspect` (npm-packages/node-executor src/executor.ts `consoleMessage`).
 */
const render = (e: Execution, args: unknown[]) =>
  inNode(e)
    ? args.map((a) => nodeInspect(a, { maxStringLength: MAX_LOG_LINE_LENGTH, customInspect: true }))
    : args.map((a) => inspect(a, { maxStringLength: MAX_LOG_LINE_LENGTH, indent: 2, customInspect: true }));

/** The console's own text (a timer's line or warning): as is in V8; an argument like any other in Node. */
const said = (e: Execution, text: string) => (inNode(e) ? render(e, [text]) : [text]);

function emit(execution: Execution, level: LogLevel, messages: string[]) {
  const line = makeLogLine(level, messages);
  const sub = subFunctions.getStore();
  if (sub) line.subFunction = sub;
  execution.entries.push(line);
  stream(execution.owner, line);
}

/** The function's lines each owner has streamed so far, the overflow notice included. */
const streamed = new WeakMap<LogOwner, number>();

/**
 * A function's line to its owner as it is logged (an action's stream out): up to its limit, the last of which is the
 * overflow notice, then none, as Convex's action environment stops sending them (`ActionEnvironment::trace`).
 */
function stream(owner: LogOwner | null, line: LogLine) {
  if (!owner?.onLine) return;
  // A sandbox child's capture (`captureLines`): the host it hands its lines to counts them.
  if (owner.udfType === undefined) return owner.onLine(line);
  const n = streamed.get(owner) ?? 0;
  const max = maxLogLines(owner);
  if (n >= max) return;
  streamed.set(owner, n + 1);
  owner.onLine(n < max - 1 ? line : overflowLine(max, line.timestamp));
}

let installed = false;
/** Replace the console methods (idempotent). `collectLogs` calls it. */
export function installLogCapture() {
  if (installed) return;
  installed = true;
  const c = console as unknown as Record<string, (...args: unknown[]) => void>;
  const levels: [string, LogLevel][] = [
    ["debug", "DEBUG"],
    ["error", "ERROR"],
    ["info", "INFO"],
    ["log", "LOG"],
    ["warn", "WARN"],
  ];
  for (const [method, level] of levels) {
    const original = c[method].bind(console);
    c[method] = (...args: unknown[]) => {
      const e = current.getStore();
      if (e) emit(e, level, render(e, args));
      else original(...args);
    };
  }
  const originalTrace = c.trace.bind(console);
  c.trace = (...args: unknown[]) => {
    const e = current.getStore();
    if (e) {
      // The frames below this wrapper, under the message, as a browser prints them: the app's, mapped to its
      // sources (STUDY-95).
      const frames = mapStack((new Error().stack ?? "").split("\n").slice(2).join("\n"));
      emit(e, "LOG", [...render(e, args), `\n${frames}`]);
    } else originalTrace(...args);
  };
  const label = (l: unknown) => (l === undefined ? "default" : String(l));
  const originalTime = c.time.bind(console);
  c.time = (l?: unknown) => {
    const e = current.getStore();
    if (!e) return originalTime(l as string);
    const name = label(l);
    if (e.timers.has(name)) emit(e, "WARN", said(e, `Timer '${name}' already exists`));
    else e.timers.set(name, wallClock());
  };
  const originalTimeLog = c.timeLog.bind(console);
  c.timeLog = (l?: unknown, ...args: unknown[]) => {
    const e = current.getStore();
    if (!e) return originalTimeLog(l as string, ...args);
    const name = label(l);
    const start = e.timers.get(name);
    if (start === undefined) emit(e, "WARN", said(e, `Timer '${name}' does not exist`));
    else emit(e, "INFO", [...said(e, `${name}: ${wallClock() - start}ms`), ...render(e, args)]);
  };
  const originalTimeEnd = c.timeEnd.bind(console);
  c.timeEnd = (l?: unknown) => {
    const e = current.getStore();
    if (!e) return originalTimeEnd(l as string);
    const name = label(l);
    const start = e.timers.get(name);
    if (start === undefined) emit(e, "WARN", said(e, `Timer '${name}' does not exist`));
    else {
      e.timers.delete(name);
      emit(e, "INFO", said(e, `${name}: ${wallClock() - start}ms`));
    }
  };
}
