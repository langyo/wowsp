/**
 * The page-chrome polling lanes: a mechanical census of the hikari
 * `useAutoRefresh` registrations and their gates. Three things are pinned
 * here, each with the mutant that must turn it red:
 *
 *  1. MUT:lane-row-lost / MUT:table-row-drift — every `useAutoRefresh`
 *     registration in `src` has exactly one row in `POLLING_LANES`, and that
 *     row's interval / visibility / operation gate / loading gate / error
 *     hook matches what the source actually declares. The row set is DERIVED
 *     from the tree (not from the table), so a page that gains or loses a
 *     lane has to update the table in the same commit.
 *  2. MUT:settings-polls — the settings/editor surfaces whose data IS the
 *     operator's draft never register a lane.
 *  3. MUT:no-local-polling-hook — nothing in the tree hand-rolls polling
 *     (the retired local stand-in must not come back beside hikari's hook).
 */
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import {
  HAND_ROLLED_POLLERS,
  NON_POLLING_SURFACES,
  POLLING_CALLBACKS,
  POLLING_LANES,
  type PollingLaneRow,
} from "./pollingMigrationTable";

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, "..", "..");

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(ts|tsx)$/.test(entry)) out.push(full);
  }
  return out;
}

/** Forward-slash form of a walked path. The table and every pinned path in
 *  it are GIT paths (forward slashes by definition), while `relative` speaks
 *  the host separator — backslashes on Windows, where this suite otherwise
 *  failed all five mutants at once: the table file itself slipped past its
 *  own forward-slash exclusion and read as a seventh unregistered lane,
 *  every row lookup missed its file, the three exemptions turned offenders
 *  and a non-polling surface "disappeared". Normalize AT THE SOURCE, so no
 *  comparison downstream can drift apart again. */
const relPosix = (f: string): string => relative(SRC, f).replaceAll("\\", "/");

const SOURCES = walk(SRC)
  .filter((f) => !/\.test\.(ts|tsx)$/.test(f))
  .map((f) => ({ path: relPosix(f), text: readFileSync(f, "utf-8") }));

/** Where a `useAutoRefresh(` call's arguments start / end. A file may hold
 *  more than one (SharingSection holds two), so every occurrence is read. */
function callSpans(src: string): Array<{ open: number; close: number }> {
  const spans: Array<{ open: number; close: number }> = [];
  let from = 0;
  for (;;) {
    const found = CALL_RE.exec(src.slice(from));
    const at = found ? from + found.index : -1;
    if (at < 0) return spans;
    const open = src.indexOf("(", at);
    let depth = 0;
    for (let i = open; i < src.length; i += 1) {
      const c = src[i];
      if (c === "(") depth += 1;
      else if (c === ")") {
        depth -= 1;
        if (depth === 0) {
          spans.push({ open, close: i });
          from = i + 1;
          break;
        }
      }
    }
    if (from <= open) return spans; // unbalanced: unreadable source
  }
}

