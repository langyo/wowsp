"""Batch-capture localized UI screenshots for docs/<lang>/screenshots.

Drives the running WoWSP app through the dev-only test control server
(same transport as test_smoke.py): switches the UI language AND the colour
mode via localStorage + reload, navigates to each view (sidebar-link clicks
where possible, history navigation for query URLs), and interacts where it
helps (opens a replay on the 3D map, URL-jumps a player lookup, selects a
mod). Captures then come from the WebView2 DevTools protocol
(scripts/visual/cdp.py) — NOT from the native window.

Why renderer-side capture: the gallery must be one pixel size on every
machine and must show only app content. A native window capture inherits the
display's DPR, the invisible resize border (which shipped as a 13px black
band down the left edge of all 128 files), and whatever the OS cursor happens
to hover. CDP pins the CSS viewport and DPR with
`Emulation.setDeviceMetricsOverride` and renders with
`Page.captureScreenshot`, so the PNG is exactly `viewport × DPR` regardless
of the monitor, carries no window chrome, and cannot contain a hover
tooltip. Nothing is resized, raised or focused: the app window may stay
minimized or covered while the rig runs.

Theme matrix: every view is captured twice — **light** (the docs default,
the plain `<stem>.webp` name the markdown references) and **dark**
(`<stem>.dark.webp`). The markdown then carries a pair of images with the
fragment convention GitHub and lagrange render (see the guides):
`#gh-light-mode-only` / `#gh-dark-mode-only`, so one file serves light and
dark readers without JavaScript.

Waiting is deterministic AND data-aware: /eval is fire-and-forget, so this
script runs a tiny local HTTP listener and evals in-page pollers that ping
it once a DOM readiness condition becomes true (see Signals.wait_for). The
conditions for the request-backed views require the DATA, not just the
shell — the dashboard waits for its per-ship section (fed by the WG API
round-trips; the cached cold-start frame alone is not enough), the player
lookup waits for a resolved career card WITH ship rows and no pending row,
the mod hub waits for catalog rows (a network fetch) before selecting one,
and the replay waits for the parsed 3D stage instead of a blind sleep. A
view that never fills in still falls back to a plain capture once the
timeout expires, and the log says so.

The raw PNGs land in %APPDATA%/WoWSP/screenshots/; this script then converts
them to WebP under docs/<lang>/screenshots/.

Prerequisites:
    1. The app must be running with the test harness AND a CDP port:
           WOWSP_CDP_PORT=9223 cargo tauri dev --features test-harness
       (PowerShell: $env:WOWSP_CDP_PORT=9223; then the same cargo command.)
    2. A game install with replays + a bound account (the real dev
       appdata) so the views render meaningful data.
    3. Pillow for the WebP conversion step (scripts/requirements.txt), and
       the `websockets` package for CDP.

Usage (from the repo root):
    python scripts/visual/shoot_docs.py                     # everything
    python scripts/visual/shoot_docs.py --locales en-US ja-JP
    python scripts/visual/shoot_docs.py --themes light      # light only
    python scripts/visual/shoot_docs.py --viewport 1440x900 --dpr 2
    python scripts/visual/shoot_docs.py --skip-capture      # convert only
    python scripts/visual/shoot_docs.py --skip-convert      # capture only
"""
from __future__ import annotations

import argparse
import http.server
import json
import shutil
import socket
import sys
import threading
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from driver import WowspDriver, raw_screenshot_dir as raw_capture_dir  # noqa: E402

# ── capture plan ────────────────────────────────────────────────────────

# app UI locale → docs language folder it feeds.
LOCALES: dict[str, str] = {
    "en-US": "en",
    "zh-CN": "zh-CN",
    "zh-TW": "zh-TW",
    "ja-JP": "ja",
    "ko-KR": "ko",
    "ru-RU": "ru",
    "fr-FR": "fr",
    "es-ES": "es",
}

# (theme-mode value persisted to `wowsp-theme-mode`, output filename suffix,
# human label). Light is the documentation default and keeps the plain
# `<stem>.webp` name — a doc that ships a single image references it and the
# dark variant stays optional. Dark lands beside it as `<stem>.dark.webp`.
THEMES: list[tuple[str, str, str]] = [
    ("light", "", "light"),
    ("dark", ".dark", "dark"),
]

# A career card carrying REAL numbers rather than em dashes. `hidden_profile`
# is the same flag the app derives when the WG payload has no statistics.pvp,
# and the endpoint flips between a full and a partial payload several times a
# minute — so the stats views use this as a quality gate: re-issue the view
# until a full payload lands (bounded), instead of shipping a card of dashes
# or waiting indefinitely on a broken endpoint.
CAREER_DATA = (
    "(function(){"
    "if(document.querySelector('.stats-card .hk-tag--danger'))return false;"
    "var n=document.querySelector('.stats-card__battles-total');"
    "if(!n)return false;"
    "var t=(n.textContent||'').replace(/[^0-9]/g,'');"
    "return t.length>0 && Number(t)>0;"
    "})()"
)

