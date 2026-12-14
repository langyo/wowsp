/**
 * Bottom-left event feed of the holographic map (sink notifications + player
 * chat + achievement awards, newest first), extracted verbatim from
 * HolographicMap.tsx as a self-contained leaf component. It renders a plain
 * entry list — the playhead-crossing feed logic (what fires an entry and
 * when it expires) stays in HolographicMap.
 *
 * Kill cards NEVER print `?` or a raw internal key:
 *  - a known killer renders the 3-column killer | killVerb | victim card,
 *    with the killer's ship name over the nickname (AI killers show the
 *    unified `replay.bot` label under the ship name, or in the primary slot
 *    when the ship did not resolve);
 *  - a victim-only sink (no BattleResults / killer=0 / unresolvable killer)
 *    renders the two-column `replay.shipSunk` | victim card instead;
 *  - a card with no usable victim label is omitted rather than guessed.
 */
import { defineComponent, type PropType } from "vue";
import { MessageSquare, Trophy } from "@lucide/vue";
import BattleIcon from "@/components/base/BattleIcon";
import { t as i18nT } from "@/i18n";
import type { TeamRole } from "./teamColors";
import "./HoloEventFeed.scss";

/** Transient sink feed entry. Each side renders its own ship name with the
 *  player nickname underneath (killer left-aligned, victim right-aligned,
 *  "sank" centred) — and each side carries its OWN team color: the victim's
 *  icon paints the victim's side, the killer's icon the killer's. AI victims
 *  (op waves / bot fills) carry no nickname row — the ship name alone says
 *  them. A known AI killer's `killerName` is the unified localized bot label
 *  (`replay.bot`); `killerKnown:false` switches the card to the victim-only
 *  layout (no killer side, no "sank" verb). */
export interface KillEvent {
  id: number;
  /** Victim's player nickname ("" for AI victims). */
  text: string;
  /** Victim's ship display name. */
  shipName: string;
  /** Victim's ship type (for the HUD icon). */
  shipType: string | null;
  /** Side of the VICTIM — the card's left tint bar follows it. */
  role: TeamRole;
  /** Side of the KILLER — the victim's opposite except self-kills. */
  killerRole: TeamRole;
  /** Killer's ship display name. */
  killerShipName: string;
  /** Killer's ship type (for the HUD icon). */
  killerShipType: string | null;
  /** Killer's display name: human nickname, unified `replay.bot` label for
   *  AI killers, or null when the killer is unknown. */
  killerName: string | null;
  /** False when no attribution exists (no BattleResults, killer=0, or an
   *  unresolvable killer row): render the victim-only card. */
  killerKnown: boolean;
  /** The killer row is AI-controlled (bot fill / scripted unit / op wave). */
  killerIsBot?: boolean;
  /** Killer ship id, kept for late runtime-ship refreshes. */
  killerShipId?: number | null;
}
/** A battle-chat bubble (sender joined from the roster). */
interface ChatFeedEntry {
  id: number;
  sender: string;
  /** Sender is on the enemy side (roster relation ≥ 2) — drives the tint. */
  enemy: boolean;
  message: string;
}
/** An achievement award (localized name resolved from the bundle). */
interface AchievementFeedEntry {
  id: number;
  sender: string;
  enemy: boolean;
  /** Display name (raw id fallback when unmapped). */
  name: string;
  /** Game's achievement class (heroic/honorable/squad/...) — empty if unknown. */
  grade: string;
}
export type FeedEntry =
  | ({ kind: "kill" } & KillEvent)
  | ({ kind: "chat" } & ChatFeedEntry)
  | ({ kind: "achievement" } & AchievementFeedEntry);

/** Raw internal keys that must never reach the DOM (defensive: attribution
 *  already filters them, so late/custom entries cannot leak one either). */