/** The lanes a file registers, as the source declares them. */
function lanesOf(src: string): Array<{
  callback: string;
  interval: string;
  visible: string | null;
  loading: boolean;
  error: boolean;
}> {
  return callSpans(src).map(({ open, close }) => {
    const inner = src.slice(open + 1, close);
    // First top-level argument = the callback.
    let depth = 0;
    let split = inner.length;
    for (let i = 0; i < inner.length; i += 1) {
      const c = inner[i];
      if (c === "(" || c === "[" || c === "{") depth += 1;
      else if (c === ")" || c === "]" || c === "}") depth -= 1;
      else if (c === "," && depth === 0) {
        split = i;
        break;
      }
    }
    const callback = inner.slice(0, split).trim().replace(/\s+/g, " ");
    const options = inner.slice(split + 1);
    const interval = /intervalMs:\s*(\w+)/.exec(options)?.[1] ?? "none";
    const visibleMatch = /visible:\s*([^,\n]+)/.exec(options);
    return {
      callback,
      interval,
      visible: visibleMatch ? visibleMatch[1]!.trim() : null,
      // The shorthand form (`loading,`) is what three of the four lanes use;
      // the long form (`loading: () => …`) is the resources view's.
      loading: /(?:^|[,{\s])loading\b/.test(options),
      error: /\berror:/.test(options),
    };
  });
}

// The TABLE module names the hook in prose, so a bare substring scan would
// read its own documentation as a registration: match the CALL only.
const CALL_RE = /\buseAutoRefresh\s*\(/;
const LANE_SOURCES = SOURCES.filter(
  (s) => s.path !== "features/pageChrome/pollingMigrationTable.ts" && CALL_RE.test(s.text),
);

/** Which settings pane a `visible` ref is computed from, read off the file. */
function visibilityOf(file: string, src: string, visibleExpr: string | null): PollingLaneRow["visible"] {
  if (visibleExpr === null) return "always";
  // The resources page passes an ARROW (the three-way busy predicate); an
  // arrow is the operation gate, never a settings pane ref.
  if (/^\(?\s*\)?\s*=>/.test(visibleExpr)) return "operation";
  // The gated lanes bind a computed over the settings store's section; read
  // the compared section NAME from that computed's definition.
  const name = visibleExpr.replace(/^[A-Za-z_$][\w$]*$/, (v) => v);
  const decl = new RegExp(
    `(?:const|let)\\s+${name.replace(/\$/g, "\\$")}\\s*=\\s*computed\\(\\s*\\(\\)\\s*=>\\s*settingsUi\\w*\\.section\\s*===\\s*"([^"]+)"`,
  ).exec(src);
  if (decl) return `settings:${decl[1]}` as PollingLaneRow["visible"];
  throw new Error(`${file}: unreadable visible source ${visibleExpr}`);
}

describe("page-chrome polling lanes", () => {
  it("MUT:lane-row-lost — every registration has exactly one table row", () => {
    // DERIVED, not listed: the set of (file, per-file lane ordinal) the tree
    // actually registers. A lane added anywhere in `src` without a row here
    // fails; a row whose lane no longer exists fails too.
    const derived: string[] = [];
    for (const { path, text } of LANE_SOURCES) {
      const lanes = lanesOf(text);
      lanes.forEach((_, i) => derived.push(`${path}#${i}`));
    }
    const listed: string[] = [];
    const seen = new Map<string, number>();
    for (const row of POLLING_LANES) {
      const ordinal = seen.get(row.file) ?? 0;
      seen.set(row.file, ordinal + 1);
      listed.push(`${row.file}#${ordinal}`);
    }
    expect(derived.sort()).toEqual(listed.sort());
  });

  it("MUT:table-row-drift — every row matches what its source declares", () => {
    const failures: string[] = [];
    for (const row of POLLING_LANES) {
      const src = SOURCES.find((s) => s.path === row.file)?.text;
      if (src === undefined) {
        failures.push(`${row.file}: file not found`);
        continue;
      }
      const siblings = POLLING_LANES.filter((r) => r.file === row.file);
      const ordinal = siblings.indexOf(row);
      const lane = lanesOf(src)[ordinal];
      if (!lane) {
        failures.push(`${row.file}#${ordinal}: no registration at that position`);
        continue;
      }
      const where = `${row.file}#${ordinal}`;
      if (lane.interval !== row.interval) {
        failures.push(`${where}: interval ${lane.interval} != ${row.interval}`);
      }
      if (lane.loading !== row.loading) {
        failures.push(`${where}: loading ${lane.loading} != ${row.loading}`);
      }
      if (lane.error !== row.error) {
        failures.push(`${where}: error ${lane.error} != ${row.error}`);
      }
      let visible: PollingLaneRow["visible"];
      try {
        visible = visibilityOf(row.file, src, lane.visible);
      } catch (e) {
        failures.push(String(e));
        continue;
      }
      if (visible !== row.visible) {
        failures.push(`${where}: visible ${visible} != ${row.visible}`);
      }
      // The operation gate is the resources view's three-way busy predicate;
      // a row that claims one must really declare `visible`.
      if (row.operationGate && lane.visible === null) {
        failures.push(`${where}: claims an operation gate but declares no visible source`);
      }
      if (row.label && !src.includes(`t("${row.label}")`)) {
        failures.push(`${where}: label t("${row.label}") is not what the lane passes`);
      }
      const expectedCallback = POLLING_CALLBACKS[`${row.file}#${ordinal}`];
      if (expectedCallback !== undefined && lane.callback !== expectedCallback) {
        failures.push(`${where}: callback ${lane.callback} != ${expectedCallback}`);
      }
    }
    expect(failures).toEqual([]);
  });

  it("MUT:timer-lane — the lanes' polling never disappears (no bare settings lane)", () => {
    // A settings section is gated, never silent: a lane with no period would
    // be a settings page quietly re-reading itself on every tick.
    for (const { path, text } of LANE_SOURCES) {
      for (const lane of lanesOf(text)) {
        expect(lane.interval, `${path} registers a paced lane`).toBe("PAGE_POLL_INTERVAL_MS");
      }
    }
  });

  it("MUT:settings-polls — draft-owning settings surfaces never poll", () => {
    for (const rel of NON_POLLING_SURFACES) {
      const file = SOURCES.find((s) => s.path === rel);
      expect(file, `${rel} exists`).toBeTruthy();
      expect(file!.text, `${rel} must not poll`).not.toContain("useAutoRefresh");
    }
  });

  it("MUT:no-local-polling-hook — no page hand-rolls visibility polling", () => {
    // The retired stand-in's shape: a local composable that schedules a
    // callback on visibility. A page that reintroduces it would bypass the
    // freshness store, so its lane would never register with hikari's
    // polling lanes.
    //
    // The other half is the plain `setInterval` poll: a page that keeps its
    // list current through a raw interval registers no lane either, so its
    // failure never reaches a lane. The few NON-page pollers are named in
    // `HAND_ROLLED_POLLERS` with their reason — anything else polling a
    // `refresh` off an interval goes red.
    const offenders = SOURCES.filter((s) => {
      if (s.path === "features/pageChrome/pollingMigrationTable.ts") return false;
      // The retired hook's NAME is banned everywhere, exemptions included:
      // reintroducing a local polling composable is the regression this test
      // exists for (MUT:no-local-polling-hook), and an exemption must not
      // also exempt it.
      if (
        /\buseVisiblePolling\s*\(/.test(s.text) ||
        /from\s+["'][^"']*useVisiblePolling["']/.test(s.text)
      ) {
        return true;
      }
      if (HAND_ROLLED_POLLERS[s.path] !== undefined) return false;
      // A raw interval that calls a refresh: a page keeping its list current
      // this way registers no lane, so its failure never reaches a lane.
      return /\bsetInterval\s*\(\s*\(?\s*\)\s*=>\s*[^;]*refresh/i.test(s.text);
    }).map((s) => s.path);
    expect(offenders).toEqual([]);
    // Every exemption is a real file (a stale entry must not silently widen
    // the door for a future poller).
    for (const path of Object.keys(HAND_ROLLED_POLLERS)) {
      expect(SOURCES.some((s) => s.path === path), `${path} exists`).toBe(true);
    }
  });
});