# Per-view capture plans — every view gets its OWN way of getting there and
# its OWN recognition of "this page is up and its data landed". Generic keys:
#   route      sidebar-style navigation target (query URLs go through
#              goto_url(); absent when the view opens bespoke, see "open").
#   open       bespoke opener fn(d, sig, label) — for views a URL can't
#              reach (the desktop settings MODAL — the /settings route is
#              the phone-layout page).
#   ready      JS condition: the page is THE page we want, with its data.
#   extra      post-readiness interaction fn(d, sig, label) (open a replay,
#              pick a mod, switch the settings section...).
#   post_ready JS condition checked after `extra` (the interaction's own
#              result landed).
#   settle     extra seconds after post_ready (3D streaming etc.).
#   timeout    readiness budget (generous: cold locale loads compile Vite
#              chunks and the WG API round-trips run ~6 s each).
VIEWS: list[dict] = [
    # .dash-ship-table__row is the REAL data signal: the content shell, the
    # KPI card and the section wrappers all render (with an empty note)
    # before the WG round-trips land — a shell-only condition matches a
    # "0 ships · 0 battles" frame. A table row only exists with loaded
    # ships, and the donut proves the distribution block drew.
    #
    # NOTE on the career card: its battle total is a BETTER signal than the
    # ship lists (they come from different requests), but it is not always
    # obtainable — a privacy-hidden profile, or a WG endpoint outage, leaves
    # the card at "—" while the ship lists still render. That is why it is a
    # QUALITY gate (retry until the payload is full) rather than a readiness
    # gate (wait forever): the endpoint flips several times a minute.
    {
        "stem": "dashboard",
        "route": "/",
        "ready": "document.querySelector('.dashboard-view__content') !== null"
                 " && document.querySelector('.dash-ship-table__row') !== null"
                 " && document.querySelector('.dashboard-view__dist .hk-donut') !== null",
        "quality": CAREER_DATA,
        "timeout": 180.0,
    },
    # The career card exists only after the request resolved, the pending
    # row must be gone, and a ship row proves the per-ship list rendered
    # from that result. NOTE: the card's battle total is NOT a usable gate
    # here — for a privacy-hidden profile (hidden=true) the WG endpoints
    # answer the ship lists but leave the career totals empty, so the card
    # legitimately renders "—". Requiring a figure would wait forever.
    #
    # The WG endpoint also just FAILS outright some minutes (a 60s timeout
    # in the app's transport logs leaves the view with no pending row and no
    # result). capture_view's own re-attempt re-issues the search through
    # goto_url's bounce, so the budget here stays modest: a permanently
    # broken endpoint falls through to a frame of em dashes rather than
    # stalling the whole run.
    {
        "stem": "lookup",
        "route": "/lookup?name=langyo&realm=asia",
        "ready": "document.querySelector('.lookup-view__result') !== null"
                 " && document.querySelector('.lookup-view__pending') === null"
                 " && document.querySelector('.lookup-view__shiplist .lookup-view__ship') !== null",
        "quality": CAREER_DATA,
        # A failed WG query leaves the page with no pending row and no result;
        # sitting out a long budget on that dead page is pure waste. The
        # shorter timeout makes the retry loop turn over quickly instead, and
        # the quality_budget below still bounds the total.
        "timeout": 60.0,
        "quality_budget": 420.0,
    },
    # tech-tree is the default mode; .ship-card only exists in grid mode.
    {
        "stem": "ships",
        "route": "/ships",
        "ready": "document.querySelector('.tech-tree-v3:not(.tech-tree-v3--empty), .ship-card') !== null",
        "timeout": 120.0,
    },
    # Docs show the STANDBY guide, so recognition requires it: a live
    # battle would render a roster instead (never ship that into docs).
    {
        "stem": "live",
        "route": "/live",
        "ready": "document.querySelector('.live-view') !== null"
                 " && document.querySelector('.live-idle-guide') !== null",
        "timeout": 60.0,
    },
    # .replay-card means the replay scan finished; the 3D stage is opened
    # (and awaited) by extra/post_ready below.
    {
        "stem": "replay",
        "route": "/replay",
        "ready": "document.querySelector('.replay-card') !== null",
        "extra": "open_first_replay",
        # The results pill no longer owns a loading face (the WINDOW does), so
        # the stream-settled signal is the meta header's decode attribute.
        # The decoded stream alone is not a docs shot: the map's HUD (score
        # strip, recorder plaque, minimap) mounts with the 3D stage, and a
        # capture that beats it is a bare map — so require all four.
        "post_ready": "document.querySelector('.replay-view__detail') !== null"
                      " && document.querySelector('.replay-view__meta[data-replay-decode=\"settled\"]') !== null"
                      " && document.querySelector('.holo-map__scorebar-wrap') !== null"
                      " && document.querySelector('.holo-map__shipcard') !== null"
                      " && document.querySelector('.holo-map__minimap') !== null",
        "settle": 6.0,
        "timeout": 120.0,
    },
    # The tactics board's root is .tac-page (the old .tactics-view selector
    # never matched — the view only got captured after the timeout).
    {
        "stem": "tactics",
        "route": "/tactics",
        "ready": "document.querySelector('.tac-page') !== null"
                 " && document.querySelector('.tac-workspace__stage') !== null",
        "timeout": 90.0,
    },
    # The catalog is a network fetch; .mod-row means it arrived. The foot
    # interaction selects the first row; the detail pane's title proves the
    # pane populated.
    {
        "stem": "resources",
        "route": "/resources",
        "ready": "document.querySelector('.resources-view') !== null"
                 " && document.querySelector('.mod-row') !== null",
        "extra": "open_first_mod",
        "post_ready": "document.querySelector('.mod-detail__name') !== null",
        "settle": 1.5,
        "timeout": 120.0,
    },
    # DESKTOP settings is the MODAL opened by the title-bar gear (the
    # /settings route is the phone-layout page — capturing it on a desktop
    # window shows a phone surface embedded in the content column, which is
    # exactly the "why is settings not a second-level window" report). The
    # modal lands on the LAST section used, so extra clicks the Appearance
    # rail entry (data-section is the stable, unlocalized handle) and
    # post_ready proves that section is active with its theme cards drawn.
    # Kept LAST: the modal blocks the chrome, and the next session starts
    # with a reload anyway.
    {
        "stem": "settings",
        "open": "open_settings_modal",
        "ready": "(function(){var el=document.querySelector('.hk-modal-content.hk-settings-host');"
                 "if(!el)return false;"
                 "var s=getComputedStyle(el);"
                 "if(s.display==='none'||s.visibility==='hidden'||parseFloat(s.opacity)<0.5)return false;"
                 "var o=el.closest('.hk-modal-overlay');"
                 "if(o){var so=getComputedStyle(o);"
                 "if(so.display==='none'||parseFloat(so.opacity)<0.5)return false;}"
                 "return true;})()",
        "extra": "open_settings_appearance",
        "post_ready": "document.querySelector('.hk-settings__rail-item.is-active[data-section=\"appearance\"]') !== null"
                      " && document.querySelector('.settings-modal__themes') !== null",
        # No route of its own (it is a modal over whatever was on screen), so
        # the gate is the modal's own content root — without it a modal that
        # never opened would save the previous view under settings.webp.
        "gate": "document.querySelector('.hk-modal-content.hk-settings-host') !== null",
        "settle": 1.5,
        "timeout": 60.0,
    },
]

