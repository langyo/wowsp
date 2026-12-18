/** Pure presence helpers for the phone's gateway live view: the host
 *  online/offline signal the worker pushes on every pub/sub transition
 *  (gateway-push §3.5) mapped onto the surfaces' voice. Kept pure so the
 *  state machine is testable without mounting the view. */

export type HostPresence = "online" | "offline" | "unknown";

/** Map the wire's `host.online` flag onto the three states the UI
 *  distinguishes: a known-online desktop, a known-offline one, and the
 *  pre-hello state (no host frame yet — we must not claim either way). */
export function hostPresence(hostOnline: boolean | null): HostPresence {
  if (hostOnline === true) return "online";
  if (hostOnline === false) return "offline";
  return "unknown";
}

export type GatewayIconTone = "linked" | "pending" | "online" | "error" | "idle";

/** The desktop sidebar's phone-icon voice. An online publisher with a
 *  phone attached ("linked") is a distinct state from an online publisher
 *  merely waiting for one — the host-only `subs` telemetry decides. */
export function gatewayIconTone(
  phase: string,
  subscribers: number,
): GatewayIconTone {
  if (phase === "online" && subscribers > 0) return "linked";
  switch (phase) {
    case "captcha":
    case "resolving":
    case "connecting":
      return "pending";
    case "online":
      return "online";
    case "error":
      return "error";
    default:
      return "idle";
  }
}

/** Whether the desktop main window should start the publisher at boot.
 *  The mobile-service toggle is persisted (`enabled`), but the pub socket
 *  is NOT restored by a WoWSP restart on its own — before this a restarted
 *  app looked enabled while no socket was live, so the phone's presence
 *  flipped to "desktop offline" until the user toggled the service twice.
 *  Only a genuinely stopped publisher qualifies; a live phase (including
 *  connecting) must never be replaced. Called once per app run by
 *  useGatewayAutoResume, so a later "game exited" park is left to the
 *  Rust task (it reconnects on its own when the client starts again). */
export function shouldAutoResume(g: {
  enabled: boolean;
  phase: string;
  route: string | null;
}): boolean {
  return g.enabled && g.phase === "stopped" && g.route != null;
}

export type HeroTone = "offline" | "ended" | "live" | "idle";

export interface HeroVoice {
  tone: HeroTone;
  titleKey: string;
  hintKey: string;
}

/** Choose the waiting-hero voice. Desktop presence wins first: a phone
 *  socket that is online but whose desktop is gone must ask the user to
 *  open WoWSP, not pretend a battle is imminent. The presence-unknown
 *  case (no host frame yet) keeps the plain connected voice but gets its
 *  own hint, so the user knows what is still being awaited. */
export function heroVoiceOf(input: {
  hostOnline: boolean | null;
  ended: boolean;
  connected: boolean;
}): HeroVoice {
  const presence = hostPresence(input.hostOnline);
  if (presence === "offline")
    return { tone: "offline", titleKey: "gateway.heroOfflineTitle", hintKey: "gateway.waitingHost" };
  if (input.ended)
    return { tone: "ended", titleKey: "gateway.heroEndedTitle", hintKey: "gateway.battleEndedHint" };
  if (input.connected && presence === "online")
    return {
      tone: "live",
      titleKey: "gateway.heroWaitingTitle",
      hintKey: "gateway.waitingBattle",
    };
  if (input.connected)
    return { tone: "live", titleKey: "gateway.heroWaitingTitle", hintKey: "gateway.waitingPresence" };
  return { tone: "idle", titleKey: "gateway.heroIdleTitle", hintKey: "gateway.heroIdleHint" };
}
