/**
 * Tests for the backend refusal catalog and the ipcErrorText display
 * helper. The helpers back the key-or-raw error contract: only the known
 * backend refusal sentences may become localized message keys, every
 * other error must stay verbatim — an honest English sentence is better
 * than a wrong localized one.
 */
import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  t: vi.fn((key: string) => `L:${key}`),
}));

vi.mock("@/i18n", () => ({ t: mocks.t }));

import {
  guardRefusalKey,
  guardRefusalMatch,
  ipcErrorMessage,
  ipcErrorText,
} from "./refusalKey";

describe("guardRefusalKey", () => {
  it("maps the safe-mode guard sentence", () => {
    expect(
      guardRefusalKey(
        "safe mode is active — turn mods back on before installing, uninstalling or toggling them",
      ),
    ).toBe("resources.safeModeBlock");
  });

  it("maps the running-client guard sentence", () => {
    expect(
      guardRefusalKey(
        "World of Warships is running from D:/Korabli (pid 7) — close that client before installing",
      ),
    ).toBe("resources.gameRunningBlock");
  });

  it("matches a capitalized variant of the guard sentences", () => {
    expect(guardRefusalKey("Safe mode is active — nothing to do")).toBe(
      "resources.safeModeBlock",
    );
    expect(guardRefusalKey("The game client is running from E:/Games")).toBe(
      "resources.gameRunningBlock",
    );
  });

  it("maps the mod-hub root and catalog guards", () => {
    expect(
      guardRefusalKey(
        "unknown game install root: V:/Games — pick an install the app detected or set as the active install",
      ),
    ).toBe("resources.unknownGameRoot");
    expect(
      guardRefusalKey(
        "wws-mod has been delisted from the catalog — its discussion thread is closed",
      ),
    ).toBe("resources.modDelisted");
    expect(
      guardRefusalKey("catalog payload not staged yet — download the preview first"),
    ).toBe("resources.previewNotStaged");
    expect(
      guardRefusalKey(
        "catalog payload was staged for another scheme — download the preview again",
      ),
    ).toBe("resources.previewStale");
    expect(guardRefusalKey("illegal path segment `..`")).toBe(
      "resources.unsafeArchivePath",
    );
  });

  it("maps all three archive-cap guards onto one honest refusal", () => {
    for (const sentence of [
      "archive carries too many entries (100)",
      "C:/cache/big.pyc exceeds the per-file extraction cap",
      "archive exceeds the total extraction cap",
    ]) {
      expect(guardRefusalKey(sentence)).toBe("resources.archiveTooBig");
    }
  });

  it("maps the replay-sharing guards", () => {
    expect(guardRefusalKey("set your sharing identity first")).toBe(
      "sharing.refusals.identityMissing",
    );
    expect(guardRefusalKey("record the sharing consent first")).toBe(
      "sharing.refusals.consentMissing",
    );
    expect(guardRefusalKey("nothing selected to share")).toBe(
      "sharing.refusals.nothingSelected",
    );
    expect(
      guardRefusalKey(
        "nothing to share — every selected replay is already known or unwanted",
      ),
    ).toBe("sharing.refusals.nothingNew");
    expect(guardRefusalKey("a share run is already in flight")).toBe(
      "sharing.refusals.runInFlight",
    );
    expect(guardRefusalKey("share run cancelled")).toBe(
      "sharing.refusals.runCancelled",
    );
    expect(
      guardRefusalKey("collection rules require a newer app version ({min})"),
    ).toBe("sharing.refusals.needsNewerApp");
    expect(guardRefusalKey("relay is busy — retry after 30s")).toBe(
      "sharing.refusals.relayBusy",
    );
    expect(guardRefusalKey("relay rejected the upload: bad payload")).toBe(
      "sharing.refusals.relayRejected",
    );
    expect(guardRefusalKey("every share member was rejected by the relay")).toBe(
      "sharing.refusals.membersRejected",
    );
  });

  it("maps the update, duplicate-install and chat-translate guards", () => {
    expect(
      guardRefusalKey("no newer release to install (latest v1.2.3, running v1.2.2)"),
    ).toBe("settings.updatesNoNewer");
    expect(guardRefusalKey("no update source reachable")).toBe(
      "settings.updatesNoSource",
    );
    expect(
      guardRefusalKey(
        "cannot verify the update (relay: x; GitHub: y); download it manually from GitHub Releases",
      ),
    ).toBe("settings.updatesVerifyFailed");
    expect(
      guardRefusalKey("the running copy is not an installed build — nothing to clean"),
    ).toBe("settings.dupNotInstalled");
    expect(
      guardRefusalKey("no API key configured - save one in Settings -> Chat translation"),
    ).toBe("settings.chatTranslate.noApiKey");
  });

  it("maps the replay-file guard", () => {
    expect(guardRefusalKey("not a replay file: D:/clips/clip.mp4")).toBe(
      "replay.notAReplayFile",
    );
  });

  it("keeps the mapping narrow: unrelated errors stay raw (null)", () => {
    expect(guardRefusalKey("res_mods is locked by the game")).toBeNull();
    expect(guardRefusalKey("failed to rename res_mods")).toBeNull();
    expect(guardRefusalKey("safe mode is already active")).toBeNull();
    // Deliberate: cancellation has dedicated UX and the updater matches
    // this exact text internally — it must never become a key.
    expect(guardRefusalKey("update cancelled")).toBeNull();
    // Operational failures keep their diagnostic raw text.
    expect(guardRefusalKey("vortex ships: HTTP 503")).toBeNull();
    expect(guardRefusalKey("C:/cache/part: HTTP 416 at offset 8")).toBeNull();
    expect(guardRefusalKey("")).toBeNull();
  });

  it("maps the gateway guards (suffix diagnostics stay after the needle)", () => {
    expect(
      guardRefusalKey("gateway unreachable or health document invalid"),
    ).toBe("gateway.unreachable");
    expect(
      guardRefusalKey("gateway unreachable or health document invalid (session POST: timeout)"),
    ).toBe("gateway.unreachable");
    expect(
      guardRefusalKey("gateway speaks an unsupported gateway protocol"),
    ).toBe("gateway.unsupportedProtocol");
    expect(guardRefusalKey("gateway requires a newer app version")).toBe(
      "gateway.tooOld",
    );
    expect(guardRefusalKey("gateway captcha verification failed")).toBe(
      "gateway.captchaFailed",
    );
    expect(guardRefusalKey("gateway password rejected")).toBe(
      "gateway.passwordRejected",
    );
    expect(
      guardRefusalKey(
        "self-host needs the wowsp repo checkout — pick the repository path in the wizard",
      ),
    ).toBe("gateway.selfhostRepoMissing");
  });

  it("maps the crash-analysis and stamp guards", () => {
    expect(guardRefusalKey("no crash history yet")).toBe("crash.errors.noHistory");
    expect(guardRefusalKey("crash record 12 not found")).toBe(
      "crash.errors.recordNotFound",
    );
    expect(guardRefusalKey("no numeric bin/<version> under D:/Game\\bin")).toBe(
      "crash.errors.noBinVersion",
    );
    expect(
      guardRefusalKey(
        "no known game install to restart — detect an install first",
      ),
    ).toBe("crash.errors.noInstallToRestart");
    expect(guardRefusalKey("stamp is not a regular file: D:/x.png")).toBe(
      "crash.errors.stampNotFile",
    );
    expect(guardRefusalKey("stamp image is empty")).toBe("crash.errors.stampEmpty");
    expect(guardRefusalKey("unsupported stamp image type: .bmp")).toBe(
      "crash.errors.stampUnsupported",
    );
  });

  it("maps the download-hub worker loss onto the retryable refusal", () => {
    expect(guardRefusalKey("download hub worker is gone")).toBe(
      "settings.downloadWorkerLost",
    );
    expect(
      guardRefusalKey("download job was dropped by the hub worker"),
    ).toBe("settings.downloadWorkerLost");
  });

  it("maps the resource-pack cache corruption guards", () => {
    expect(
      guardRefusalKey("invalid resource cache directory: C:/cache/res"),
    ).toBe("settings.resCacheInvalid");
    expect(guardRefusalKey("invalid resource cache version file")).toBe(
      "settings.resCacheInvalid",
    );
  });
});

