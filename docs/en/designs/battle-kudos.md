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

Random battles and ranked still compare against the player's OWN career
average first; every other mode has no matching career bucket, so the card
falls back to the neutral supportive voice there (see 2.2).

## 2. Evaluation rules

### 2.1 With a personal baseline (random, ranked)

| Dimension | Battle figure | Baseline | Clears when |
| --- | --- | --- | --- |
| Damage | `SelfStatsModel.damage` (the settled replay's BattleResults) | the player's average damage on that ship, in that battle type | ≥ 1.25 × the average |
| Ships sunk | `SelfStatsModel.frags` | the player's average ships sunk on that ship, in that battle type | ≥ 1.25 × the average AND at least one whole ship over it |

The frags rule carries the second clause because the ratio alone calls one
kill on a 0.2-average ship a 5 × game.

Baseline gate: the battle type's bucket needs at least **10 career battles**
before it may back a claim. Random battles read the ship's random-battle
counters, ranked its three ranked splits combined.

- At least one dimension clears → `praise`, tiered `good` / `great` /
  `stellar` by the strongest ratio (1.25× / 1.5× / 2×).
- A valid baseline with nothing clearing → `encourage`, source `baseline`;
  the battle's damage and frags are still shown, with no ranking of how far
  short the player fell.
- A valid baseline whose own row failed to join the settled results
  (`selfSettled` false) → no baseline comparison; evaluate on the no-baseline
  path and mark the battle figures with `~`.

### 2.2 Without a personal baseline (other modes, baseline failure, or unavailable)

The review takes the NEUTRAL supportive voice (source `default`) — and the
AI whole-game agreement score is deliberately NEVER a tone signal anywhere:

- It measures agreement with model-expected decisions, not performance.
  A 199k-damage PvE game must not read as "keep going" just because the
  PvP-trained models disagree with PvE routing; the models have blind spots
  in every mode the training corpus does not cover (asymmetric, co-op,
  operations, brawls).
- The score stays on the card as informational context beside the tips
  ("AI agreement {score}% · data coverage {coverage}%"), with the standing
  note that it is not a verdict and not a long-term player rating.

The AI evidence still drives the tips block; only the praise/encouragement
voice is off-limits to it.

### 2.3 Achievements never decide the tone alone

The battle's heroic and honorable **achievements** are listed as supporting
lines, but they never flip the voice on their own: only the baseline
comparison (for random/ranked) chooses praise vs encouragement. The
detonation medal (`PCH019_Detonated`) is excluded — it is issued to the ship
that blew up and does not belong on an encouragement card.

## 3. The baseline is pre-battle by construction

WG ingests a finished battle into the career totals within minutes. A
baseline read AFTER the battle would therefore contain the battle being
evaluated.

The card avoids that: `stores/battleKudos.ts` freezes the baseline while the
battle is still running and only for random/ranked. Every other battle type
sends no baseline request at all.

The career itself is read by the lean `lookup_player_ship_mode_stats`
command, built for this card. It asks WG for the battle type's own documents
and nothing else — the `pvp` document for random battles, the three `rank_*`
ones for ranked — with no official-API racer, no ship names, no PR, and no
cache in either direction. Every requested document is required: a failed or
missing document fails the read alike. The read is queued through the shared
query pipeline.

The cluster the lookup runs under is the one the page currently resolves for
the battle. When it moves under a running battle, the store re-arms under the
new cluster and drops the earlier attempt: another cluster may host a
same-nickname account whose career is not this player's.

Per-battle cost:

| Part | When | Extra request / compute |
| --- | --- | --- |
| Baseline (random/ranked only) | While the battle runs, roster landed, pref on | one account resolve (usually cached) + one random-battle document or three ranked documents |
| Settled result parse | The page's poll finds the new replay | one authoritative self-stats parse (shared by both tabs) |
| AI review | Every settled battle with pref on and an AI runtime in this build | one `decision_static_report` (shares the AI battle report's backend scoring cache; seconds-scale CPU on a cold replay) |

## 4. Lifecycle

| Moment | Trigger | What happens |
| --- | --- | --- |
| Arm | every arena poll refresh and every cluster change (`useLiveKudos`, idempotent per battle and cluster) | freeze the personal baseline for random/ranked only; other modes skip it |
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

The card always carries the note that these are suspected issues from the
local AI model reading the replay, for reference and not a verdict.

## 6. Presentation

The dock is a SIBLING of the tab panel inside `.live-view__body`, not a
child of it: the panel clips its overflow and owns a stacking context, and
the share-shot pipeline renders the panel root — outside it, the card is
never cut off and never lands in a copied image.

- Centred on the body's content: the dock's left and right insets are the
  two tab panels' own body insets (pinned by a styles contract test).
- The card spans the dock row's FULL content width (also pinned by the
  styles contract test) — it reads as part of the page, not a floating pill.
- The battle's representative piggy anchors the card's left edge, picked
  per card state: praise celebrates with a background-removed community
  sticker from the PigHub image library (attribution in Settings →
  Supporters & credits), encouragement speaks as the app's own piggy
  mascot, and the loading face waits (see `features/replay/reviewPiggy`).
  The sticker set is deliberately small — only cutouts that survived
  adversarial asset review ship (≤ 420 px RGBA webp under `src/res/piggy/`,
  with a contract test pinning every pool entry to a real file); the pick
  is stable per battle.
- The figures render as metric tiles (icon + figure + label); cleared
  baseline dimensions carry a trend icon, achievements an award icon, and
  the AI block a bot icon. Type sizes run one step above the app's usual
  card body so the numbers read at a glance.
- A fixed gap above the body's bottom edge; a scrolling card body for the
  situation cards, so the roster is not shifted.
- The dock row lets the pointer through; only the card takes it, so the
  roster beneath stays scrollable and clickable.
- The card always contains: the piggy, title, praise/encouragement line
  (encourage only), battle damage and frags, cleared baseline dimensions
  (praise with a baseline only), achievements (if any), and the AI block
  (loading, unavailable, or ready).
- Titles: `In form` / `Strong game` / `Highlight game` / `Keep going`; the
  encourage tone gets the heart icon, the others the sparkles icon.
- The × closes this battle's card; the next settled replay re-arms it.
- Screen readers get the whole message from the dock's own live region:
  title, supportive line, battle figures, cleared dimensions, achievements,
  and the AI status or every tip (time, category, and the grid cell when a
  real-bounds view and the marker exist). Visible text is hidden from assistive technology and
  the × sits outside the region.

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
