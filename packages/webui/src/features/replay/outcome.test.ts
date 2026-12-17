/** The replay list's outcome badge mappers — tone, label key, tooltip key —
 *  plus a fence against the locale files: every key the mappers can produce
 *  must resolve to a message in EVERY locale, so a new verdict or reason
 *  can never render a raw key. */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import type { ReplayMetaLite, ReplayOutcome, ReplayOutcomeReason } from "@/api";
import {
  isReplayContainerPath,
  outcomeHintKey,
  outcomeLabelKey,
  outcomeTone,
  pendingOutcomePaths,
  sameOutcome,
} from "./outcome";

const o = (
  result: ReplayOutcome["result"],
  reason: ReplayOutcome["reason"] = null,
): ReplayOutcome => ({ result, reason });

const RESULTS: ReplayOutcome["result"][] = ["win", "loss", "draw", "truncated", "unknown"];
const WIN_REASONS: ReplayOutcomeReason[] = ["points", "base", "extermination", "timeout", "missionSuccess"];
const LOSS_REASONS: ReplayOutcomeReason[] = ["points", "base", "extermination", "timeout", "missionFailed"];

describe("outcome badge face", () => {
  it("maps every verdict to its tone and its label key", () => {
    expect(outcomeTone(o("win"))).toBe("success");
    expect(outcomeTone(o("loss"))).toBe("danger");
    expect(outcomeTone(o("draw"))).toBe("info");
    expect(outcomeTone(o("truncated"))).toBe("warning");
    expect(outcomeTone(o("unknown"))).toBe("default");
    for (const result of RESULTS) {
      expect(outcomeLabelKey(o(result))).toBe(`replay.outcome.${result}`);
    }
    // An off-contract verdict never renders a raw key.
    expect(outcomeLabelKey({ result: "victory" as never, reason: null })).toBe(
      "replay.outcome.unknown",
    );
  });

  it("names the how-it-ended hint per result and reason", () => {
    for (const reason of WIN_REASONS) {
      expect(outcomeHintKey(o("win", reason))).toBe(`replay.outcome.hint.win.${reason}`);
    }
    for (const reason of LOSS_REASONS) {
      expect(outcomeHintKey(o("loss", reason))).toBe(`replay.outcome.hint.loss.${reason}`);
    }
    expect(outcomeHintKey(o("win"))).toBe("replay.outcome.hint.win.generic");
    expect(outcomeHintKey(o("loss"))).toBe("replay.outcome.hint.loss.generic");
    expect(outcomeHintKey(o("draw", "timeout"))).toBe("replay.outcome.hint.draw.timeout");
    expect(outcomeHintKey(o("draw"))).toBe("replay.outcome.hint.draw.generic");
    expect(outcomeHintKey(o("truncated"))).toBe("replay.outcome.hint.truncated");
    // A truncated or undecidable recording has no how-it-ended story: the
    // reason is ignored even if the wire carries one.
    expect(outcomeHintKey(o("truncated", "points"))).toBe("replay.outcome.hint.truncated");
    expect(outcomeHintKey(o("unknown"))).toBe("replay.outcome.hint.unknown");
    expect(outcomeHintKey(o("unknown", "base"))).toBe("replay.outcome.hint.unknown");
  });

  it("falls back to the generic hint for a reason this result has no key for", () => {
    expect(outcomeHintKey(o("win", "missionFailed"))).toBe("replay.outcome.hint.win.generic");
    expect(outcomeHintKey(o("loss", "missionSuccess"))).toBe("replay.outcome.hint.loss.generic");
    expect(outcomeHintKey(o("draw", "points"))).toBe("replay.outcome.hint.draw.generic");
  });

  it("every key the mappers can produce resolves to a message in every locale", () => {
    const locales = resolve(
      dirname(fileURLToPath(import.meta.url)),
      "..", "..", "..", "..", "..",
      "res", "i18n", "locales",
    );
    const langs = readdirSync(locales);
    expect(langs.length).toBe(11);
    const keys = [
      ...RESULTS.map((r) => outcomeLabelKey(o(r))),
      ...RESULTS.map((r) => outcomeHintKey(o(r))),
      ...WIN_REASONS.map((reason) => outcomeHintKey(o("win", reason))),
      ...LOSS_REASONS.map((reason) => outcomeHintKey(o("loss", reason))),
      outcomeHintKey(o("draw", "timeout")),
    ];
    const lookup = (node: unknown, key: string): unknown =>
      key.split(".").reduce<unknown>((cur, part) => {
        if (cur === null || typeof cur !== "object") return undefined;
        return (cur as Record<string, unknown>)[part.replace(/^replay\./, "")];
      }, node);
    for (const lang of langs) {
      const messages = JSON.parse(readFileSync(join(locales, lang, "replay.json"), "utf8"));
      for (const key of keys) {
        // The file is the `replay` namespace itself: drop the prefix.
        const value = lookup(messages, key.slice("replay.".length));
        expect(value, `${lang}:${key}`).toBeTypeOf("string");
        expect(String(value).trim(), `${lang}:${key}`).not.toBe("");
      }
    }
  });
});

describe("outcome row helpers", () => {
  it("sameOutcome compares the verdict AND the reason", () => {
    expect(sameOutcome(o("win", "points"), o("win", "points"))).toBe(true);
    expect(sameOutcome(o("win", "points"), o("win", "base"))).toBe(false);
    expect(sameOutcome(o("win"), o("draw"))).toBe(false);
    expect(sameOutcome(null, o("win"))).toBe(false);
    expect(sameOutcome(o("win"), null)).toBe(false);
    expect(sameOutcome(undefined, null)).toBe(false);
  });

  it("pendingOutcomePaths keeps undecided rows with a usable path, in order", () => {
    const row = (path: string, outcome?: ReplayOutcome | null): ReplayMetaLite => ({
      path,
      playerCount: 1,
      outcome,
    });
    expect(
      pendingOutcomePaths([
        row("a.wowsreplay"),
        row("b.wowsreplay", o("win")),
        row(""),
        row(undefined as unknown as string), // ts-escape-ok: test double — a row whose path is missing
        row("c.wowsreplay", null),
        // A picked file renamed away from its container extension is never asked for.
        row("replay.txt"),
        row("D:\\picks\\battle.wowsreplay.bak"),
        row("C:\\MockGames\\x.KORABLIREPLAY"),
      ]),
    ).toEqual(["a.wowsreplay", "c.wowsreplay", "C:\\MockGames\\x.KORABLIREPLAY"]);
    expect(pendingOutcomePaths([])).toEqual([]);
  });

  it("isReplayContainerPath accepts both clients' containers, case-insensitively, and nothing else", () => {
    for (const p of [
      "20260101_120000.wowsreplay",
      "D:\\Games\\replays\\2026.01.01_12.00.00.wowsreplay",
      "/mockdata/replays/temp.korablireplay",
      "fixtures/sample.KorabliReplay",
    ]) {
      expect(isReplayContainerPath(p), p).toBe(true);
    }
    for (const p of [
      "replay.txt",
      "battle.wowsreplay.bak",
      "temp.wowsreplay.tmp",
      "wowsreplay",
      "",
      null,
      undefined,
      42,
    ]) {
      expect(isReplayContainerPath(p), String(p)).toBe(false);
    }
  });
});
