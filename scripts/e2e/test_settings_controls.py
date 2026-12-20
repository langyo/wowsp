"""Settings control rows and strips keep readable, reachable items.

Regression coverage for the 2026-12-20 layout report: a long description's
max-content basis could absorb the flex shrink budget, crushing a segmented
strip until only the active option was visible (the other option was hidden
behind an undiscoverable horizontal scroll). The shared stats-prefs row now
floors the text lane, lets the segmented lane keep its intrinsic width, and
wraps any control that does not fit onto a right-flush line below. The
columns editor's bounded settings mount gives every scope x metric card a
9rem floor, scrolls the strip when five cards do not fit, auto-scrolls the
strip while a card is dragged near an edge, and lets touch swipe the card
body to pan. Calibration readout chips are merged in pairs and kept clear of
a pinned edit lane. The four shipped cards still fill both edges exactly.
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


def _entry(
    cls: str,
    x: int,
    width: int,
    height: int,
    rows: int,
    teams: tuple[int, int],
) -> dict:
    return {
        "class": cls,
        "gameOrigin": [80, 0],
        "gameSize": [3072, 1920],
        "topOverride": False,
        "effectiveTop": 72,
        "certified": True,
        "manual": False,
        "suspect": False,
        "stablePresses": 12,
        "rosterRect": {"x": x, "y": 0, "width": width, "height": height},
        "rowCenters": [72 + i * 20 for i in range(rows)],
        "teamSplit": 0.5,
        "teamSizes": list(teams),
    }


CALIBRATION_LIST = [
    {
        "clientKey": "D:/Games/World_of_Warships",
        "kind": "steam",
        "updatedAtMs": 1_766_000_000_000,
        "schemes": [
            {
                "screen": "fp-active",
                "gameSize": [3072, 1920],
                "styleBits": 0,
                "sharedTop": 72,
                "sharedHeight": 1000,
                "pvp": _entry("pvp", 695, 1683, 725, 24, (12, 12)),
                "pve": _entry("pve", 805, 1463, 769, 7, (7, 0)),
            }
        ],
    }
]

SCREEN_SCHEMES = [
    {
        "fingerprint": "fp-active",
        "monitors": [{"left": 0, "top": 0, "right": 3072, "bottom": 1920, "dpi": 96, "primary": True}],
        "createdAtMs": 1,
        "lastSeenMs": 2,
        "active": True,
        "default": True,
    }
]


def _settle_layout(page: Page) -> None:
    """Let two animation frames commit the resized flex layout (no fixed sleep)."""
    page.evaluate("() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))")


def _click_section(page: Page, key: str, *, calibration: bool = False) -> None:
    rail_item = page.locator(f'.hk-settings__rail-item[data-section="{key}"]')
    rail_item.click()
    expect(rail_item).to_have_class(ACTIVE_SECTION)
    expect(page.locator(".stats-prefs__row").first).to_be_visible(timeout=30_000)
    if calibration:
        expect(page.locator(".calib-sec__class").first).to_be_visible(timeout=30_000)
    _settle_layout(page)


def _open_section(
    page: Page,
    vite_base_url: str,
    key: str = "overlayCalibration",
    prefs: dict | None = None,
    *,
    calibration: bool = False,
) -> None:
    if prefs is not None:
        # localStorage keeps the prefs BLOB: a JSON string. Encode the
        # serialized object once more into a JS string literal for the init
        # script (which runs before the app reads the key on every load).
        page.add_init_script(
            "window.localStorage.setItem('wowsp-stats-prefs', "
            f"{json.dumps(json.dumps(prefs))});"
        )
    if calibration:
        page.route(
            "**/api/overlay_calibration_list*",
            lambda route: route.fulfill(
                status=200,
                content_type="application/json",
                body=json.dumps(CALIBRATION_LIST),
            ),
        )
        page.route(
            "**/api/overlay_screen_scheme_list*",
            lambda route: route.fulfill(
                status=200,
                content_type="application/json",
                body=json.dumps(SCREEN_SCHEMES),
            ),
        )
    page.set_viewport_size(VIEWPORT)
    page.goto(vite_base_url, wait_until="domcontentloaded", timeout=60_000)
    account = page.locator(".sidebar__footer-btn").filter(has_text="Account")
    expect(account).to_be_visible(timeout=30_000)
    account.click()
    expect(
        page.locator(".hk-modal-content.hk-settings-host .hk-settings")
    ).to_be_visible(timeout=30_000)
    _click_section(page, key, calibration=calibration)


ROW_LAYOUT_JS = r"""
() => {
  const pane = document.querySelector('.hk-modal-content.hk-settings-host .hk-settings__pane');
  const clippedTabs = [...pane.querySelectorAll('.stats-prefs__row .hk-tabs')].map((tabs) => {
    const viewport = tabs.querySelector('.hk-scroll-container-viewport');
    if (!viewport) return {text: tabs.textContent, missingViewport: true, clientWidth: 0, scrollWidth: 0};
    return {
      text: tabs.textContent,
      missingViewport: false,
      clientWidth: viewport.clientWidth,
      scrollWidth: viewport.scrollWidth,
    };
  }).filter((tab) => tab.missingViewport || tab.scrollWidth > tab.clientWidth + 1);
  const rows = [...pane.querySelectorAll('.stats-prefs__row')].map((row) => {
    const text = row.querySelector('.stats-prefs__row-text');
    const control = row.children.length > 1 ? row.children[1] : null;
    if (!text || !control) return null;
    const tr = text.getBoundingClientRect();
    const cr = control.getBoundingClientRect();
    const rr = row.getBoundingClientRect();
    const verticalOverlap = cr.top < tr.bottom - 1 && cr.bottom > tr.top + 1;
    return {
      label: text.querySelector('.stats-prefs__row-label')?.textContent ?? '',
      rowRight: rr.right, ctrlRight: cr.right, ctrlLeft: cr.left, textRight: tr.right,
      controlBelow: cr.top >= tr.bottom - 1,
      overlap: verticalOverlap && cr.left < tr.right - 1,
    };
  }).filter(Boolean);
  return {clippedTabs, rows};
}
"""


def _assert_rows(page: Page, width: int) -> dict:
    data = page.evaluate(ROW_LAYOUT_JS)
    assert data["clippedTabs"] == [], (width, data)
    rows = data["rows"]
    assert rows, (width, data)
    for row in rows:
        assert abs(row["ctrlRight"] - row["rowRight"]) <= 1.5, (width, row, data)
        assert row["overlap"] is False, (width, row, data)
    if width == 768:
        assert any(row["controlBelow"] for row in rows), (width, data)
    return data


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
def test_stats_rows_keep_controls_visible_and_flush(page: Page, vite_base_url: str) -> None:
    """Both the overlay content and the stats section keep every segmented
    option visible, every control lane flush right, and none overlapping its
    description from 1440 down to the 768px desktop edge."""
    _open_section(page, vite_base_url, "overlayCalibration")
    for width in (1440, 1024, 900, 768):
        page.set_viewport_size({"width": width, "height": 900})
        _settle_layout(page)
        _assert_rows(page, width)

    _click_section(page, "stats")
    for width in (1440, 1024, 900, 768):
        page.set_viewport_size({"width": width, "height": 900})
        _settle_layout(page)
        _assert_rows(page, width)


@pytest.mark.ui
def test_default_column_row_fills_both_edges(page: Page, vite_base_url: str) -> None:
    """The shipped four-card row stretches to the card edges with no
    horizontal overflow — the strip only scrolls once a fifth card exists."""
    _open_section(page, vite_base_url)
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
    horizontal scroll away at both 1440 and 768."""
    _open_section(page, vite_base_url, prefs=FIVE_COLUMNS)
    strip = page.evaluate(COLUMN_STRIP_JS)
    cards = strip["cards"]
    assert len(cards) == 5, strip
    assert strip["scrollWidth"] > strip["clientWidth"] + 1, strip
    assert all(card["width"] >= 143.0 for card in cards), strip
    assert all(not card["metricClipped"] and not card["scopeClipped"] for card in cards), strip
    assert cards[0]["left"] >= strip["viewportLeft"] - 1.5, strip
    assert cards[0]["right"] <= strip["viewportRight"] + 1.5, strip
    # Scroll to the far end: the fifth card is complete in view too.
    page.evaluate(
        "() => {"
        "  const viewport = document.querySelector("
        "    '.overlay-columns__track > .hk-scroll-container-viewport'"
        "  );"
        "  viewport.scrollLeft = viewport.scrollWidth;"
        "}"
    )
    _settle_layout(page)
    end = page.evaluate(COLUMN_STRIP_JS)
    last = end["cards"][-1]
    assert last["left"] >= end["viewportLeft"] - 1.5, (strip, end)
    assert last["right"] <= end["viewportRight"] + 1.5, (strip, end)

    page.set_viewport_size({"width": 768, "height": 900})
    page.evaluate(
        "() => {"
        "  const viewport = document.querySelector("
        "    '.overlay-columns__track > .hk-scroll-container-viewport'"
        "  );"
        "  viewport.scrollLeft = 0;"
        "}"
    )
    _settle_layout(page)
    narrow = page.evaluate(COLUMN_STRIP_JS)
    assert len(narrow["cards"]) == 5, narrow
    assert narrow["scrollWidth"] > narrow["clientWidth"] + 1, narrow
    assert all(card["width"] >= 143.0 for card in narrow["cards"]), narrow
    assert narrow["cards"][0]["left"] >= narrow["viewportLeft"] - 1.5, narrow