# Fixed settle after the readiness condition fires (animations, lazy panels,
# charts drawing themselves).
POST_SETTLE = 2.0

# Every capture must land at ONE pixel size (docs images are a set). The rig
# derives this from --viewport × --dpr; a mismatch means the emulation
# override did not apply, which would ship a tile different from the rest.
EXPECT_SIZE: tuple[int, int] | None = None

# How old a raw capture may be and still be converted. A 144-frame run with a
# slow WG endpoint can take many hours, so this is deliberately wide; its job
# is only to exclude files left by a PREVIOUS rig (nineteen days, in the case
# that motivated it), never to police the current run.
STALE_CAPTURE_HOURS = 36.0

# True once the Vue app has mounted (index.html dismisses #loading-screen).
MOUNTED = "document.querySelector('#loading-screen.hidden, .sidebar') !== null"

# True once the DASHBOARD has actually committed — not merely once the URL
# says "/". pushState rewrites the URL synchronously, so the URL is true
# before the lazy route chunk resolves; the dashboard's own content root is
# the earliest proof the view swapped in.
HOME_LANDED = (
    "location.pathname === '/'"
    " && document.querySelector('.dashboard-view__content') !== null"
)

# True while no title-bar loading chip is up. The dashboard's WG round-trips
# and the lookup's search both surface there; a screenshot taken while one
# is visible would capture a half-loaded view.
LOADING_CLEAR = (
    "document.querySelector('.titlebar-loading-slot .hk-persistent-toast') === null"
)

# Blocking consent cards never auto-dismiss and belong to no view: the
# pre-launch mod-conflict gate (ModConflictToast -> hikari's blocking-toast
# host) parks a red ask-to-resolve card over the map HUD whenever the game
# install has mod problems. A docs capture that keeps it ships that card as
# part of the UI (the retry-locale refresh did exactly that for ja/ru/zh-CN).
# The dismiss action is the card's SECOND button (知道了 / Cancel); answering
# latches the session, so one click per locale/theme pass keeps every later
# view clean.
BLOCKING_CARD_DISMISS = (
    ".hk-blocking-toast-card .hk-blocking-toast-actions button:last-child"
)

# Persistent title-bar toasts (upstream fault, slow stream, external-service
# failure, autosave) are transient environment state, not product UI, and they
# sit in the title bar's centre band where no other probe looks — one whole
# ru-dark pass shipped with a 'Сбой внешнего сервиса' chip in all eight frames.
# Only the dismissible ones carry the ✕ sibling button.
TITLEBAR_TOAST_DISMISS = ".hk-persistent-toast__dismiss"


def clear_titlebar_toasts(d: WowspDriver, seconds: float = 1.0) -> None:
    """Dismiss persistent title-bar toasts (up to a few at a time).

    Loop-clicks every dismiss button in the stack for `seconds`; a no-op when
    none is up.
    """
    deadline = time.monotonic() + seconds
    while True:
        for index in range(4):
            d.click(TITLEBAR_TOAST_DISMISS, index)
        if time.monotonic() >= deadline:
            break
        time.sleep(0.2)


def clear_blocking_cards(d: WowspDriver, seconds: float = 1.0) -> None:
    """Answer blocking consent cards (dismiss) for `seconds`, so none lands
    in a shot.

    Time-budgeted on purpose: the mod-conflict gate is raised by a scan that
    finishes SECONDS after a reload (the shell remounts per locale/theme
    switch), so a single click at navigation time is too early — the card
    appears during the readiness wait and the capture keeps it. Clicking in a
    loop is harmless: the selector matches nothing when no card is up, and
    the first answer latches the session so later passes stay clean.
    """
    deadline = time.monotonic() + seconds
    while True:
        d.click(BLOCKING_CARD_DISMISS)
        if time.monotonic() >= deadline:
            break
        time.sleep(0.2)

# Dev-only chrome that must never appear in a docs capture: the title-bar
# subtitle (debug builds append the compile-time `branch:hash7` stamp, and
# the version chip is product noise in a screenshot) and the holographic
# perf HUD (Vite dev mode turns it on for every 3D view). Release builds
# ship neither, but the capture rig usually drives a dev build — pin the
# clean look here so no capture can leak a branch name or a 2 fps card.
CLEAN_CHROME_CSS = (
    ".hk-titlebar-subtitle, .hk-debug-float, "
    ".holo-perf-hud-root, .holo-perf-hud { display: none !important; }"
)


def clean_chrome(d: WowspDriver) -> None:
    """Strip dev-only chrome from the document (idempotent, per page load)."""
    d.eval(
        "(function(){var id='wowsp-docs-clean';"
        "if(document.getElementById(id))return;"
        "var s=document.createElement('style');s.id=id;"
        f"s.textContent={json.dumps(CLEAN_CHROME_CSS)};"
        "document.head.appendChild(s);})()"
    )


# ── headless capture setup ──────────────────────────────────────────────


def configure_viewport(d: WowspDriver, css: tuple[int, int],
                       device_scale: float) -> None:
    """Pin the CSS viewport + DPR every capture renders at.

    `Emulation.setDeviceMetricsOverride` is applied over CDP per capture, so
    the PNG is exactly `css * device_scale` on every machine and needs no
    native window involvement at all — the app window may stay minimized,
    another app may cover it, and the physical cursor is irrelevant.
    """
    d.set_viewport(css[0], css[1], device_scale)
    print(
        f"== capture viewport {css[0]}x{css[1]} CSS @ DPR {device_scale:g}"
        f" -> {int(css[0] * device_scale)}x{int(css[1] * device_scale)} px",
        flush=True,
    )


# ── readback channel ────────────────────────────────────────────────────


