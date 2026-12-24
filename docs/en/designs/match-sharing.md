# Match-summary sharing and the consent-gated cache mesh (design contract)

> Status: contract (v1) — implemented by the `feat/onboarding-consent-items` wave.
> Scope: the opt-in exchange "share post-battle match summaries → use the
> cache-mesh acceleration", the versioned onboarding items that ask for it,
> the `POST /api/matches` payload and what a node does with it.
> Out of scope: the replay-share programme (`commands/contribution/` — a
> separate consent that uploads replay FILES), the usage telemetry notice
> ([usage-telemetry.md](../license/usage-telemetry.md)) and model training (a
> summary is never fed to a model under this consent — see section 7).

## 1. Why

The cache mesh ([cache-mesh.md](cache-mesh.md) section 6) has shipped
switched ON by default since it landed: a fresh install sent every stats
lookup to the official node without anyone being told. The maintainer's
policy is that the acceleration is an EXCHANGE the player knowingly accepts:
the app uses cache nodes only while the player has agreed to contribute a
minimal summary of each finished battle. Declining costs nothing but speed —
lookups then fall back to the official upstream chain exactly as they did
before the mesh existed.

Two records implement it and must never be confused:

| Record | Where | Meaning |
| --- | --- | --- |
| `wowsp-onboarding-items` (localStorage) | webui, `stores/onboardingItems.ts` | which optional items the player has ANSWERED, and at which version |
| `match-sharing.json` (app data root) | Rust, `commands/match_sharing.rs` | the consent itself: `consentVersion`, `acceptedAt`, `revokedAt` |

The Rust record is the source of truth for every gate. The cache lookup path
(`commands/upstream_health.rs::stats_cache_lookup_target`) and the background
peer autodiscover read `match_sharing::cache_allowed()`; the uploader reads
its fresh-disk twin `upload_allowed()`. Both are true only while
`consentVersion == MATCH_SHARING_CURRENT_VERSION` (currently 1). The webui
mirrors the record over `match_sharing_get` / `match_sharing_set_consent`.
`statsCacheEnabled` in `network-config.toml` keeps its old meaning — the
player's mesh PREFERENCE — and the mesh is used only when BOTH hold:

    effective mesh use = statsCacheEnabled AND consent at the current version

## 2. Onboarding items

Every optional feature that needs an explicit answer is an onboarding ITEM
with a version (`stores/onboardingItems.ts`, `ONBOARDING_ITEMS`):

| Item | Version | Answers the question | Safe default while unanswered |
| --- | --- | --- | --- |
| `liveWinprob` | 1 | show the live win-probability estimate? | off |
| `matchSharing` | 1 | share match summaries for cache acceleration? | off (direct lookups only) |

Rules:

- A brand-new player walks the FULL wizard: the existing steps plus one step
  per item (the estimate switch lives on the preferences step, the sharing
  consent on its own step).
- An existing player (the completed marker is present) is shown a DELTA
  wizard at boot that lists ONLY the items not yet answered at their current
  version — once. Answering marks the item configured.
- Changing the setting later in Settings also marks the item configured.
- Bumping an item's version in the registry re-asks it the same way (the
  stored version is lower than the current one). The sharing item's version
  is bumped whenever the shared field list or a purpose changes.
- Unanswered means the safe default. Nothing is enabled by silence.

## 3. Live win-probability (item `liveWinprob`)

The estimate (commit eb584069, `features/replay/winProb.ts`) is an
ESTIMATE, opt-in and never an instruction: one number for the recorder's
side, read off both teams' career strength early and the battle state (ships
alive, hull remaining, capture points) later. It is shown by the `/live`
panel and by the hold-Tab overlay only while `liveWinprobEnabled` is on in
the stats preferences, and the Rust poller (`commands/live_winprob.rs`)
stays idle until the webui enables it through `live_winprob_set_enabled`.
No surface derives a target, a focus order or any other tactical directive
from it.

## 4. Consent semantics

- The consent is granted per consent VERSION. `match_sharing_set_consent(Some(v))`
  records `consentVersion = v` and `acceptedAt`; `None` clears the
  version and stamps `revokedAt`. Only the current version enables anything.
- Timing: a summary is built only AFTER the battle has ended and the replay
  container is final. Nothing is sent while a battle is in progress.
- Scope: player-versus-player battles only (random, ranked, clan), recorded by
  an account bound on this machine. Co-op, operations, training rooms, bots
  and an imported replay of someone else's battle are never reported. Test
  ships are skipped while the local ship table is known to match the replay's
  client version (major.minor): the table is a by-hand-refreshed snapshot, so
  after a game patch the exclusion switches off until it is refreshed rather
  than dropping every battle with a newly released ship, and a micropatch that
  adds ships within the same major.minor is not detected.