@pytest.mark.ui
def test_five_column_drag_autoscrolls_to_the_hidden_end(
    page: Page, vite_base_url: str
) -> None:
    """Holding a drag at the strip's right edge scrolls the bounded track
    until the off-screen fifth slot becomes the drop target (the primitive's
    midpoint walk is re-run after each scroll step)."""
    _open_section(page, vite_base_url, prefs=FIVE_COLUMNS)
    # 768 matters: at 1440 the untouched pointer already sits before the
    # fifth midpoint, so the committed order would look right even without
    # re-running the midpoint walk. At 768 the unscrolled drop is index 3;
    # only the synthetic pointermove after each auto-scroll step reaches 4.
    page.set_viewport_size({"width": 768, "height": 900})
    _settle_layout(page)
    # The pane scrolls the settings card; a pointer gesture must land on the
    # visible strip, not at an offscreen layout coordinate.
    page.locator(".overlay-columns").scroll_into_view_if_needed()
    _settle_layout(page)
    points = page.evaluate(
        """() => {
          const track = document.querySelector('.overlay-columns__track');
          const viewport = track.querySelector(':scope > .hk-scroll-container-viewport');
          const handle = track.querySelector('.hk-draggable-list-handle');
          const hr = handle.getBoundingClientRect();
          const vr = viewport.getBoundingClientRect();
          return { x: hr.left + hr.width / 2, y: hr.top + hr.height / 2, right: vr.right };
        }"""
    )
    assert page.evaluate(
        "() => document.querySelector('.overlay-columns__track > .hk-scroll-container-viewport').scrollLeft"
    ) == 0
    page.mouse.move(points["x"], points["y"])
    page.mouse.down()
    page.mouse.move(points["x"] + 12, points["y"], steps=3)
    page.mouse.move(points["right"] - 3, points["y"], steps=8)
    page.wait_for_function(
        """() => {
          const viewport = document.querySelector(
            '.overlay-columns__track > .hk-scroll-container-viewport'
          );
          return viewport.scrollLeft >= viewport.scrollWidth - viewport.clientWidth - 2;
        }""",
        timeout=5_000,
    )
    page.mouse.up()
    order = page.evaluate(
        "() => JSON.parse(localStorage.getItem('wowsp-stats-prefs')).overlayColumns"
    )
    assert order[-1]["metric"] == "winrate", order
    assert order[0]["metric"] != "winrate", order