class Signals:
    """Tiny HTTP listener the webview pings — the only JS→Python channel.

    The control server's /eval never returns a value, so wait_for() evals
    an in-page poller that fetches this listener when its condition
    becomes true (or when its own attempt budget runs out).

    The listener answers on `localhost` (dual-stack) — the app's CSP
    allows connect-src http://localhost:* but NOT http://127.0.0.1:*.
    """

    def __init__(self) -> None:
        self._hits: dict[int, str] = {}
        self._cond = threading.Condition()
        self._token = 0
        hits, cond = self._hits, self._cond

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self) -> None:  # noqa: N802 - http.server API
                kind = "hit" if self.path.startswith("/hit") else "miss"
                try:
                    token = int(self.path.split("k=")[1])
                except (IndexError, ValueError):
                    token = -1
                with cond:
                    hits[token] = kind
                    cond.notify_all()
                self.send_response(204)
                self.end_headers()

            def log_message(self, *args) -> None:  # silence the default spam
                pass

        class DualStackServer(http.server.ThreadingHTTPServer):
            address_family = socket.AF_INET6

            def server_bind(self) -> None:
                self.socket.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 0)
                super().server_bind()

        srv = DualStackServer(("::", 0), Handler)
        self.port = srv.server_address[1]
        threading.Thread(target=srv.serve_forever, daemon=True).start()

    def wait_for(self, d: WowspDriver, cond_js: str, timeout: float, label: str,
                 quiet: bool = False) -> bool:
        """Eval an in-page poller for cond_js; True once it holds.

        `quiet` suppresses the miss messages: some probes (a URL check that is
        EXPECTED to be false) would otherwise print on every call.
        """
        with self._cond:
            self._token += 1
            token = self._token
        attempts = int(timeout / 0.25)
        poller = (
            "(function(){var n=0;(function p(){"
            "try{if(" + cond_js + "){"
            f"fetch('http://localhost:{self.port}/hit?k={token}',{{mode:'no-cors'}});"
            # two closing braces: if-block and try-block
            "return;}}catch(e){}"
            f"if(++n>={attempts}){{fetch('http://localhost:{self.port}/miss?k={token}',"
            "{mode:'no-cors'});return;}"
            "setTimeout(p,250);"
            "})();})()"
        )
        d.eval(poller)
        deadline = time.monotonic() + timeout + 5.0
        with self._cond:
            while token not in self._hits:
                remaining = deadline - time.monotonic()
                if remaining <= 0 or not self._cond.wait(remaining):
                    if not quiet:
                        print(f"   ?? {label}: no signal within {timeout:.0f}s (continuing)")
                    return False
            ok = self._hits[token] == "hit"
        if not ok and not quiet:
            print(f"   ?? {label}: condition not met within {timeout:.0f}s (continuing)")
        return ok


# ── session switching ───────────────────────────────────────────────────


def switch_session(d: WowspDriver, sig: Signals, ui_locale: str, theme_mode: str) -> None:
    """Persist UI/data language + theme mode, reload, wait until the app is
    back up and painting the requested colour scheme."""
    d.eval(
        "(function() {"
        f"localStorage.setItem('wowsp-ui-locale', {json.dumps(ui_locale)});"
        f"localStorage.setItem('wowsp-data-language', {json.dumps(ui_locale)});"
        f"localStorage.setItem('wowsp-theme-mode', {json.dumps(theme_mode)});"
        # hikari's own key too: its pre-boot restore picks it up, and the
        # app's authoritative `wowsp-theme-mode` re-applies right after.
        f"localStorage.setItem('hikari-theme-mode', {json.dumps(theme_mode)});"
        "localStorage.setItem('wowsp-onboarding-completed', 'true');"
        "location.reload();"
        "})()"
    )
    # The old page still has a .sidebar, so a poller eval'd immediately
    # would "hit" from the PRE-reload document and then die with it.
    # Wait out the unload so the poller lands on the fresh document
    # (whose #loading-screen only gains .hidden once the app mounts).
    time.sleep(4.0)
    # First load of each locale makes Vite compile its message chunks, so
    # the mount can genuinely take tens of seconds in dev mode.
    sig.wait_for(d, MOUNTED, timeout=150.0, label=f"{ui_locale} app mounted")
    # hikari paints the scheme onto <html data-mode>; requirable and cheap.
    sig.wait_for(
        d,
        "document.documentElement.getAttribute('data-mode') === "
        + json.dumps(theme_mode),
        timeout=30.0,
        label=f"{ui_locale}/{theme_mode} colour mode applied",
    )


def goto_url(d: WowspDriver, sig: Signals, url: str) -> None:
    """Navigate to a route WITH a query string via history + popstate.

    The sidebar links carry no query, so query URLs (e.g.
    /lookup?name=...&realm=...) drive vue-router's history mode directly.

    The target view only re-runs its query when the query KEY changes
    (LookupView's jumpFromQuery dedupes on name|clan|realm), so re-pushing
    the same URL while already there is a no-op that leaves the view
    empty — which cost the 2026-12-13 run its lookup frames. Bounce through
    "/" first so the view remounts and re-reads the query.

    The bounce LANDING is awaited rather than slept on: routes are lazy, so a
    cold "/" chunk makes vue-router await it, and pushing the target URL
    mid-flight would cancel the bounce and leave the old view mounted.
    `location.pathname` is NOT a landing signal — pushState rewrites it
    synchronously, before vue-router has swapped the view — so the wait is on
    the dashboard's own DOM, which only exists once the route committed.

    NOTE: the control server's /eval is fire-and-forget (win.eval), so the
    script cannot read a boolean back from the script; it probes the page
    through the Signals channel instead, and only pays the bounce wait when
    the page really was already at the target.
    """
    already_there = sig.wait_for(
        d, f"(location.pathname + location.search === {json.dumps(url)})",
        timeout=2.0, label="at target?", quiet=True,
    )
    if already_there:
        d.eval(
            "(function(){"
            "window.history.pushState({}, '', '/');"
            "window.dispatchEvent(new PopStateEvent('popstate'));"
            "})()"
        )
        sig.wait_for(d, HOME_LANDED, timeout=15.0, label="bounce home")
    d.eval(
        f"(function() {{"
        f"window.history.pushState({{}}, '', {json.dumps(url)});"
        f"window.dispatchEvent(new PopStateEvent('popstate'));"
        f"}})()"
    )


