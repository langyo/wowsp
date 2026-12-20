import { afterEach, describe, expect, it, vi } from "vitest";

import { DOCS_CACHE_ONLY_KEY, docsCacheOnly } from "./docsCacheMode";

afterEach(() => {
  localStorage.clear();
  vi.unstubAllEnvs();
});

describe("docsCacheOnly", () => {
  it("is off unless the capture rig sets the flag", () => {
    expect(docsCacheOnly()).toBe(false);
  });

  it("turns on for a dev build with the docs-capture flag", () => {
    localStorage.setItem(DOCS_CACHE_ONLY_KEY, "1");
    expect(docsCacheOnly()).toBe(true);
  });

  it("stays off for the rig's --live-stats sentinel and junk values", () => {
    localStorage.setItem(DOCS_CACHE_ONLY_KEY, "0");
    expect(docsCacheOnly()).toBe(false);
    localStorage.setItem(DOCS_CACHE_ONLY_KEY, "yes");
    expect(docsCacheOnly()).toBe(false);
  });

  it("is ignored by production builds even with the flag present", () => {
    vi.stubEnv("DEV", false);
    localStorage.setItem(DOCS_CACHE_ONLY_KEY, "1");
    expect(docsCacheOnly()).toBe(false);
  });
});