CALIB_ROW_JS = r"""
() => {
  const pane = document.querySelector('.hk-modal-content.hk-settings-host .hk-settings__pane');
  return [...pane.querySelectorAll('.calib-sec__class')].map((row) => {
    const rr = row.getBoundingClientRect();
    const edit = row.querySelector('.calib-sec__edit')?.getBoundingClientRect() ?? null;
    const fields = [...row.querySelectorAll('.calib-sec__field')].map((field) => {
      const r = field.getBoundingClientRect();
      const tag = field.querySelector('.hk-tag');
      return {
        left: r.left, right: r.right, top: r.top, bottom: r.bottom,
        tagScrollW: tag ? tag.scrollWidth : 0, tagClientW: tag ? tag.clientWidth : 0,
      };
    });
    return {
      row: {left: rr.left, right: rr.right, top: rr.top, bottom: rr.bottom},
      scrollWidth: row.scrollWidth, clientWidth: row.clientWidth,
      edit: edit ? {left: edit.left, right: edit.right, top: edit.top, bottom: edit.bottom} : null,
      fields,
    };
  }).filter((row) => row.fields.length > 0);
}
"""


@pytest.mark.ui
def test_calibration_rows_keep_tags_clear_of_the_edit_lane(
    page: Page, vite_base_url: str
) -> None:
    """A fully measured 12v12 row wraps whole merged chips inside the
    reserved right gutter; the edit button stays pinned inside the row and
    no field is clipped or overlapped at 1440 or 768."""
    _open_section(page, vite_base_url, calibration=True)
    expect(page.locator(".calib-sec__class .calib-sec__field").first).to_be_visible(timeout=30_000)
    for width in (1440, 768):
        page.set_viewport_size({"width": width, "height": 900})
        _settle_layout(page)
        rows = page.evaluate(CALIB_ROW_JS)
        assert len(rows) == 2, (width, rows)
        for row in rows:
            edit = row["edit"]
            assert edit is not None, (width, row)
            assert len(row["fields"]) == 3, (width, row)
            assert row["scrollWidth"] <= row["clientWidth"] + 1, (width, row)
            assert abs(edit["right"] - row["row"]["right"]) <= 1.5, (width, row)
            assert edit["top"] >= row["row"]["top"] - 1, (width, row)
            assert edit["bottom"] <= row["row"]["bottom"] + 1, (width, row)
            for field in row["fields"]:
                assert field["left"] >= row["row"]["left"] - 1, (width, row, field)
                assert field["right"] <= edit["left"] - 4, (width, row, field)
                assert field["tagScrollW"] <= field["tagClientW"] + 1, (width, row, field)
