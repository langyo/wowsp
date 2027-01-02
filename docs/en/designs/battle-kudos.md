# Post-battle review (design contract)

> Status: contract (v2) — the every-battle review successor to the v1
> `feat/battle-kudos` card.
> Scope: the evaluation card the `/live` page docks after a settled battle —
> when it appears, how praise/encouragement is decided, where the AI misplay
> tips come from, and how it goes away.
> Out of scope: long-term player ratings, in-battle live coaching, and any
> comparison that involves another player.

## 1. Why

The game's results screen prints raw figures and says nothing about whether
the battle was a good one FOR THE PLAYER who fought it. Players like being
told they played well, but a generic "great job" is worth nothing — praise
has to name the thing that was actually above their level, with the numbers
beside it.

v1 showed nothing unless the player beat their own average: most battles
ended with no feedback, and a rough battle showed only cold numbers. v2
makes the card appear after EVERY settled battle:

1. **Every battle gets feedback.** The post-battle card never disappears
   because the result was average or below average; it is always mounted,
   showing a loading face first and then the evaluation and AI advice.
2. **Praise is grounded; encouragement never criticises.** Beating your own
   usual level earns concrete praise; falling short earns a supportive line
   that states the battle's figures and the next step, never a bad grade or
   a shaming score.
3. **Advice comes from an actual replay review.** The card also lists the
   suspected misplay windows the local AI decision model flagged in the
   replay (missed firing chances, low-probability forced shots, low-score
   stretches), each rendered as a SITUATION CARD (three to a row): the
   last minute of every rostered ship's track over the real map rectangle,
   the own ship's position at the moment marked, and the marker's in-game
   grid cell ("E6") named — WHERE, not prose (three to a row, stacking to
   one column under the narrow-window floor).
   When there is no evidence, no tip is invented.

Every review is scoped to ONE mode and ONE ship: the card compares the
battle with the player's OWN history on that same ship in that same mode,
never with another mode, another ship, a server average or an absolute
benchmark. Random battles, ranked and co-op read their matching career
bucket; every other mode (asymmetric, operations, brawls, events, …) is
modeled from the local replay ledger's rows for the same ship and mode. When
that mode × ship has fewer than ten eligible history rows — or the mode is a
practice space — the card is a neutral, unrated report: figures only, never
"keep going" (see 2.2).

## 2. Evaluation rules

### 2.1 Unit of comparison: mode × ship × own history

The rubric is deliberately narrow. A review compares the battle ONLY with the
player's own history on the SAME ship in the SAME mode (`modeKey` of the
battle). It never borrows another mode's averages, another ship's averages, a
server-wide average, an absolute damage/kill threshold or another player's
record. The AI whole-game agreement score never picks the voice either.

Two history sources feed that single unit, each frozen BEFORE the battle ends
(see §3):

| Mode (`modeKey`) | History model source | Upstream document(s) / local filter | Minimum sample |
| --- | --- | --- | --- |
| Random (`pvp`) | WG/Vortex career bucket on this ship; the local replay ledger ONLY when the career read FAILS or answers no row for this ship (a present-but-thin row never falls back — local rows are a subset of those same battles) | `pvp` | ≥ 10 career battles |
| Ranked (`ranked`) | WG/Vortex career bucket on this ship; local fallback as above | `rank_solo` + `rank_div2` + `rank_div3` | ≥ 10 career battles |
| Co-op (`cooperative`) | WG/Vortex career bucket on this ship; local fallback as above | `pve` | ≥ 10 career battles |
| Asymmetric (`asymmetric`) | Local replay ledger: rows of the same ship and same mode key | header ship filter; the ship's newest 96 replays (decode budget spent only on rows that produce one); mode key must match | ≥ 10 local rows |
| Operation, brawl, event, clan, squad, other official modes | Local replay ledger: same ship + same mode key | as above | ≥ 10 local rows |
| Training (`training`), sandbox (`sandbox`), custom rooms (`room_bots`) | None — practice spaces are never rated | — | — |
| Any mode with no usable history | None — neutral unrated report | — | — |

