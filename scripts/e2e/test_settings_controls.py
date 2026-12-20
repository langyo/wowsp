"""Settings control rows keep a readable minimum width at every desktop pane width.

Regression coverage for the 2026-12-20 layout report: a long description's
max-content basis could absorb the flex shrink budget, crushing a segmented
strip until only the active option was visible (the other option was hidden
behind an undiscoverable horizontal scroll). The shared stats-prefs row now
floors the text lane and lets the control lane keep its own width, wrapping
onto its own right-aligned line when the pane cannot hold both. The columns
editor's bounded settings mount likewise gives every scope x metric card a
9rem floor and scrolls the strip when five cards do not fit, while the
shipped four-card row still stretches flush to both card edges.
"""
from __future__ import annotations

import json
import re

import pytest
from playwright.sync_api import Page, expect

VIEWPORT = {"width": 1440, "height": 900}
ACTIVE_SECTION = re.compile(r"\bis-active\b")

FIVE_COLUMNS = {
    "overlayColumns": [
        {"scope": "global", "metric": "winrate"},
        {"scope": "global", "metric": "pr"},
        {"scope": "global", "metric": "battles"},
        {"scope": "global", "metric": "damage"},
        {"scope": "global", "metric": "kd"},
    ]
}


def _open_overlay_section(
    page: Page,
    vite_base_url: str,
    prefs: dict | None = None,
) -> None:
    if prefs is not None:
        # localStorage keeps the prefs BLOB: a JSON string. Encode the
        # serialized object once more into a JS string literal for the init
        # script (which runs before the app reads the key on every load).
        page.add_init_script(
            "window.localStorage.setItem('wowsp-stats-prefs', "
            f"{json.dumps(json.dumps(prefs))});"
        )
    page.set_viewport_size(VIEWPORT)
    page.goto(vite_base_url, wait_until="domcontentloaded", timeout=60_000)
    account = page.locator(".sidebar__footer-btn").filter(has_text="Account")
    expect(account).to_be_visible(timeout=30_000)
    account.click()
    expect(
        page.locator(".hk-modal-content.hk-settings-host .hk-settings")
    ).to_be_visible(timeout=30_000)
    rail_item = page.locator('.hk-settings__rail-item[data-section="overlayCalibration"]')
    rail_item.click()
    expect(rail_item).to_have_class(ACTIVE_SECTION)
    expect(page.locator(".stats-prefs__row .hk-tabs")).to_have_count(2, timeout=30_000)


CLIPPED_TABS_JS = r"""
() => {
  const pane = document.querySelector('.hk-modal-content.hk-settings-host .hk-settings__pane');
  return [...pane.querySelectorAll('.stats-prefs__row .hk-tabs')].map((tabs) => {
    const viewport = tabs.querySelector('.hk-scroll-container-viewport');
    return {
      text: tabs.textContent,
      clientWidth: viewport ? viewport.clientWidth : 0,
      scrollWidth: viewport ? viewport.scrollWidth : 0,
    };
  }).filter((tab) => tab.scrollWidth > tab.clientWidth + 1);
}
"""

COLUMN_STRIP_JS = r"""
() => {
  const pane = document.querySelector('.hk-modal-content.hk-settings-host .hk-settings__pane');
  const track = pane.querySelector('.overlay-columns__track');
  const viewport = track.querySelector(':scope > .hk-scroll-container-viewport');
  const vr = viewport.getBoundingClientRect();
  const cards = [...track.querySelectorAll('.hk-draggable-list-item')].map((el) => {
    const r = el.getBoundingClientRect();
    const metric = el.querySelector('.overlay-columns__card-metric');
    const scope = el.querySelector('.overlay-columns__card-scope');
    return {
      left: r.left, right: r.right, width: r.width,
      metricClipped: metric ? metric.scrollWidth > metric.clientWidth + 1 : false,
      scopeClipped: scope ? scope.scrollWidth > scope.clientWidth + 1 : false,
    };
  });
  return {
    viewportLeft: vr.left, viewportRight: vr.right,
    clientWidth: viewport.clientWidth, scrollWidth: viewport.scrollWidth,
    scrollLeft: viewport.scrollLeft, cards,
  };
}
"""


@pytest.mark.ui
def test_segmented_controls_never_hide_options(page: Page, vite_base_url: str) -> None:
    """At both the full window and the desktop narrow edge, every segmented
    strip in the stats rows shows ALL its options — the control lane never
    shrinks below its own content while a long description keeps its floor."""
    _open_overlay_section(page, vite_base_url)
    for width in (1440, 768):
        page.set_viewport_size({"width": width, "height": 900})
        page.wait_for_timeout(400)
        clipped = page.evaluate(CLIPPED_TABS_JS)
        assert clipped == [], (width, clipped)


@pytest.mark.ui
def test_default_column_row_fills_both_edges(page: Page, vite_base_url: str) -> None:
    """The shipped four-card row stretches to the card edges with no
    horizontal overflow — the strip only scrolls once a fifth card exists."""
    _open_overlay_section(page, vite_base_url)
    strip = page.evaluate(COLUMN_STRIP_JS)
    cards = strip["cards"]
    assert len(cards) == 4, strip
    assert strip["scrollWidth"] <= strip["clientWidth"] + 1, strip
    assert abs(cards[0]["left"] - strip["viewportLeft"]) <= 1.5, strip
    assert abs(cards[-1]["right"] - strip["viewportRight"]) <= 1.5, strip
    assert not any(card["metricClipped"] or card["scopeClipped"] for card in cards), strip


@pytest.mark.ui
def test_five_column_row_keeps_readable_cards_and_scrolls(
    page: Page, vite_base_url: str
) -> None:
    """With five cards the bounded strip gives every card a readable floor
    instead of squeezing five into one-glyph stubs; hidden cards stay one
    horizontal scroll away and the last card lands fully in view."""
    _open_overlay_section(page, vite_base_url, FIVE_COLUMNS)
    strip = page.evaluate(COLUMN_STRIP_JS)
    cards = strip["cards"]
    assert len(cards) == 5, strip
    assert strip["scrollWidth"] > strip["clientWidth"] + 1, strip
    assert all(card["width"] >= 143.0 for card in cards), strip
    assert all(not card["metricClipped"] and not card["scopeClipped"] for card in cards), strip
    # The first card starts fully in view; the rest sit in the scrollable strip.
    assert cards[0]["left"] >= strip["viewportLeft"] - 1.5, strip
    assert cards[0]["right"] <= strip["viewportRight"] + 1.5, strip
    # Scroll to the far end: the fifth card is now complete in view too.
    page.evaluate(
        "() => {"
        "  const viewport = document.querySelector("
        "    '.overlay-columns__track > .hk-scroll-container-viewport'"
        "  );"
        "  viewport.scrollLeft = viewport.scrollWidth;"
        "}"
    )
    page.wait_for_timeout(300)
    end = page.evaluate(COLUMN_STRIP_JS)
    last = end["cards"][-1]
    assert last["left"] >= end["viewportLeft"] - 1.5, (strip, end)
    assert last["right"] <= end["viewportRight"] + 1.5, (strip, end)