def open_first_replay(d: WowspDriver, sig: Signals, label: str) -> None:
    """Click the first replay card; the view's post_ready waits for the
    parsed stage. Best-effort: with an empty list the plain list view is
    captured instead."""
    d.eval(
        "(function() {"
        "var cards = document.querySelectorAll('.replay-card');"
        "if (cards.length) cards[0].click();"
        "})()"
    )


def open_first_mod(d: WowspDriver, sig: Signals, label: str) -> None:
    """Select the first mod row; post_ready waits for the detail pane."""
    d.eval(
        "(function() {"
        "var rows = document.querySelectorAll('.mod-row');"
        "if (rows.length) rows[0].click();"
        "})()"
    )


def open_settings_modal(d: WowspDriver, sig: Signals, label: str) -> None:
    """Open the DESKTOP settings surface: the modal from the title-bar gear.

    The /settings route is the phone-layout page — on a desktop window it
    renders a phone surface embedded in the content column. Idempotent: an
    already-open modal is left alone (the retry path re-runs this)."""
    # The titlebar can mount AFTER the sidebar (the mount gate only checks
    # .sidebar) — poll for the gear in-page instead of clicking a ghost.
    d.eval(
        "(function() {"
        "var n = 0;"
        "(function p() {"
        "var b = document.querySelector('.hk-titlebar-actions .hk-titlebar-btn');"
        "if (b) { b.click(); return; }"
        "if (++n < 60) setTimeout(p, 150);"
        "})();"
        "})()"
    )


def open_settings_appearance(d: WowspDriver, sig: Signals, label: str) -> None:
    """Land the open modal on the Appearance section (data-section is the
    stable, unlocalized handle on the rail entry)."""
    d.eval(
        "(function() {"
        "var b = document.querySelector('.hk-settings__rail-item[data-section=\"appearance\"]');"
        "if (b) b.click();"
        "})()"
    )


# Readiness conditions that never held during a run — printed as a summary at
# the end so a weak screenshot (empty state captured after the timeout) is easy
# to spot instead of hiding among 128 good ones.
MISSED: list[str] = []


# ── naming ──────────────────────────────────────────────────────────────


def raw_stem(docs_lang: str, stem: str, theme_suffix: str) -> str:
    """PNG name the Rust capture endpoint saves (alnum/dash/underscore only,
    so the dark variant uses a plain `_dark` suffix, never a dot)."""
    return f"{docs_lang}_{stem}" + ("_dark" if theme_suffix else "")


def webp_name(stem: str, theme_suffix: str) -> str:
    """Sibling WebP name under docs/<lang>/screenshots."""
    return f"{stem}{theme_suffix}.webp"


# ── main phases ─────────────────────────────────────────────────────────


# The red ask-to-resolve card is the one thing that must never land in a docs
# frame. It is unmistakable: a saturated red slab in the top-right quadrant
# (where the toast column sits). Anything above this share of that quadrant is
# the card, not UI chrome.
CONFLICT_CARD_RED_SHARE = 0.10


def conflict_card_ratio(path: Path) -> float:
    """Share of the top-right quadrant painted with the conflict card red.

    Pure Pillow (no numpy): the capture script ships with Pillow only, so the
    three red-dominance tests run as chained binary masks.
    """
    from PIL import Image, ImageChops

    with Image.open(path) as im:
        w, h = im.size
        quad = im.convert("RGB").crop((
            (int(w * 0.60), int(h * 0.05), int(w * 0.95), int(h * 0.30))
        ))
    r, g, b = quad.split()

    def over(channel, other, delta):
        return ImageChops.subtract(channel, other).point(
            lambda v: 255 if v > delta else 0
        )

    mask = ImageChops.multiply(over(r, g, 60), over(r, b, 60))
    mask = ImageChops.multiply(mask, r.point(lambda v: 255 if v > 130 else 0))
    total = quad.size[0] * quad.size[1]
    if not total:
        return 0.0
    return mask.histogram()[255] / float(total)


# A persistent title-bar toast lives between the product name and the window
# buttons: measured over the whole set, this band is flat (<= 24) except where
# a chip sits, which lifts it to ~49 (a ru-dark pass shipped with 'Сбой
# внешнего сервиса' in all eight frames). Wide bands are not usable - the live
# view's tab pill and the ships header legitimately paint the centre of the
# bar. The band is a fraction of the WEBVIEW frame, which is all CDP returns.
TOAST_BAND = ("title bar toast", 0.74, 0.015, 0.88, 0.030, 34.0)


def edge_band(path: Path, min_cols: int = 4) -> str | None:
    """Name an unpainted (near-black) band hugging the frame's left edge.

    This is the defect the renderer capture exists to make impossible: the
    old PrintWindow path painted the full window surface into a client-sized
    bitmap, leaving a 13px black strip down the left of all 128 captures. A
    real view never paints a solid near-black column run at x=0 (the sidebar
    is light in light mode, and even dark mode's rail carries text), so a
    vertical run of pure-black columns is a capture bug, not UI.
    """
    from PIL import Image

    with Image.open(path) as im:
        grey = im.convert("L")
        w, h = grey.size
        rows = list(range(0, h, 8))
        for edge, label in ((0, "left"), (1, "right")):
            cols = 0
            # Contiguous from the edge only: a dark column AFTER a light one is
            # content, not an unpainted band.
            for step in range(min(24, w)):
                x = step if edge == 0 else w - 1 - step
                black = sum(1 for y in rows if grey.getpixel((x, y)) < 12)
                if black < len(rows) * 0.99:
                    break
                cols += 1
            if cols >= min_cols:
                return f"{cols}px black band at x={0 if edge == 0 else 'w-1'} ({label})"
        return None


def titlebar_toast_present(path: Path) -> bool:
    """True when a persistent toast chip sits in the title bar's centre band."""
    from PIL import Image, ImageStat

    _, left, top, right, bottom, max_std = TOAST_BAND
    with Image.open(path) as im:
        grey = im.convert("L")
        w, h = grey.size
        box = (int(w * left), int(h * top), int(w * right), int(h * bottom))
        return ImageStat.Stat(grey.crop(box)).stddev[0] > max_std