A history row is eligible only with finite, non-negative damage and frags.
Local rows are classified with the SAME six inputs as the live battle —
match group, scenario, battle script, the header's bot count,
scripted-unit count and single-team roster flag (a scripted escort op with
an empty scenario classifies `operation`, not co-op) — so the bucket
boundaries can never drift between the battle and its history.
The local ledger excludes the current battle itself by its `dateTime`
stamp: both spellings are parsed explicitly (the production arena format
`DD.MM.YYYY HH:MM:SS`, the filename `YYYYMMDD[_HHMMSS]`, ISO), the same
local instant compares with a 5-minute tolerance (the arena descriptor is
stamped at load, seconds after the replay filename's battle start), and a
date-only stamp excludes that whole local day — a digit-prefix comparison
would misread `DD.MM.YYYY` and fold the battle into its own baseline.
The scan window's upper bound is the arm-time second (frozen BEFORE the
account resolve and any career read); decode failures never spend the
ship-history budget, so undecodable replays cannot crowd usable history out
of the 96-replay window.

### 2.2 Thresholds and verdicts

With a valid mode × ship baseline and a server-settled self row:

| Dimension | Battle figure | Baseline | Clears when |
| --- | --- | --- | --- |
| Damage | `SelfStatsModel.damage` (settled replay's BattleResults) | the player's average damage on that ship, in that mode | ≥ 1.25 × the average |
| Ships sunk | `SelfStatsModel.frags` | the player's average ships sunk on that ship, in that mode | ≥ 1.25 × the average AND at least one whole ship over it |

The frags rule carries the second clause because the ratio alone calls one
kill on a 0.2-average ship a 5× game.

| Condition | Tone | Title (zh / en) | What the card shows |
| --- | --- | --- | --- |
| Valid baseline; at least one dimension clears; strongest ratio 1.25×–<1.5× | `praise` · `good` | 状态在线 / In form | cleared dimension chips with their ratios |
| Valid baseline; strongest ratio 1.5×–<2× | `praise` · `great` | 发挥出色 / Strong game | same |
| Valid baseline; strongest ratio ≥ 2× | `praise` · `stellar` | 高光时刻 / Highlight game | same |
| Valid baseline; nothing clears | `encourage` (source `baseline`) | 继续加油 / Keep going | supportive line only, no ratio chips |
| No usable baseline, baseline not settled (`selfSettled` false), too thin, missing, or practice space | `neutral` (source `default`) | untitled — no headline chip at all | figures only; never praise, never encouragement |

Tier boundaries are inclusive at 1.25× / 1.5× / 2× and chosen by the
strongest clearing ratio; damage is listed before frags. A baseline whose own
row failed to join the settled results (`selfSettled` false) is never used
for a verdict; the figures carry `~` and the review is neutral.

### 2.3 Historical PR is reference context, not a second ruler

Because the local AI is not a reliable performance judge yet, the player's
historical record stays the primary reference. Where the app already defines
a PR caliber for that ship × mode bucket, the baseline carries the historical
average PR and the card prints it with the averages and sample size
(hover hint + screen-reader history line):

| Mode | Historical PR shown |
| --- | --- |
| Random (`pvp`) | winrate algorithm: PR from the bucket's win rate anchors; expected algorithm: `expectedPrFromTotals` over the bucket's damage/frags/wins and the ship's expected-values row |
| Ranked (`ranked`) | winrate algorithm only; the expected algorithm leaves PR null ("—"), matching the app's scope rules |
| Co-op, asymmetric, operations, brawls, events, other modes | no PR caliber — null under BOTH algorithms; PR is never borrowed from random or fabricated. The local-ledger fallback also carries no PR (it counts the player's own rows, not a rated career) |

PR accompanies the history as reference; the praise/encourage threshold stays
on damage/frags so every mode with a same-caliber history is graded alike.

### 2.4 Non-signals

- **AI agreement score and AI tips:** display-only context; they never pick
  the voice. The score measures agreement with model-expected decisions, not
  performance, and the decision models are trained on human PvP — PvE blind
  spots are not the player's fault.
- **Achievements:** heroic and honorable achievements are listed (the
  detonation medal `PCH019_Detonated` is excluded), but never flip the voice
  on their own.

## 3. The baseline is pre-battle by construction

WG ingests a finished battle into career totals within minutes, and a replay
row appears after the battle ends. A baseline read AFTER the battle would
therefore contain the battle being evaluated.

The card avoids that: `stores/battleKudos.ts` freezes the mode × ship history
while the battle is still running (the ARM moment), then evaluates on the
settled result. The cluster moving under the battle re-arms and drops the
earlier attempt: another cluster may host a same-name account whose history
is not this player's.

- **Career buckets** (random, ranked, co-op) are read by the lean
  `lookup_player_ship_mode_stats` command: only that battle type's own
  documents (`pvp`, the three `rank_*` ones, or `pve`), no official-API
  racer, no ship names, no cache in either direction. Every requested
  document is required; the read is queued through the shared query pipeline.
- **Local replay history** (asymmetric and the other modes without a bucket,
  plus the fallback when a career read fails or answers no usable row) is
  read by `read_local_ship_battles`: the same persistent decode cache and
  24-decode budget as the water-table ledger, but candidates are filtered by
  the replay header's own ship across EVERY mode. The backend keeps at most
  the ship's newest 96 replays and decodes newest-first; the frontend stops at
  the arm-time window upper bound (and drops the current battle's `dateTime`
  row), runs up to three pending-decode follow-ups and then filters rows by
  the SAME `modeKey` and ship. Fewer than ten matching rows yield no
  baseline — practice spaces never even start a read.

Per-battle cost:

| Part | When | Extra request / compute |
| --- | --- | --- |
| Career baseline (random/ranked/co-op) | While the battle runs, roster landed, pref on | one account resolve (usually cached) + one `pvp` / three `rank_*` / one `pve` documents |
| Local history (asymmetric & other bucket-less modes; career-read fallback) | Same moment, window frozen at the arm second | one local-only `read_local_ship_battles` call + up to three pending-decode follow-ups over the ship's newest 96 replays (persistent decode cache; no network; decode budget spent only on rows that produce one) |
| Settled result parse | The page's poll finds the new replay | one authoritative self-stats parse (shared by both tabs) |
| AI review | Every settled battle, pref on and an AI runtime in this build | one `decision_static_report` (shares the AI battle report's backend scoring cache; seconds-scale CPU on a cold replay) |

## 4. Lifecycle

| Moment | Trigger | What happens |
| --- | --- | --- |
| Arm | every arena poll refresh and every cluster change (`useLiveKudos`, idempotent per battle and cluster) | freeze the same-mode same-ship history: career bucket for random/ranked/co-op, local replay ledger otherwise; practice spaces and pref-off skip it |
| Settle | the page's settling poll finds the finished replay | set `settledPath` so the card becomes visible in its loading face immediately; parse the authoritative self feed; request the local AI decision report in parallel |
| Judge | the final self model, the baseline (may arrive later) and the AI evidence (may arrive later), in any order | recompute the evaluation until the final card content is stable |

- On the normal path the review waits for the final self model
  (`self.phase === "final"`); while waiting the card shows "Reviewing this
  battle…". Failures and timeouts end that loading face via the fallback rules
  below.
- The AI request starts at settle, parallel to the self parse; it does not
  wait for the baseline and is not cancelled because the baseline failed.
- The AI section renders on the loading face too, so evidence already ready
  is never hidden behind a slow base parse.
- The AI read has a 30 second timeout: after that the card shows the
  unavailable line, while a late answer may still upgrade the content in
  place (the PostBattlePanel pattern).
- The base parse has a 10 second watchdog and also listens to the self feed's
  error: a failed or silent replay parse ends the loading face with the basic
  review built from whatever evidence exists; with no self figures the card
  prints the stats-unavailable note and
  keeps the AI section. A result decoded without BattleResults is itself a
  review with `settled: false` and estimated figures, never waiting forever.
- A missing model pack (`ai-models-missing:`) shows the install hint; a
  portable build without an AI inference runtime shows the no-runtime line;
  a backend fallback perspective (`fallbackFrom` set) or a missing own roster
  row is treated as no data.
- Changing battle, the poll clearing the roster and the session-identity
  guard (`useLiveSessionGuard` calling `reset()`) bump both the baseline and AI
  sequence numbers, so in-flight answers land nowhere. A new settle on the SAME
  battle bumps only the AI sequence: an in-flight baseline may still land and
  re-evaluate the new card (the Judge row above). The card survives game exit
  until the next battle's roster replaces it.
- One limitation is inherited from the page: settling detection is `/live`'s
  own poll, so the card requires `/live` to be open when that poll observes
  the finish (part of the page's state-retention and refresh model).

## 5. AI misplay evidence (`features/replay/reviewAi.ts`)

The source is the existing local `decision_static_report`: no external LLM,
no network, no new privacy surface.

1. The backend defaults to the recorder's perspective; if `fallbackFrom` is
   set (the recorder has no scoreable rows in this replay and the report fell
   back to someone else), all AI evidence is discarded — another player's
   decisions are never attributed to the reader. A roster row for the
   recorder must exist.
2. Only moments the static report already classified as suspicious/negative
   are used (`moments`):
   - `missedOpportunity`: the fire model gave a firing window high
     probability but no shot was recorded;
   - `forcedShot`: the fire model gave the window low firing probability but
     a shot was recorded;
   - `weakWindow`: a stretch where the model's instant score was low.
   `damageRealized` and `strongWindow` are never "problems".
   Weak windows inside the FIRST MINUTE are dropped too: at battle start
   every hull is still leaving port, so a movement-model "low score" there
   is spawn transit, not a misplay (fire categories keep no grace — a
   forced shot needs an actually fired shot).
3. Ordering: category priority (missed opportunity > forced shot > weak
   window), then the backend selection weight descending within a category;
   at most **3** tips are shown, finally sorted by battle time ascending. Any
   remaining suspicious windows only appear as a count pointing at the full
   AI battle report.
4. Carriers/submarines (`fireApplicable` false) never get fire-category tips;
   when the report has gaps or low coverage the card states the coverage and
   that tips only cover what the AI could see.
5. With no negative windows, no fake tip is produced: the card says the AI
   did not flag any clear misplay windows.

Each tip renders as a situation card (`LiveKudosTipMap` plus a one-line
head), built by `features/replay/tipTracks.ts` from the settled stream's
trajectories — the card shows WHERE, never prose advice:

- The card is a CANVAS painted by `tipMapPainter.ts` through the replay
  renderer's own 2D facilities. The viewport is the REAL map rectangle
  from the baked `minimaps.json` when it knows the map: the game's own
  minimap art at full strength underneath, the 10x10 game grid on top,
  north up. Unknown maps fall back to a fitted box of the window's own
  points and drop the grid-cell label — the map art goes with it (the
  designed dark-sea grid stands in). The art/bounds loaders try the pack
  cache first and fall back to the bundled same-origin copies.
- The track window is the LAST MINUTE before the flagged moment (clamped
  at battle start), never the whole battle — a full-battle track is
  unreadable at card size. Rostered ships are drawn when the arena
  broadcast exists (its side table decides ally/enemy/self) — every OTHER
  entity renders side-neutral when it does not (the recorder's own row
  still draws as self), and the recorder's own track survives even when
  its roster row is missing (a join gap never drops the marker's track);
  ships sunk before the window are absent, and a track ends at its wreck
  when the ship sank mid-window. Long paths stride down to a per-ship
  stride target, keeping the endpoint.
- Every ship renders as the replay renderer's OWN HUD class glyph
  (`drawShipGlyph`, tinted by team: white recorder, green allies, red
  enemies) rotated to the hull's yaw at the window's end, with a small
  chevron at the bow pointing along the heading. The flagged own pose
  carries an accent ring; the nearest-enemy snapshot a hollow red ring
  around its glyph.
- The head names the WHEN (battle clock), the WHAT (category), and the
  WHERE (the marker's grid cell over the real bounds, e.g. "E6"; hidden
  when no real bounds exist or the own-ship marker is missing). The
  screen-reader live region reads the same three facts as text.
- A tip renders head-only when there is NO track slice at all (the AI
  report landed before any parse produced one, or the parse failed): no
  map, no cell, no invented geometry. A live-decoded slice without a map
  name still draws the fitted-box map — just without the real-map art or
  the cell.
- Plot payloads are pure data (no i18n, no Vue); every slicing rule is
  pinned in `tipTracks.test.ts`.

Below the situation cards sits the AI report's own ANALYSIS CHART (the
same ruler + keyframe-diamond + score-track grammar as `ReportTimeline`,
at card scale), spanning exactly the situation cards' outer edges (a
single-card battle spans that card):
the BattleLogic team-score timeline drawn as two lines (own side in the
success ink, enemy in the error ink) over the battle horizon, one
tone-colored keyframe diamond per flagged moment riding the chart's top
edge, and a leader line from each situation card down to its diamond —
so every tip reads against how the score was evolving. When the recorder's
team cannot be attributed (no isSelf / recorder-vehicle join), both lines
degrade to a muted ink instead of guessing sides. The disclaimer
footer is gone (2027-01-01 review) — the chart replaces it. Each situation card also prints both
teams' score AT the flagged moment above the map (own side in the success
ink, enemy in the error ink, the ceiling muted — "735 : 607 / 1000"),
resolved from the decoded BattleLogic score timeline (pinned to client
15.11.x; the decoder seeds conservatively from the entity-create state, so
some non-domination modes may simply never carry a score). Modes without a
score — or unpinned client versions — show no score row, never a fabricated
one.

## 6. Presentation

The dock is a SIBLING of the tab panel inside `.live-view__body`, not a
child of it: the panel clips its overflow and owns a stacking context, and
the share-shot pipeline renders the panel root — outside it, the card is
never cut off and never lands in a copied image.

- Centred on the body's content: the dock's left and right insets are the
  two tab panels' own body insets (pinned by a styles contract test).
- The card spans the dock row's FULL content width (also pinned by the
  styles contract test) — it reads as part of the page, not a floating pill.
- The figures render as metric tiles (icon + figure + label); cleared
  baseline dimensions carry a trend icon, achievements an award icon, and
  the AI block a bot icon. Type sizes run one step above the app's usual
  card body so the numbers read at a glance.
- A fixed gap above the body's bottom edge; a scrolling card body for the
  situation cards, so the roster is not shifted.
- The dock row lets the pointer through; only the card takes it, so the
  roster beneath stays scrollable and clickable.
- The card always contains: battle damage and frags, cleared baseline
  dimensions (praise with a baseline only), achievements (if any), and the
  AI block (loading, unavailable, or ready). The same-mode same-ship
  history (battles, average damage, average ships sunk, historical PR when
  defined) rides the card's hover hint and the live region. NO mascot —
  the representative piggy was removed outright on the 2027-01-01 review
  (module, assets, attribution entry and the locales' piggy strings with
  it).
- Titles: `In form` / `Strong game` / `Highlight game` / `Keep going`;
  the encourage tone gets the heart icon and the praise tiers the sparkles
  icon. The NEUTRAL report is UNTITLED — no headline chip, no explanation
  line, figures only (the 2027-01-01 review).
- Both time axes — the card's tip axis and the AI report's timeline — close
  with the same battle-event row: zone captures and flips as side-colored
  dots (own side green, enemy red) and notable sinkings (carriers and
  tier-XI battleships) as info-tone hollow rings. One derivation module
  (`features/replay/battleEvents.ts`) and one label module
  (`features/replay/battleEventHints.ts`) feed BOTH rows, so the same event
  reads the same everywhere, and a late event stretches the tip horizon a
  little instead of overflowing it (the 2027-01-02 request: mark the
  battle's events on the timeline). On the card the row rides the tip
  axis, so it shows only when the AI block is ready with at least one tip;
  the AI report's timeline always renders it, clipped to the selected
  player's horizon.
- The × closes this battle's card (a borderless ghost button, vertically
  centred on the title row — the 2027-01-02 feedback); the next settled
  replay re-arms it.
- Screen readers get the whole message from the dock's own live region:
  title (praise/encourage only — the neutral report is untitled), the
  supportive line (encourage), battle figures, the same-mode same-ship
  history reference (with PR when defined), cleared dimensions, achievements,
  and the AI status or every tip (time, category, the grid cell when a
  real-bounds view and the marker exist, and the both-teams score when the
  stream carried a score timeline). Visible text is hidden from assistive
  technology and the × sits outside the region.

## 7. Preference and consent

`kudosEnabled` (`stores/statsPrefs.ts`) ships ON; its Settings → Stats label
is "Post-battle review". Switching it off hides the card, arms no new
baseline and keeps the settled replay from being decoded for the card or
sent for an AI review. The card only reads the player's own career and local
replay and asks for no external credentials; the career endpoints are the
stats endpoints the water table already reads. It is not a versioned
onboarding-registry question; it still renders as a plain pref row in the
onboarding wizard's preferences step, exactly like the other display prefs.

## 8. Non-goals and later work

- Free-form generative-LLM coaching (the card uses the published local ONNX
  decision/movement models only).
- Career-best detection ("your highest damage in this ship") and the XP
  line (after the career definition is verified).
- Using the AI's "suspected misplays" for coercion, shaming, teammate
  ranking, or public call-outs — the feature is private to the player and
  display-only.
