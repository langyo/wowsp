/** Desktop boot-time gateway resume: a persisted mobile-service toggle
 *  is process-local at the socket level, so the main window must start
 *  the publisher once at boot (and never fight a live task or the user's
 *  own toggle). The api module is mocked; the store event handlers are
 *  hand-driven.
 *  comment-gate-ok: the header names no mutation-verifiable behaviour; the tests below pin the gate. */
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { defineComponent } from "vue";

const mocks = vi.hoisted(() => ({
  getConfig: vi.fn(),
  getSessionState: vi.fn(),
  publishStart: vi.fn(),
  publishStatus: vi.fn(),
}));

vi.mock("@/api", () => ({
  api: {
    gatewayGetConfig: mocks.getConfig,
    gatewayPublishStart: mocks.publishStart,
    gatewayPublishStatus: mocks.publishStatus,
    gatewaySetConfig: vi.fn(),
    gatewayGetHealth: vi.fn(),
    gatewayPublishStop: vi.fn(),
    gatewaySubscribeStart: vi.fn(),
    gatewaySubscribeStop: vi.fn(),
    getSessionState: mocks.getSessionState,
    listenGatewayState: () => Promise.resolve(() => undefined),
    listenGatewayBattle: () => Promise.resolve(() => undefined),
    listenGatewaySelfhost: () => Promise.resolve(() => undefined),
  },
  GATEWAY_OFFICIAL_ROOT: "https://wowsp.langyo.xyz/gateway/",
  GATEWAY_ROUTE_RE: /^r:[a-z]{2,5}:[0-9]+$/,
}));

import { useGatewayStore } from "@/stores/gateway";
import { useSessionStore } from "@/stores/session";
import { useGatewayAutoResume } from "./useGatewayAutoResume";

enableAutoUnmount(afterEach);

const Host = defineComponent({
  setup() {
    useGatewayAutoResume();
    return () => null;
  },
});

function seededSnapshot(display: null | { realm: string; accountId: number; nickname: string }) {
  return {
    process: { running: false, pid: null },
    playing: null,
    active: null,
    display,
  };
}

beforeEach(() => {
  setActivePinia(createPinia());
  for (const m of [mocks.getConfig, mocks.getSessionState, mocks.publishStart, mocks.publishStatus])
    m.mockReset();
  mocks.getConfig.mockResolvedValue({ root: "https://wowsp.langyo.xyz/gateway/", enabled: true });
  mocks.getSessionState.mockResolvedValue(seededSnapshot(null));
});

describe("useGatewayAutoResume", () => {
  it("starts the publisher once the session hub resolves a route", async () => {
    mocks.publishStatus.mockResolvedValue({
      enabled: true, active: false, route: null, phase: "stopped", subscribers: 0,
    });
    mocks.publishStart.mockResolvedValue(null);
    const session = useSessionStore();
    session.snapshot = seededSnapshot({ realm: "asia", accountId: 42, nickname: "Tester" }) as never;
    const wrapper = mount(Host);
    await flushPromises();
    expect(mocks.publishStart).toHaveBeenCalledWith({ route: "r:asia:42" });
    expect(useGatewayStore().pubRoute).toBe("r:asia:42");
    wrapper.unmount();
  });

  it("does nothing when the service toggle is off", async () => {
    mocks.getConfig.mockResolvedValue({ root: "https://wowsp.langyo.xyz/gateway/", enabled: false });
    mocks.publishStatus.mockResolvedValue({
      enabled: false, active: false, route: null, phase: "stopped", subscribers: 0,
    });
    const session = useSessionStore();
    session.snapshot = seededSnapshot({ realm: "asia", accountId: 42, nickname: "Tester" }) as never;
    const wrapper = mount(Host);
    await flushPromises();
    expect(mocks.publishStart).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it("never replaces a live publisher phase", async () => {
    mocks.publishStatus.mockResolvedValue({
      enabled: true, active: true, route: "r:asia:42", phase: "online", subscribers: 0,
    });
    const session = useSessionStore();
    session.snapshot = seededSnapshot({ realm: "asia", accountId: 42, nickname: "Tester" }) as never;
    const wrapper = mount(Host);
    await flushPromises();
    expect(mocks.publishStart).not.toHaveBeenCalled();
    wrapper.unmount();
  });
});