# Mean luma that separates the two themes. Measured over the whole gallery:
# every light frame sits at 196-243 (the palest views) and every dark one at
# 42-43, so the midpoint is not close to either cluster.
THEME_LUMA_SPLIT = 120.0


def wrong_theme(path: Path, want_dark: bool) -> str | None:
    """Name the theme mismatch when `path` shows the other colour scheme.

    A `<stem>.dark.webp` holding a light frame is exactly what the theme flip
    produces when the capture beats the repaint. Verified from the file's own
    pixels so it needs no cooperation from the page.
    """
    from PIL import Image, ImageStat

    with Image.open(path) as im:
        mean = ImageStat.Stat(im.convert("L")).mean[0]
    is_dark = mean <= THEME_LUMA_SPLIT
    if is_dark == want_dark:
        return None
    return f"saved the {'light' if want_dark else 'dark'} theme (mean luma {mean:.0f})"


def capture_best(d: WowspDriver, name: str, gap: float = 4.0) -> Path:
    """Capture twice and keep the larger PNG.

    A loading/boot screen is mostly flat colour and compresses far smaller
    than a populated view, so file size is a cheap "did it finish
    rendering" oracle — and the second shot also covers mid-transition
    captures (theme fades, popover animations).
    """
    first = d.capture(name)
    time.sleep(gap)
    second = d.capture(f"{name}__b")
    first_size = first.stat().st_size if first.exists() else 0
    second_size = second.stat().st_size if second.exists() else 0
    if second.exists() and second_size > first_size:
        shutil.move(str(second), str(first))
    elif second.exists():
        second.unlink()
    return first


EXTRA_FNS: dict[str, object] = {
    "open_first_replay": open_first_replay,
    "open_first_mod": open_first_mod,
    "open_settings_modal": open_settings_modal,
    "open_settings_appearance": open_settings_appearance,
}


def capture_view(d: WowspDriver, sig: Signals, docs_lang: str, view: dict,
                 theme_suffix: str) -> Path | None:
    """Capture one (locale, theme, view) tile, or None when the view never
    became the one asked for (the caller records it in MISSED)."""
    stem = view["stem"]
    label = f"{docs_lang}/{stem}{theme_suffix or ''}"
    open_name = view.get("open")
    opener = EXTRA_FNS[open_name] if open_name else None

    def reach() -> None:
        if opener is not None:
            opener(d, sig, label)
        else:
            route = view["route"]
            if "?" in route:
                goto_url(d, sig, route)
            else:
                d.goto(route)

    reach()
    # A blocking card raised before/while the view loads would sit in the
    # shot (it never auto-dismisses); answer it first, then wait for readiness.
    clear_blocking_cards(d, 0.5)
    clear_titlebar_toasts(d, 0.3)
    clean_chrome(d)
    cond = f"({view['ready']}) && ({MOUNTED}) && ({LOADING_CLEAR})"
    # The career card can render with real data or with em dashes, depending
    # on whether the WG round-trip answered fully at that moment — the
    # endpoint flips between a full payload and one without statistics.pvp
    # (logged as hidden=true) several times a minute, and sometimes answers
    # nothing at all. Re-issue the view until it lands the full payload,
    # bounded by the quality budget so a persistently broken endpoint still
    # falls through to a capture instead of stopping the run.
    quality = view.get("quality")
    deadline = time.monotonic() + view.get("quality_budget", 240.0)
    timeout = view.get("timeout", 120.0)
    ok = False
    attempt = 0
    while True:
        attempt += 1
        ok = sig.wait_for(d, cond, timeout=timeout,
                          label=f"{label} ready" + (f" (attempt {attempt})" if attempt > 1 else ""))
        if ok:
            if quality is None:
                break
            full = sig.wait_for(d, f"({quality}) && ({MOUNTED})", timeout=8.0,
                                label=f"{label} data check")
            if full:
                break
            if time.monotonic() >= deadline:
                print(f"   ?? {label}: data still incomplete after "
                      f"{attempt} attempt(s), capturing as-is", flush=True)
                MISSED.append(f"{label} incomplete-data")
                break
        elif time.monotonic() >= deadline:
            # Never became ready and the retry budget is spent: ship whatever
            # the page shows (the route gate below still guards the name).
            MISSED.append(label)
            break
        elif quality is None:
            # No data quality to chase — the caller's single re-attempt (below)
            # is the historical behaviour for plain views.
            break
        reach()
        time.sleep(1.5)
    if not ok:
        # One re-attempt: a cold chunk or a dropped API request should not
        # cost a whole locale its screenshot. Re-run the opener so the view
        # remounts and retries its own loads.
        reach()
        ok = sig.wait_for(
            d, cond, timeout=min(timeout, 120.0), label=f"{label} ready (retry)"
        )
        if not ok:
            MISSED.append(label)
    time.sleep(POST_SETTLE)
    extra_name = view.get("extra")
    if extra_name:
        EXTRA_FNS[extra_name](d, sig, label)
        post = view.get("post_ready")
        if post:
            ok2 = sig.wait_for(
                d,
                f"({post}) && ({LOADING_CLEAR})",
                timeout=90.0,
                label=f"{label} settled",
            )
            if not ok2:
                MISSED.append(f"{label} (post)")
    time.sleep(view.get("settle", 0.0))
    # Last gate: a view whose navigation never landed must NOT be captured —
    # a timed-out lookup used to save the PREVIOUS view's frame under the
    # lookup name, which is worse than a missing file (nothing signals it).
    # A route proves it directly; a route-less view (the settings MODAL) has
    # no URL of its own, so it proves itself with its own content root —
    # otherwise a modal that never opened saves the resources frame.
    route = view.get("route")
    gate = view.get("gate")
    if route is None and gate is None:
        # Every view needs one of the two; fail loudly rather than shipping
        # whatever happens to be on screen.
        print(f"   !! {label}: no route or gate declared, skipping capture",
              flush=True)
        MISSED.append(f"{label} no-gate")
        return None
    if route is not None:
        gate_js = f"(location.pathname === {json.dumps(route.split('?')[0] or '/')})"
        gate_desc = route.split("?")[0] or "/"
    else:
        gate_js = gate
        gate_desc = "its own content root"
    here_ok = sig.wait_for(
        d, gate_js, timeout=5.0, label=f"{label} route check"
    )
    if not here_ok:
        print(f"   !! {label}: not on {gate_desc}, skipping capture",
              flush=True)
        MISSED.append(f"{label} wrong-view")
        return None
    # Final guarantee: the conflict scan lands seconds after the reload, so
    # keep answering cards through the capture window.
    clear_blocking_cards(d, 5.0)
    clear_titlebar_toasts(d, 1.5)
    # The renderer-side capture never sees the OS cursor, so no hover tooltip
    # can leak in; dropping webview focus still keeps focus rings and
    # typeahead suggestion lists (the lookup history dropdown) out of frame.
    d.eval(
        "(function(){var a=document.activeElement;"
        "if(a&&typeof a.blur==='function')a.blur();"
        # Escape closes an already-open suggestion popover that a blur alone
        # leaves behind (the lookup history list is focus-driven).
        "var ev=new KeyboardEvent('keydown',{key:'Escape',bubbles:true});"
        "document.body.dispatchEvent(ev);})()"
    )
    time.sleep(0.4)
    raw_name = raw_stem(docs_lang, stem, theme_suffix)
    path = capture_best(d, raw_name)
    # Self-healing: the conflict scan lands seconds after the reload (the card
    # is part of the page, not the window surface, so it is provable from the
    # frame), and any unpainted edge band is a capture bug rather than UI.
    for attempt in range(3):
        if not path.exists():
            break
        ratio = conflict_card_ratio(path)
        if ratio >= CONFLICT_CARD_RED_SHARE:
            problem = (
                f"conflict card in frame ({ratio:.0%} of the query corner)"
            )
            clear_blocking_cards(d, 6.0)
        else:
            problem = edge_band(path)
            if problem is None and titlebar_toast_present(path):
                problem = "persistent title bar toast"
                clear_titlebar_toasts(d, 2.0)
            if problem is None:
                # The theme flip is a reload + repaint, and a capture that
                # beats it saves a LIGHT frame under `<stem>.dark.webp` (the
                # fr set shipped seven of those). The file's own pixels prove
                # which theme it shows — measured over the set, light frames
                # sit near 228 mean luma and dark ones near 43 — so wait for
                # the flip to land instead of retaking the same wrong frame.
                problem = wrong_theme(path, bool(theme_suffix))
                if problem:
                    sig.wait_for(
                        d,
                        "document.documentElement.getAttribute('data-mode') === "
                        + json.dumps("dark" if theme_suffix else "light"),
                        timeout=20.0,
                        label=f"{label} theme applied",
                    )
        if problem is None:
            break
        print(f"   !! {path.name}: {problem}, re-capturing", flush=True)
        MISSED.append(f"{label} {problem.split()[0]} retry")
        time.sleep(2.0)
        path = capture_best(d, raw_name)
    if EXPECT_SIZE and path.exists():
        from PIL import Image as _Image

        with _Image.open(path) as shot:
            if shot.size != EXPECT_SIZE:
                print(
                    f"   !! {path.name}: {shot.size} != expected {EXPECT_SIZE}"
                    " (viewport override not applied?)",
                    flush=True,
                )
                MISSED.append(f"{label} size {shot.size}")
    size = path.stat().st_size if path.exists() else 0
    print(f"   {stem:<10}{theme_suffix or '':<6} {path.name}  {size / 1024:.0f} KB", flush=True)
    return path


