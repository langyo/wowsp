# Post-battle kudos (design contract)

> Status: contract (v1) — implemented by the `feat/battle-kudos` change.
> Scope: the encouragement card the `/live` page docks after a battle —
> what it compares, against what, when it shows and how it goes away.
> Out of scope: AI battle analysis, the live win-probability estimate
> ([match-sharing.md](match-sharing.md) section 3), and any comparison that
> involves another player.

## 1. Why

The game's results screen prints raw figures and says nothing about whether
the battle was a good one FOR THE PLAYER who fought it. Players like being
told they played well, and a generic "great job" is worth nothing — the
praise has to name the thing that was actually above their level, with the
numbers beside it.

Three rules follow from the product decision, and every later section is an
application of them:

1. **Self-referential.** The card compares the player with their OWN record
   only. No other player appears in it, no opponent is ranked or marked,
   and nothing on it tells the player whom to attack. Tools that point at a
   strong opponent ("sinking this one raises your win chance") turn a stats
   overlay into a focus-fire order sheet and make the game worse for the
   player pointed at and for the one doing the pointing.
2. **Positive-only.** An average or below-average battle shows no card at
   all. The feature has no vocabulary for a poor game.
3. **Grounded.** Every claim prints both numbers: the battle's figure and
   the player's own average it is measured against.

## 2. What is compared