const INTERNAL_KEY = /^(?:#\d+|IDS_|:.*:$)/;

/** Trimmed display text, or "" for empty / `?` / internal-key values. */
function safeDisplay(value: string | null | undefined): string {
  const text = (value ?? "").trim();
  if (!text || text === "?" || INTERNAL_KEY.test(text)) return "";
  return text;
}

/** Unified bottom-left event feed (sinks + chat + achievements), newest
 *  first; entries auto-expire after a few seconds (expiry owned by the
 *  parent). */
export default defineComponent({
  name: "HoloEventFeed",
  props: {
    entries: { type: Array as PropType<FeedEntry[]>, required: true },
  },
  setup(props) {
    const victimSide = (
      e: KillEvent,
      ship: string,
      nick: string,
    ) => (
      <div class="holo-map__kill-side holo-map__kill-side--victim">
        <span class="holo-map__kill-ship">
          <span class="holo-map__kill-ico">
            {e.shipType ? (
              <BattleIcon
                kind="ship"
                type={e.shipType}
                variant={e.role === "enemy" ? "enemy" : "ally"}
                size={13}
              />
            ) : null}
          </span>
          {ship || nick}
        </span>
        {ship && nick ? <span class="holo-map__kill-name">{nick}</span> : null}
      </div>
    );

    return () => props.entries.length > 0 ? (
      <div class="holo-map__killfeed">
        {props.entries.map((e) => {
          if (e.kind === "kill") {
            const botLabel = i18nT("replay.bot");
            const victimShip = safeDisplay(e.shipName);
            const victimNick = safeDisplay(e.text);
            // No usable victim identity → omit the card rather than print `?`.
            if (!victimShip && !victimNick) return null;
            const killerIsBot = e.killerIsBot === true;
            const killerShip = safeDisplay(e.killerShipName);
            const rawKillerNick = safeDisplay(e.killerName);
            // AI killers show the unified bot label; a legacy/raw bot nick
            // never survives safeDisplay (it matches INTERNAL_KEY).
            const killerNick = killerIsBot
              ? rawKillerNick || botLabel
              : rawKillerNick;
            const killerPrimary = killerShip || killerNick;
            const killerKnown = e.killerKnown === false ? false : !!killerPrimary;
            if (!killerKnown) {
              // Victim-only sink: the killer cannot be attributed (no
              // BattleResults, killer=0, or an unresolved killer row).
              return (
                <div
                  key={e.id}
                  class={[
                    "holo-map__kill",
                    "holo-map__kill--victimOnly",
                    `holo-map__kill--${e.role}`,
                  ]}
                >
                  <span class="holo-map__kill-verb">{i18nT("replay.shipSunk")}</span>
                  {victimSide(e, victimShip, victimNick)}
                </div>
              );
            }
            const killerSecondary = killerShip ? killerNick : "";
            return (
              <div key={e.id} class={["holo-map__kill", `holo-map__kill--${e.role}`]}>
                <div class="holo-map__kill-side holo-map__kill-side--killer">
                  <span class="holo-map__kill-ship">
                    <span class="holo-map__kill-ico">
                      {e.killerShipType ? (
                        <BattleIcon
                          kind="ship"
                          type={e.killerShipType}
                          variant={e.killerRole === "enemy" ? "enemy" : "ally"}
                          size={13}
                        />
                      ) : null}
                    </span>
                    {killerPrimary}
                  </span>
                  {killerSecondary ? (
                    <span class="holo-map__kill-name">{killerSecondary}</span>
                  ) : null}
                </div>
                <span class="holo-map__kill-verb">{i18nT("replay.killVerb")}</span>
                {victimSide(e, victimShip, victimNick)}
              </div>
            );
          }
          if (e.kind === "chat") {
            return (
              <div
                key={e.id}
                class={["holo-map__chat", e.enemy ? "holo-map__chat--enemy" : "holo-map__chat--ally"]}
              >
                <MessageSquare size={12} class="holo-map__chat-ico" />
                <span class="holo-map__chat-sender">{e.sender}</span>
                <span class="holo-map__chat-text">{e.message}</span>
              </div>
            );
          }
          return (
            <div
              key={e.id}
              class={[
                "holo-map__ach",
                e.enemy ? "holo-map__ach--enemy" : "holo-map__ach--ally",
              ]}
            >
              <Trophy size={12} class="holo-map__ach-ico" />
              <span class="holo-map__ach-sender">{e.sender}</span>
              <span class="holo-map__ach-verb">{i18nT("replay.achieved")}</span>
              <span class="holo-map__ach-name">{e.name}</span>
            </div>
          );
        })}
      </div>
    ) : null;
  },
});
