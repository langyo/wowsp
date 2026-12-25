/** The browser transport's fast-fail for a backend-less dev session:
 *  `just dev webui` has nothing behind the /api proxy, so RPCs must fail
 *  with one message instead of fetching (Vite logged an ECONNREFUSED stack
 *  per call on startup — 2026-11-07 report). */
import { afterEach, describe, expect, it, vi } from "vitest";

import { RPC } from "@/rpc";
import { RpcError } from "./types";
import { WebTransport, noBackendDevSession } from "./web";
import { mockImportedListing } from "./webMock";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("web mock: match_sharing consent state", () => {
  it("grants current version, keeps acceptedAt across revoke, and treats null as null not 0", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const transport = new WebTransport();
    const off = await transport.invoke<Record<string, unknown>>("match_sharing_get");
    expect(off).toMatchObject({ consentVersion: null, acceptedAt: null, enabled: false, currentVersion: 1 });
    const on = await transport.invoke<Record<string, unknown>>("match_sharing_set_consent", { version: 1 });
    expect(on).toMatchObject({ consentVersion: 1, enabled: true, revokedAt: null });
    expect(typeof on.acceptedAt).toBe("string");
    const revoked = await transport.invoke<Record<string, unknown>>("match_sharing_set_consent", { version: null });
    expect(revoked.consentVersion).toBeNull();
    expect(revoked.enabled).toBe(false);
    expect(revoked.acceptedAt).toBe(on.acceptedAt);
    expect(typeof revoked.revokedAt).toBe("string");
    const reread = await transport.invoke<Record<string, unknown>>("match_sharing_get");
    expect(reread).toEqual(revoked);
    // A non-current version is stored verbatim but stays disabled.
    const stale = await transport.invoke<Record<string, unknown>>("match_sharing_set_consent", { version: 0 });
    expect(stale).toMatchObject({ consentVersion: 0, enabled: false });
    expect(fetchSpy).not.toHaveBeenCalled();
    // restore quiet default state for other tests
    await transport.invoke("match_sharing_set_consent", { version: null });
  });
});

describe("web transport dev-session gate", () => {
  it("fails fast without fetching when the session has no backend", async () => {
    vi.stubGlobal("__WOWSP_NO_BACKEND__", true);
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    expect(noBackendDevSession()).toBe(true);
    const transport = new WebTransport();
    await expect(transport.invoke("is_portable")).rejects.toBeInstanceOf(
      RpcError,
    );
    await expect(transport.invoke("is_portable")).rejects.toThrow(
      /just dev mock/,
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("fetches the mock backend normally when the flag is absent", async () => {
    expect(noBackendDevSession()).toBe(false);
    const fetchSpy = vi.fn(async () => ({
      ok: true,
      json: async () => 7,
    }));
    vi.stubGlobal("fetch", fetchSpy);
    const transport = new WebTransport();
    await expect(transport.invoke("is_portable")).resolves.toBe(7);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});

describe("web mock: replay outcomes", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("serves resolve_replay_outcomes client-side — no fetch — with a deterministic verdict per path and nothing pending", async () => {
    vi.useFakeTimers();
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const transport = new WebTransport();
    const paths = [
      "/mockdata/replays/20260101_120000.wowsreplay",
      "/mockdata/replays/20260102_120000.wowsreplay",
      "fixtures/sample.korablireplay",
    ];
    const ask = async (budget?: number) => {
      const call = transport.invoke<{
        resolved: { path: string; outcome: { result: string; reason: string | null } }[];
        pending: string[];
      }>(RPC.resolve_replay_outcomes, { paths, budget });
      await vi.advanceTimersByTimeAsync(500);
      return call;
    };
    const reply = await ask(24);
    expect(fetchSpy).not.toHaveBeenCalled();
    // A cache-only mock: every path resolves and nothing is left pending.
    expect(reply.pending).toEqual([]);
    expect(reply.resolved.map((r) => r.path)).toEqual(paths);
    for (const r of reply.resolved) {
      expect(["win", "loss", "draw", "truncated", "unknown"]).toContain(r.outcome.result);
    }
    // Deterministic: the same path keeps its verdict across calls.
    expect(await ask()).toEqual(reply);
  });

  it("lists session-imported files with an unknown outcome for the resolver to fill in", () => {
    vi.useFakeTimers();
    const transport = new WebTransport();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, json: async () => [] })),
    );
    return transport
      .invoke<Record<string, unknown>[]>("import_replay_file", {
        name: "20260103_120000.wowsreplay",
        bytes: [1, 2, 3],
      })
      .then(() => transport.invoke<Record<string, unknown>[]>("list_replays_meta", { all: true }))
      .then((rows) => {
        expect(rows).toHaveLength(1);
        expect(rows[0].path).toBe("/mockdata/replays/20260103_120000.wowsreplay");
        expect(rows[0].outcome).toBeNull();
        expect(mockImportedListing()[0].outcome).toBeNull();
      });
  });
});