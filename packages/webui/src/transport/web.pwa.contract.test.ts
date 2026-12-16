// Browser-mode (hosted PWA / dev harness) transport contract (2026-12-16).
//
// The 2026-12-15 phone simulation of the PRODUCTION build against the
// mock backend surfaced ~20 commands with no mock route as red error
// toasts: `/api/<cmd>` answered 404 and the plain RpcError rode the
// global unhandledrejection handler into reportUiError. On a hosted PWA
// that is EVERY desktop-only command — the normal state of the platform,
// not a failure. The 404 is now classified as HostUnsupportedError and
// swallowed at the global handler; these pins keep the classification.
import { describe, expect, it, vi } from "vitest";

import { HostUnsupportedError, RpcError } from "./types";
import { WebTransport } from "./web";

describe("WebTransport: 404 is the host, not a failure", () => {
  it("classifies a 404 as HostUnsupportedError (an RpcError subclass)", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response('{"detail":"Not Found"}', { status: 404 })));
    try {
      await new WebTransport().invoke("some_desktop_only_command", {});
      throw new Error("expected a rejection");
    } catch (e) {
      expect(e).toBeInstanceOf(HostUnsupportedError);
      expect(e).toBeInstanceOf(RpcError);
      expect((e as HostUnsupportedError).hostUnsupported).toBe(true);
      expect((e as HostUnsupportedError).cmd).toBe("some_desktop_only_command");
    }
  });

  it("keeps every other HTTP status a plain RpcError", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("boom", { status: 500 })));
    await expect(new WebTransport().invoke("list_replays", {})).rejects.toBeInstanceOf(RpcError);
    await expect(new WebTransport().invoke("list_replays", {})).rejects.not.toBeInstanceOf(HostUnsupportedError);
  });

  it("classifies a 200 HTML body (the hosted SPA fallback) the same way", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(
      new Response("<!doctype html><html>…shell…</html>", {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      }),
    ));
    await expect(new WebTransport().invoke("some_desktop_only_command", {})).rejects.toBeInstanceOf(HostUnsupportedError);
  });

  it("a 200 with a genuinely malformed JSON API body stays a plain RpcError", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(
      new Response("{not json", { status: 200, headers: { "content-type": "application/json" } }),
    ));
    const rejection = await new WebTransport().invoke("list_replays", {}).catch((e: unknown) => e);
    expect(rejection).toBeInstanceOf(RpcError);
    expect(rejection).not.toBeInstanceOf(HostUnsupportedError);
  });

  it("the global handler source swallows the classified error", async () => {
    // process.cwd() is the package root under vitest; import.meta.url is
    // not a file: URL under the happy-dom environment.
    const main = readFileSync(join(process.cwd(), "src", "main.ts"), "utf-8");
    expect(main).toContain("reason instanceof HostUnsupportedError");
    // The swallow must come BEFORE the reportUiError call, or the toast
    // still fires.
    expect(main.indexOf("reason instanceof HostUnsupportedError")).toBeLessThan(main.lastIndexOf("reportUiError(error.message"));
  });
});

import { readFileSync } from "node:fs";
import { join } from "node:path";