| Dimension | Battle figure | Baseline | Clears when |
| --- | --- | --- | --- |
| Damage | `SelfStatsModel.damage` (the settled replay's BattleResults) | the player's average damage on that ship, in that battle type | ≥ 1.25 × the average |
| Ships sunk | `SelfStatsModel.frags` | the player's average ships sunk on that ship, in that battle type | ≥ 1.25 × the average AND at least one whole ship over it |

The frags rule carries the second clause because the ratio alone calls one
kill on a 0.2-average ship a 5 × game.

Deliberately NOT compared:

- **Base XP** — the career figure's exact definition against the replay's
  base XP is unverified, and an unverified comparison is not grounded.
- **Spotting, potential damage, plane kills** — the per-ship career carries
  no counters for them.
- **Win rate** — one battle's result says nothing about a percentage.

The battle's **achievements** of the heroic and honorable grades are listed
as supporting lines. They never trigger the card on their own: the card is
about being above one's own level, and a common achievement on an average
game is not that. One notable-grade achievement is left out by name — the
detonation medal (爆破手), which is issued to the ship that blew up: on a
card that exists to say "well played" it would read as congratulations for
the worst thing that happened all battle.

Baseline gate: the battle type's bucket needs at least **10 career battles**
before it may back a claim. Random battles read the ship's random-battle
counters, ranked its three ranked splits combined; every other battle type
(co-op, operations, brawls, events, training rooms) has no matching bucket
and yields no card.

## 3. The baseline is pre-battle by construction

WG ingests a finished battle into the career totals within minutes. A
baseline read AFTER the battle would therefore contain the battle being
praised, and backing it out again means inferring from timestamps.

The card avoids both by freezing the baseline BEFORE the battle ends:
`stores/battleKudos.ts` runs its lookups when the battle's roster lands
while the battle is still running.

The career itself is read by the lean `lookup_player_ship_mode_stats`
command, built for this card. It asks WG for the battle type's own
documents and nothing else — the `pvp` document for random battles, the
three `rank_*` ones for ranked — with no official-API racer, no ship names,
no PR, and no cache in either direction (a session read-through cache is
exactly what could hand back an earlier battle's answer). Every requested
document is required: the full per-ship fetch tolerates a failed split
because its other documents still answer, but here a skipped one would
silently shrink the one bucket the card asked for. A requested document
that failed and one that is missing from the answer altogether fail the
read alike — an answer with fewer documents than the request is never
read as a hidden profile. The per-ship list
command the ship-scoped roster uses would answer the same question at eight
documents plus the racer. The read is queued through the shared query
pipeline: it is dispatched after everything the page queued before it, on
one of the pipeline's concurrent lanes.

The cluster the lookup runs under is the one the page currently resolves
for the battle. When it moves under a running battle — the in-game probe's
identity lands after the roster — the store re-arms under the new cluster
and drops the earlier attempt: another cluster may host a same-nickname
account, and its career is not the player's. A lookup still in flight when
the battle changes lands nowhere, and an attempt the cluster moved away
from sends no career read at all.

Cost, per battle, and only while the preference is on, the battle type is
supported and the battle is live:

| Tab | Requests beyond what the page already makes |
| --- | --- |
| Roster (全员) | the battle type's documents — one for random battles, three for ranked; the account lookup is free once the tab's own roster batch has landed |
| Self (我的) | one single-name account lookup (a cache hit after any earlier battle this window) plus the same documents |

The account lookup (`fetchRosterAccount`) resolves the account key alone —
no ship-list attachment, no clan gate ride with it. It is sent as soon as
the roster lands, so on a window's first battle it can run beside the
roster tab's own debounced batch for the same name. The career read is a
different, smaller request than the roster's per-ship lists, so a
ship-scoped roster tab never fetches the card's data a second time.

## 4. Lifecycle

| Moment | Trigger | What happens |
| --- | --- | --- |
| Arm | every arena poll refresh and every cluster change (`useLiveKudos`, idempotent per battle and cluster) | resolve the local player (the roster's `relation === 0` entry); freeze the baseline under the current cluster |
| Settle | the page's settling poll finds the finished replay | hand the self feed the battle's CURRENT roster and make sure the authoritative parse runs under either tab (the roster tab's panel asks for nothing itself) — only while a card is still possible |
| Judge | the baseline and a final model are both on hand, in either order | evaluate; a verdict, once reached, stands |

Two guards keep the baseline and the cost where the claims above put them.
A battle that had already ended when the page could first arm it arms
nothing: a lookup that late could already contain the battle. And a settled
replay is decoded for the card's sake only while the preference is on and
the baseline has not already failed: the decode is seconds-scale CPU, the
game has first claim on it, and the roster tab would otherwise run it once
per battle for nothing (the self tab's own parse is not this feature's).

The verdict is read off the model only when it carries the server's
settled figures: a live estimate is not praised, and neither is a results
payload whose own row failed to join the recorder — the model's
`selfSettled` says which of the two it is.

The ARMED state clears with the next battle's roster, the hard duration cap
(the arena clears) and the session-identity guard. A shown card exists only
once its replay settled; of those three paths only the session guard can
still reach it (in the seconds before the end is polled), so the next
battle's roster is what clears it in practice — the card says "you", so it
never outlives the content it was computed from. The game exiting keeps
it: the ended battle's review stays on screen, roster and card together.

One limitation is inherited from the page: the settling detection is the
page's own poll, so the card requires `/live` to have been open across the
battle's end.

## 5. Presentation

The dock is a SIBLING of the tab panel inside `.live-view__body`, not a
child of it: the panel clips its overflow and owns a stacking context, and
the share-shot pipeline renders the panel root — outside it, the card is
never cut off and never lands in a copied image.

- Centred on the body's content: the dock's left and right insets are the
  two tab panels' own body insets (pinned by a styles contract test).
- A fixed gap above the body's bottom edge.
- The dock row lets the pointer through; only the card takes it, so the
  roster beneath stays scrollable and clickable around it.
- The headline tier follows the strongest cleared ratio: `good` from
  1.25 ×, `great` from 1.5 ×, `stellar` from 2 ×.
- The printed ratio is floored (1.25 × prints as 1.2 ×): rounding cannot
  round a game up.
- The × closes the card for that battle; the next settled replay re-arms it.
- Screen readers get the message from a live region of the dock's own,
  mounted before any verdict exists: it carries the whole message with
  every achievement named (the visible card folds the rest into an
  ellipsis), the visible text is hidden from assistive technology so
  nothing is read twice, and the × sits outside the region.

The dock covers the bottom of the body on purpose. It is dismissed rather
than given scroll clearance: one click clears it, whereas reserving the
space would shift the roster under every card.

## 6. Preference and consent

`kudosEnabled` (`stores/statsPrefs.ts`) ships ON. The card asks for nothing
and sends nothing that leaves the machine beyond the reads section 3 counts
— the player's own career, off the stats endpoints the water table already
reads — so it is no onboarding item (the registry is for features that
need an explicit answer — see [match-sharing.md](match-sharing.md) section
2) and the usage-telemetry notice is untouched. Switching it off hides the
card, arms no new baseline and keeps the settled replay from being decoded
for the card.

## 7. Non-goals and later work

- An evaluation driven by replay AI analysis (the direction the maintainer
  set for a later version) — this card is the plain own-record comparison
  that ships first.
- Career-best detection ("your highest damage on this ship"), which needs a
  per-battle history.
- The XP line, once the career figure's definition is verified.