# The career KPIs (winrate / battle total) are the slowest request on the
# dashboard, so each session warms the dashboard first: the 5-minute stats TTL
# then covers the capture pass instead of a slow first load starving the
# capture's own budget. The gate is the ship table + donut, not the career
# card — that one is a QUALITY gate (see CAREER_DATA).
WARMUP_READY = (
    "document.querySelector('.dash-ship-table__row') !== null"
    " && document.querySelector('.dashboard-view__dist .hk-donut') !== null"
)


def warm_up_dashboard(d: WowspDriver, sig: Signals, label: str) -> None:
    """Load the dashboard once so its WG round-trips land before any capture.

    Route order starts with the dashboard anyway; warming it up front means a
    slow first load is paid here (with a generous budget) instead of starving
    the capture's own readiness wait. Failure is non-fatal — the capture's
    readiness retry still applies.

    The gate is the ship table + donut, not the career card: a hidden profile
    or a WG outage leaves the card's totals at "—" indefinitely, and waiting
    on it would burn the whole run on the first locale.
    """
    d.goto("/")
    ok = sig.wait_for(d, WARMUP_READY, timeout=180.0, label=f"{label} warmup")
    if ok:
        print(f"   {label}: dashboard data warm", flush=True)


def capture_all(d: WowspDriver, locales: dict[str, str],
                themes: list[tuple[str, str, str]],
                views: list[dict] | None = None) -> None:
    sig = Signals()
    views = views or VIEWS
    for ui_locale, docs_lang in locales.items():
        for theme_mode, theme_suffix, theme_label in themes:
            print(
                f"== {ui_locale} → docs/{docs_lang}/screenshots  [{theme_label}]",
                flush=True,
            )
            switch_session(d, sig, ui_locale, theme_mode)
            warm_up_dashboard(d, sig, f"{docs_lang}{theme_suffix}")
            for view in views:
                capture_view(d, sig, docs_lang, view, theme_suffix)
    if MISSED:
        print(
            f"!! readiness missed for {len(MISSED)} capture(s): "
            + ", ".join(MISSED),
            flush=True,
        )


def raw_screenshot_dir() -> Path:
    # One definition, in driver.py — the capture transport owns the location.
    return raw_capture_dir()


