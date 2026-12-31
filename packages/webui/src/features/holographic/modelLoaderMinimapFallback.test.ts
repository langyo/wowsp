/**
 * The minimap art's TWO-STAGE URL chain — pack cache first, bundled
 * same-origin copy second. In plain vitest the chain degenerates (DEV
 * stays true) to a single same-origin URL, so the stage chain never
 * engages: this suite fakes the Tauri asset protocol, stubs
 * DEV=false (the vitest spell — a MODE-only stub does not flip it) and
 * replaces `Image`
 * with a recorder that fails EVERY src, then pins the src SEQUENCE —
 * the pack URL first, the bundled copy second, per extension. Deleting
 * the bundled fallback (the pack-lags-repo black-card regression)
 * collapses the sequence.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { initModelPack, loadMapMinimapImage } from "./modelLoader";

class RecordingImage {
  static srcs: string[] = [];
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  crossOrigin = "";
  private _src = "";
  get src(): string {
    return this._src;
  }
  set src(v: string) {
    this._src = v;
    RecordingImage.srcs.push(v);
    // Every candidate fails — the chain must walk to the next stage.
    queueMicrotask(() => this.onerror?.());
  }
}

describe("minimap art two-stage URLs", () => {
  beforeEach(async () => {
    RecordingImage.srcs = [];
    vi.stubGlobal("Image", RecordingImage);
    // PROD semantics: the pack wiring only engages outside DEV. Vitest
    // 5.1.2's MODE stub does NOT flip import.meta.env.DEV — stub DEV
    // itself (the docsCacheMode/analytics tests use the same spell).
    vi.stubEnv("MODE", "production");
    vi.stubEnv("PROD", true);
    vi.stubEnv("DEV", false);
    // Fake the shell's asset protocol (the real convertFileSrc reads it).
    window.__TAURI_INTERNALS__ = {
      convertFileSrc: (p: string) => `http://asset.localhost/${encodeURIComponent(p)}`,
    };
    await initModelPack(async () => "C:/cache-root");
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("walks pack URL first and the bundled copy second, per extension", async () => {
    const art = await loadMapMinimapImage("spaces/01_solomon_islands");
    expect(art).toBeNull(); // every candidate failed (the fixture always errs)
    const srcs = RecordingImage.srcs;
    expect(srcs.length).toBe(4); // 2 stages x 2 extensions
    // Stage 1: the pack cache URL (convertFileSrc over the cache root).
    expect(decodeURIComponent(srcs[0]!)).toContain(
      "C:/cache-root/models/maps/minimaps/01_solomon_islands.webp",
    );
    // Stage 2: the bundled same-origin copy for the SAME extension,
    // before the cross-extension retry starts (.png candidates last).
    expect(srcs[1]!).toBe("/models/maps/minimaps/01_solomon_islands.webp");
    expect(decodeURIComponent(srcs[2]!)).toContain("01_solomon_islands.png");
    expect(srcs[3]!).toBe("/models/maps/minimaps/01_solomon_islands.png");
  });
});
