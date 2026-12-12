# BRIEF — WebUI: shared-top brace display + screen-scheme picker

You are implementing the WebUI half of a two-PR feature wave in the WoWSP repo.
Work ONLY inside this worktree (branch feat/calibration-shared-top-ui). The Rust backend
half is handled by a peer agent in a different worktree — do NOT touch packages/app/**.
Your file domain: packages/webui/** and res/i18n/** only. Never commit this BRIEF.md (leave
it untracked).

MANDATORY RULES (from the repo AGENTS.md, binding):
- Never push --force; no tags; master untouched.
- Commits: "<gitmoji> <Capitalized English summary ending with .>" — no colon prefixes, no
  CJK in the summary. e.g. "✨ Show the shared anchor top and the screen scheme picker."
- PR title = same gitmoji format. Create the PR with gh pr create and REPORT the PR number.
  Do NOT merge — the orchestrator merges after cross-review.
- i18n: nested keys only (dotted JSON keys are rejected by scripts/check_i18n.py); every
  locale dir under res/i18n/locales/ must carry key parity with the en-US baseline and
  identical {placeholder} sets.

## Feature context (owner directive, translated)
The settings page 游戏内显示校准
(packages/webui/src/components/settings/sections/OverlayCalibrationSection.tsx) lists
per-client Tab-anchor calibrations with independent PvP / PvE rows. Three owner-directed
changes:

### 1. SHARED TOP DISPLAY ("brace" unification)
The backend now stores ONE shared header-band top + height per screen scheme, used by both
battle classes; each class keeps its own LEFT origin. Rework the client card accordingly,
modeled on the ship-attribute card's consumables group
(packages/webui/src/components/ships/ShipDetailModal.tsx ConsumablesCard +
ShipDetailModal.scss .specs-consum__* — the rounded left-edge brace arc + centered lead key
spanning a group): the two class rows sit in ONE group whose lead column carries the SHARED
TOP value (a small key chip reading the top number, tooltip explaining the two classes share
the header-band top) with the brace arc spanning both rows when they share the top;
per-class chips then show the LEFT ORIGIN (x=…) + width×height + rows + teams + state
badges. When a class carries its own top override (manual draws), that row shows its own top
chip and the brace renders open/dimmed for it (mirror the is-hidden pattern: keep layout,
change visibility/emphasis). Keep the existing HkTag chip language, the edit buttons, and
the hint/tooltip conventions.

### 2. SCREEN-SCHEME PICKER (standard dropdown with real layout drawings)
A new row at the top of the calibration HkSettingsGroup — label 屏幕方案 (screen schemes) +
an HkSelect listing every known monitor-layout scheme. Requirements from the owner:
- Options are TALLER than standard (~2×) and each actually DRAWS the scheme's monitor
  arrangement, like the Windows display-settings panel: scaled rectangles positioned by
  their origins inside a normalized bounding box, each rectangle with its 1-based NUMBER
  centered (primary monitor = 1, remaining monitors sorted by left/top = 2..n).
  Display-only — NO dragging, NO pan/zoom; a small purpose-built inline SVG glyph per row is
  the right weight here (evaluate hikari's HkBoard per its typings in
  node_modules/@celestia-island/hikari/dist/types/components/HkBoard.d.ts and document in
  the PR why the canvas board does not fit a ~48px dropdown row; use it only if it
  demonstrably fits).
- Row content: the glyph + a label (e.g. "单屏 · 2560×1440" style; compose from monitor
  count + primary resolution; localize through i18n) + badges: 当前 (active) when
  scheme.active, 默认 (default) when scheme.default.
- The select's modelValue MIRRORS the active scheme (one-way — the hardware dictates the
  layout, the app cannot switch it): clicking another row closes the panel without changing
  the selection. Each row carries an inline delete affordance (icon button, stopPropagation
  so it never selects) that calls the delete RPC; the ACTIVE scheme's delete button renders
  disabled with a tooltip (the poller would re-record it within one beat). After a delete,
  refresh the list from the event/store.
- A new Pinia store packages/webui/src/stores/screenSchemes.ts: holds the scheme list,
  fetches via the list RPC on first use, listens once to the backend event, and exposes the
  latest event payload. Mount the event listener app-wide in
  packages/webui/src/components/layout/AppShell.tsx next to the ManualLocateOverlay mount
  (~line 596).
- NEW-SCHEME TOAST: when an event arrives with added != null, fire useToast() (info or
  success tone) — hikari's toast stack already renders top-right (fixed top 4rem /
  inset-inline-end), no placement work needed. Text via i18n, e.g. zh-CN "检测到新的屏幕方案，
  已为它记住一份校准缓存" / en-US "New screen scheme detected — a calibration cache was
  recorded for it."

### 3. API/RPC mirrors
Types in packages/webui/src/api/modules/replay.ts, RPC keys in packages/webui/src/rpc.ts,
api wrappers next to fetchOverlayCalibrationList (~line 1466). The backend contract is
FIXED — implement exactly:
- ScreenSchemeMonitor { left: number; top: number; right: number; bottom: number; dpi:
  number; primary: boolean }
- ScreenSchemeInfo { fingerprint: string; monitors: ScreenSchemeMonitor[]; createdAtMs:
  number; lastSeenMs: number; active: boolean; default: boolean }
- CalibrationEntryInfo: field screen REMOVED; new topOverride: boolean and effectiveTop:
  number; all other fields unchanged (class, gameOrigin, gameSize, certified, manual,
  suspect, stablePresses, rosterRect, rowCenters, teamSplit, teamSizes).
- CalibrationSchemeInfo { screen: string; gameSize: [number, number]; styleBits: number;
  sharedTop: number; sharedHeight: number; pvp: CalibrationEntryInfo | null; pve:
  CalibrationEntryInfo | null }
- CalibrationClientInfo { clientKey: string; kind: string; schemes: CalibrationSchemeInfo[];
  updatedAtMs: number | null }
- ScreenSchemesEvent { schemes: ScreenSchemeInfo[]; added: string | null }
- RPC additions: overlay_screen_scheme_list: "overlay_screen_scheme_list",
  overlay_screen_scheme_delete: "overlay_screen_scheme_delete" (delete takes { fingerprint
  }), api wrappers fetchScreenSchemes() / deleteScreenScheme(fingerprint),
  listenScreenSchemes(handler).
Update EVERY existing consumer of the changed DTOs (grep CalibrationClientInfo /
CalibrationEntryInfo / overlayCalibration in packages/webui/src — at minimum
OverlayCalibrationSection.tsx + its test fixtures; check stores/manualLocate.ts uses its own
type and stays untouched).

## Where things live (read these first)
- packages/webui/src/components/settings/sections/OverlayCalibrationSection.tsx (+ .scss,
  + .test.tsx) — the section to rework
- packages/webui/src/api/modules/replay.ts — DTO mirrors ~lines 333-380, api wrappers ~1466+
- packages/webui/src/rpc.ts — RPC map ~line 104
- packages/webui/src/components/layout/AppShell.tsx — global listener mount
- packages/webui/src/components/ships/ShipDetailModal.{tsx,scss} — the brace pattern to
  mirror
- node_modules/@celestia-island/hikari/src/components/HkSelect.tsx — HkSelect supports a
  default slot REPLACING the option rows; when you supply custom rows you must replicate the
  row anatomy for keyboard nav: class "hk-select-option" + data-select-index + data-checked
  + data-highlighted + onPointerenter highlighting (copy the exact attribute set from that
  source). The section already uses HkTag/HkButton/HkSettingsGroup/HkSettingsHint/useToast
  from hikari.
- res/i18n/locales/<locale>/settings.json — 11 locales: ar-SA de-DE en-US es-ES fr-FR ja-JP
  ko-KR pt-BR ru-RU zh-CN zh-TW. Author en-US + zh-CN carefully; translate the other nine
  faithfully (keep technical terms like PvP and bare numbers verbatim; zh-TW in Traditional).
  Suggested key block under settings.*: screenSchemes (label), screenSchemesDesc (hint),
  screenSchemeDefault, screenSchemeActive, screenSchemeDelete, screenSchemeDeleteActiveHint,
  screenSchemeAddedToast, screenSchemeCount (e.g. "{n} 台显示器"), overlayCalibrationFieldTop
  (shared top), overlayCalibrationFieldLeft (left origin), overlayCalibrationTopSharedHint —
  final naming is yours but keep the overlayCalibration* family consistent.
- Existing tests to keep green: OverlayCalibrationSection.test.tsx (its fixtures must move
  to the new scheme-nested shape; add coverage: brace renders when both classes share the
  top / opens on an override; scheme select renders glyphs + badges; delete button stops
  propagation; active scheme delete disabled; added-toast fires on the event). Follow the
  existing test style in that file (they mock the api module).

## Verification gates (3-round loop: analyze → improve → verify, any failed round restarts the count)
1. pnpm install in the worktree (global store, fast).
2. pnpm --filter ./packages/webui typecheck  (tsc --noEmit)
3. pnpm --filter ./packages/webui test  (vitest run)
4. pnpm --filter ./packages/webui lint  (oxlint)
5. python scripts/check_i18n.py  (repo root — parity across all 11 locales)
6. Re-read your final diff end-to-end before committing.

## Commit / PR
Commit in gitmoji format (body bullets for detail), push -u origin
feat/calibration-shared-top-ui, gh pr create with title "✨ Show the shared anchor top and
the screen scheme picker." and a body explaining: the brace unification display, the scheme
dropdown (glyph anatomy, one-way selection, delete semantics + active refusal), the toast
path, the HkBoard-vs-SVG decision, and the wire-contract note that this PR depends on the
backend PR (feat/overlay-anchor-screen-schemes) which defines the RPC/event surface.
REPORT: the PR number, the verification evidence (command outputs summarized), and any
contract deviations (should be none).