def convert_all(locales: dict[str, str], themes: list[tuple[str, str, str]],
                repo_root: Path,
                views: list[dict] | None = None) -> None:
    from PIL import Image
    views = views or VIEWS

    # A raw PNG is only usable if it is recent: a stale file from an older
    # rig (a 2560x1601 PrintWindow frame from nineteen days ago) would
    # otherwise be silently converted under the new name — which is how fr's
    # dark set shipped at the wrong size once. The window is anchored to the
    # conversion moment and stays generous, because a full 144-frame run
    # against a slow WG endpoint can legitimately take many hours.
    stale_cutoff = time.time() - STALE_CAPTURE_HOURS * 3600

    raw_dir = raw_screenshot_dir()
    total = 0
    for docs_lang in locales.values():
        out_dir = repo_root / "docs" / docs_lang / "screenshots"
        out_dir.mkdir(parents=True, exist_ok=True)
        for _, theme_suffix, _ in themes:
            for view in views:
                stem = view["stem"]
                src = raw_dir / f"{raw_stem(docs_lang, stem, theme_suffix)}.png"
                if not src.exists():
                    print(f"   !! missing {src}", file=sys.stderr)
                    continue
                if src.stat().st_mtime < stale_cutoff:
                    print(
                        f"   !! stale raw capture {src.name} — re-shoot this view",
                        file=sys.stderr,
                    )
                    continue
                dst = out_dir / webp_name(stem, theme_suffix)
                with Image.open(src) as img:
                    # No resizing: the viewport override already made every
                    # capture exactly `viewport × DPR`. A different size here
                    # means the override did not apply — say so instead of
                    # silently shipping a mismatched tile.
                    if EXPECT_SIZE and img.size != EXPECT_SIZE:
                        print(
                            f"   !! {dst.name}: {img.size} != {EXPECT_SIZE}"
                            " (viewport override not applied?)",
                            file=sys.stderr,
                        )
                    img.save(dst, "WEBP", quality=90, method=6)
                    size = img.size
                total += dst.stat().st_size
                print(
                    f"   {dst.relative_to(repo_root)}  {size[0]}x{size[1]}"
                    f"  {dst.stat().st_size / 1024:.0f} KB"
                )
    print(f"total webp: {total / 1024 / 1024:.1f} MB")

    # `ar` is the one docs language with no app UI locale: its gallery has
    # always been the English UI (the app has no Arabic translation), so the
    # captures are copied from en rather than shot separately. Doing it here
    # keeps the Arabic set byte-identical to the English one instead of
    # drifting (it still carried the 13px band from a pre-CDP run).
    ar_dir = repo_root / "docs" / "ar" / "screenshots"
    en_dir = repo_root / "docs" / "en" / "screenshots"
    if "en" in locales.values() and ar_dir.is_dir() and en_dir.is_dir():
        copied = 0
        for _, theme_suffix, _ in themes:
            for view in views:
                src = en_dir / webp_name(view["stem"], theme_suffix)
                if src.exists():
                    shutil.copyfile(src, ar_dir / webp_name(view["stem"], theme_suffix))
                    copied += 1
        print(f"   ar ← en: {copied} file(s) (no Arabic app UI)")


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--locales", nargs="*", default=None,
                    help="subset of app locales to capture (default: all)")
    ap.add_argument("--themes", nargs="*", default=None, choices=["light", "dark"],
                    help="subset of colour modes to capture (default: both)")
    ap.add_argument("--views", nargs="*", default=None,
                    help="subset of view stems to capture (default: all)")  # noqa: OK
    ap.add_argument("--skip-capture", action="store_true", help="only convert")
    ap.add_argument("--cdp-port", type=int, default=None,
                    help="WebView2 DevTools port the app was launched with "
                         "(WOWSP_CDP_PORT); defaults to $WOWSP_CDP_PORT")
    ap.add_argument("--viewport", default="1280x800",
                    help="CSS viewport to render at (default: 1280x800)")
    ap.add_argument("--dpr", type=float, default=2.0,
                    help="device-pixel ratio to render at (default: 2.0)")
    ap.add_argument("--skip-convert", action="store_true", help="only capture")
    args = ap.parse_args()

    import os

    cdp_port = args.cdp_port
    if cdp_port is None:
        env_port = os.environ.get("WOWSP_CDP_PORT", "").strip()
        if env_port:
            try:
                cdp_port = int(env_port)
            except ValueError:
                ap.error(f"WOWSP_CDP_PORT={env_port!r} is not a port number")
    try:
        vw, vh = (int(n) for n in args.viewport.lower().split("x"))
    except ValueError:
        ap.error(f"--viewport must look like 1280x800, got {args.viewport!r}")
    if vw <= 0 or vh <= 0 or args.dpr <= 0:
        ap.error("--viewport dimensions and --dpr must be positive")
    if not args.skip_capture and cdp_port is None:
        ap.error(
            "capture needs the CDP port: launch with WOWSP_CDP_PORT=<port> and "
            "pass --cdp-port (or set WOWSP_CDP_PORT)"
        )

    locales = LOCALES
    if args.locales:
        bad = [l for l in args.locales if l not in LOCALES]
        if bad:
            ap.error(f"unknown locales {bad}; known: {list(LOCALES)}")
        locales = {l: LOCALES[l] for l in args.locales}

    views = VIEWS
    if args.views:
        known = [v["stem"] for v in VIEWS]
        bad = [v for v in args.views if v not in known]
        if bad:
            ap.error(f"unknown views {bad}; known: {known}")
        wanted = set(args.views)
        views = [v for v in VIEWS if v["stem"] in wanted]

    themes = THEMES
    if args.themes:
        wanted = set(args.themes)
        themes = [t for t in THEMES if t[0] in wanted]

    repo_root = Path(__file__).resolve().parents[2]

    if not args.skip_capture:
        d = WowspDriver.connect(timeout=120.0, cdp_port=cdp_port)
        configure_viewport(d, (vw, vh), args.dpr)
        global EXPECT_SIZE
        EXPECT_SIZE = (int(vw * args.dpr), int(vh * args.dpr))
        capture_all(d, locales, themes, views)
    if not args.skip_convert:
        convert_all(locales, themes, repo_root, views)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