describe("ipcErrorMessage", () => {
  it("unwraps Error messages and stringifies anything else", () => {
    expect(ipcErrorMessage(new Error("boom"))).toBe("boom");
    expect(ipcErrorMessage("raw")).toBe("raw");
    expect(ipcErrorMessage(42)).toBe("42");
    expect(ipcErrorMessage({})).toBe("[object Object]");
  });
});

describe("ipcErrorText", () => {
  it("localizes a known refusal through t()", () => {
    expect(
      ipcErrorText(
        new Error(
          "World of Warships is running from V:/Steam/steamapps (pid 27800) — close that client before installing, uninstalling or toggling mods",
        ),
      ),
    ).toBe("L:resources.gameRunningBlock");
    expect(mocks.t).toHaveBeenCalledWith("resources.gameRunningBlock");
  });

  it("keeps an unknown failure raw", () => {
    const raw = "create C:/cache/tmp: access denied";
    expect(ipcErrorText(new Error(raw))).toBe(raw);
    expect(mocks.t).not.toHaveBeenCalled();
  });

  it("stringifies non-Error rejections raw", () => {
    expect(ipcErrorText("flat string")).toBe("flat string");
    expect(ipcErrorText(7)).toBe("7");
  });

  it("carries the sentence's number into the t() params", () => {
    ipcErrorText(new Error("gateway rate limited, retry after 30s"));
    expect(mocks.t).toHaveBeenCalledWith("gateway.rateLimited", {
      seconds: "30",
    });
    ipcErrorText(new Error("stamp image is 90000 bytes (max 65536)"));
    expect(mocks.t).toHaveBeenCalledWith("crash.errors.stampTooLarge", {
      size: "90000",
      max: "65536",
    });
  });

  it("never resolves a parameterized refusal to a bare key", () => {
    // guardRefusalKey is the stores' API — a placeholder without its
    // number would render literally, so the regex table stays invisible
    // to it.
    expect(guardRefusalKey("gateway rate limited, retry after 30s")).toBeNull();
    expect(guardRefusalKey("stamp image is 90000 bytes (max 65536)")).toBeNull();
    expect(guardRefusalMatch("gateway rate limited, retry after 30s")).toEqual({
      key: "gateway.rateLimited",
      params: { seconds: "30" },
    });
  });
});
