/**
 * Resource-pack store (`stores/cache`) regression tests:
 *
 * - `ensure()` returns a present local pack root directly without touching the
 *   download ledger or flashing a card;
 * - `ensure()` joins an already-running `download()` pass instead of colliding
 *   with `downloads.track("res-pack", ...)`;
 * - a user cancel on `ensure()` rejects with `ResPackCancelledError` so callers
 *   like ShipStage keep the cancel neutral;
 * - calling `ensure({ deferCard: false })` reveals an already-deferred boot
 *   ensure pass immediately.
 */
import { createPinia, setActivePinia } from "pinia";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  resCacheRoot: vi.fn<() => Promise<string | null>>(),
  ensureResPack: vi.fn<() => Promise<string>>(),
  resDownload: vi.fn<(force?: boolean) => Promise<null>>(),
  resCancel: vi.fn<() => Promise<null>>(),
  getResStatus: vi.fn(),
  checkResUpdate: vi.fn(),
  auxCacheOverview: vi.fn(),
  listenDownloadProgress: vi.fn((_handler: unknown) => () => undefined),
  initModelPack: vi.fn(async (_fetch: () => Promise<string>) => undefined),
  initDogtagPack: vi.fn(async (_fetch: () => Promise<string>) => undefined),
}));

vi.mock("@/api", () => ({ api: mocks }));
vi.mock("@/features/holographic/modelLoader", () => ({
  initModelPack: mocks.initModelPack,
}));
vi.mock("@/utils/dogtagAssets", () => ({
  initDogtagPack: mocks.initDogtagPack,
}));

import { initLocaleMessages } from "@/i18n";
import { isResPackCancelledError, useCacheStore } from "@/stores/cache";
import { useDownloadsStore } from "@/stores/downloads";

beforeAll(async () => {
  await initLocaleMessages();
});

beforeEach(() => {
  setActivePinia(createPinia());
  vi.clearAllMocks();
  mocks.resCacheRoot.mockResolvedValue(null);
  mocks.getResStatus.mockResolvedValue({
    present: false,
    treeSha256: null,
    version: null,
    legacyStamp: false,
    sizeBytes: 0,
    downloading: false,
    bundled: false,
  });
  mocks.checkResUpdate.mockResolvedValue({
    latestTreeSha256: null,
    latestVersion: null,
    updateAvailable: false,
    deltaSteps: null,
  });
  mocks.auxCacheOverview.mockResolvedValue([]);
});

describe("useCacheStore.ensure", () => {
  it("returns the local root directly without entering the download ledger when already on disk", async () => {
    mocks.resCacheRoot.mockResolvedValue("C:/cache");
    const cache = useCacheStore();
    const downloads = useDownloadsStore();

    const root = await cache.ensure();
    expect(root).toBe("C:/cache");
    expect(mocks.ensureResPack).not.toHaveBeenCalled();
    expect(downloads.passFor("res-pack")).toBeNull();
    expect(downloads.running).toBe(false);
  });

  it("defers the card during boot ensure and reveals it if an explicit caller joins", async () => {
    let resolveEnsure!: (root: string) => void;
    mocks.ensureResPack.mockImplementation(
      () => new Promise<string>((resolve) => { resolveEnsure = resolve; }),
    );
    const cache = useCacheStore();
    const downloads = useDownloadsStore();

    const bootPromise = cache.ensure();
    await vi.waitFor(() => expect(downloads.busyFor("res-pack")).toBe(true));
    expect(downloads.running).toBe(false);

    // Explicit 3D toggle joins the same pass and promotes the card to visible.
    const explicitPromise = cache.ensure({ deferCard: false });
    expect(mocks.ensureResPack).toHaveBeenCalledTimes(1);
    expect(downloads.running).toBe(true);

    resolveEnsure("C:/cache");
    expect(await Promise.all([bootPromise, explicitPromise])).toEqual(["C:/cache", "C:/cache"]);
    expect(mocks.initDogtagPack).toHaveBeenCalledTimes(1);
  });

  it("rejects with ResPackCancelledError when the user cancels a missing-pack ensure", async () => {
    let rejectEnsure!: (e: Error) => void;
    mocks.ensureResPack.mockImplementation(
      () => new Promise<string>((_resolve, reject) => { rejectEnsure = reject; }),
    );
    const cache = useCacheStore();
    const downloads = useDownloadsStore();

    const promise = cache.ensure({ deferCard: false });
    await vi.waitFor(() => expect(downloads.busyFor("res-pack")).toBe(true));
    await downloads.cancel("res-pack");
    rejectEnsure(new Error("resource pack download cancelled"));

    let caught: unknown;
    try {
      await promise;
    } catch (e) {
      caught = e;
    }
    expect(isResPackCancelledError(caught)).toBe(true);
  });

  it("joins an in-flight download() instead of colliding with downloads.track", async () => {
    let resolveDownload!: () => void;
    mocks.resDownload.mockImplementation(
      () => new Promise<null>((resolve) => { resolveDownload = () => resolve(null); }),
    );
    const cache = useCacheStore();

    const dl = cache.download();
    await Promise.resolve();
    // Pack becomes present when the Settings download completes.
    mocks.resCacheRoot
      .mockResolvedValueOnce(null) // ensure's initial local check
      .mockResolvedValue("C:/cache"); // post-download checks

    const ensured = cache.ensure({ deferCard: false });
    resolveDownload();
    await dl;
    expect(await ensured).toBe("C:/cache");
    expect(mocks.ensureResPack).not.toHaveBeenCalled();
  });
});