- Replays must be enabled in the game — the summary is derived from the
  replay container. Without a replay there is simply nothing to report.
- Declining or revoking never disables a feature: lookups still work through
  the proxy → direct chain, the live panel and the overlay are untouched.

## 5. Payload contract

One JSON document per finished battle, sent to the relay root the app already
uses (`commands/gateway/urls.rs`):

    POST /api/matches
    content-type: application/json
    user-agent: WoWSP-match-share/1.0
    (body <= 64 KiB)

```json
{
  "schema": 1,
  "consentVersion": 1,
  "client": { "appVersion": "0.6.14", "realm": "asia", "clientVersion": "15.10.0" },
  "battle": {
    "contentId": "<sha256 of the replay container, 64 lowercase hex>",
    "startedAt": "2026-12-24T07:51:03Z",
    "map": "01_fault_line",
    "mode": "pvp",
    "durationSecs": 1120,
    "winner": 0,
    "winReason": "captures",
    "score": [1000, 540]
  },
  "teams": [
    {
      "teamId": 0,
      "result": "win",
      "players": [
        {
          "accountId": 2023207669,
          "name": "nickname",
          "shipId": 3765465488,
          "tier": 10,
          "class": "Battleship",
          "career": { "battles": 12000, "wins": 6120, "pr": 1850, "avgDamage": 98000.5 },
          "match": { "damage": 87210, "kills": 1, "xp": 1530, "survived": false }
        }
      ]
    }
  ]
}
```

Field notes:

- The example shows `score` with figures for illustration; the current client
  emits an empty array (no trustworthy score source) — both are valid.
- `contentId` is the idempotency key: the same battle sent twice (a retry,
  a second install) is stored once.
- `winner` is `0` / `1` or `null` for a draw; `winReason` is one of
  `captures` / `destruction` / `points` / `time` / `draw`.
- `teams` carries EXACTLY the two sides — ids `0` and `1`, each with a
  non-empty roster of at most 12 players. A battle that cannot be shaped
  that way is skipped by the client, never sent reduced.
- `career` is the player's CAREER summary (battles, wins, the app's PR and
  average damage) as the app resolved it; `match` is THIS battle's result
  (damage, kills, base XP, survival). Either is `null` when the app could
  not resolve it — a hidden profile yields `career: null`, never a guess.
- `wins` is derived from the cached battles × win rate (rounded) and `pr` is
  the app's integer PR; neither is invented when the cache carries no figure.
- `accountId`, `tier`, `class` and `xp` are `null` when unknown. No
  field is ever fabricated to fill a gap.

## 6. Server side

- Route `POST /api/matches` (`packages/pairing-relay`, policy in
  `relay-core/src/matches.rs`): strict validation against the contract
  above — `400 {"error":"invalid","detail":…}`; bodies over 64 KiB — `413`;
  60 requests per hour per IP — `429`.
- Storage is content-addressed and idempotent: `matches/<contentId>.json`
  (Worker: the `MATCHES_R2` bucket; native server: the `matches` SQLite
  table). A repeated `contentId` answers `{"ok":true,"dedup":true}` without
  rewriting. A node without the binding/table answers `404` and advertises
  `capabilities.matches = false` in `/api/health`.
- The Vercel edge adapter does not serve the route.
- There is NO read API over stored summaries. Nothing lets a caller list the
  battles a given player appeared in.

## 7. Purpose limitation and what is never collected

Under this consent the node uses summaries for integrity and de-duplication
checks, coverage accounting (which realms and client versions the mesh
serves) and anonymous capacity statistics. Using them to train or evaluate a
model is a DIFFERENT purpose and needs its own consent item.

Never collected, under any consent in this document: replay files, ship
positions or tracks, aiming and firing events, torpedoes, consumable and
build details, chat, camera, IP or device identifiers. The summary of a
battle carries the nickname of every player in it — and an account id only
where one is reliably known — because a roster is what a battle is; those are the same public identifiers
the game shows on the result screen, and they are not resold or shared.

## 8. Revocation and retention

- Revoking (`match_sharing_set_consent(None)`, or the Settings switch)
  stops the next upload immediately and switches lookups back to the direct
  chain. Data already sent cannot be recalled — the consent copy says so.
- A summary carries no UPLOADER identity (no install id, token or address),
  but it does name the players in the battle — the recorder's own account id
  and nickname among them — exactly as the game's result screen does. The
  node keeps no link between summaries and a person beyond those public
  fields, offers no lookup by them (section 6), and the operator drains the
  collection as a whole, on the same model as the replay-share drain.
