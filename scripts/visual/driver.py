"""WowspDriver — drives the WoWSP app from Python through dev-only channels.

Two transports, both gated behind the `test-harness` cargo feature:

- **Control server** (packages/app/tauri/src/test_harness.rs): HTTP on
  127.0.0.1, `/eval` runs JS in the webview, `/health` reports readiness.
- **CDP** (scripts/visual/cdp.py): the WebView2 DevTools socket, used for
  CAPTURES. `capture()` renders straight from the renderer at a pinned
  viewport × DPR, so the image never contains window chrome, an OS cursor
  hover, or a display-dependent scale.

Lifecycle:
    1. `cargo tauri dev --features test-harness` with `WOWSP_CDP_PORT=<port>`.
    2. The control server writes its port to %APPDATA%/WoWSP/test-harness-port.
    3. Python reads that file, constructs a WowspDriver, calls wait_ready().
    4. The test script calls goto/click/capture in sequence.

This module is test-only infrastructure and is never imported by the app.
"""
from __future__ import annotations

import json
import sys
import time
import urllib.request
import urllib.error
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import cdp  # noqa: E402

DEFAULT_TIMEOUT = 30.0


def raw_screenshot_dir() -> Path:
    """Where raw PNG captures land (%APPDATA%/WoWSP/screenshots)."""
    import os

    base = os.environ.get("APPDATA") or str(Path.home())
    return Path(base) / "WoWSP" / "screenshots"


def discover_port(timeout: float = DEFAULT_TIMEOUT) -> int:
    """Read the port the control server bound to.

    The Rust side writes %APPDATA%/WoWSP/test-harness-port after binding.
    Polls until the file appears (the app may still be starting).
    """
    port_file = _port_file()
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            return int(port_file.read_text().strip())
        except (FileNotFoundError, ValueError):
            time.sleep(0.3)
    raise RuntimeError(
        f"test-harness port file not found at {port_file} within {timeout}s — "
        "is the app running with --features test-harness?"
    )


def _port_file() -> Path:
    import os

    base = os.environ.get("APPDATA") or os.path.join(os.path.expanduser("~"), ".local", "share")
    return Path(base) / "WoWSP" / "test-harness-port"


class WowspDriver:
    """Drives a running WoWSP app via the dev-only control server + CDP."""

    def __init__(
        self,
        port: int | None = None,
        base_url: str | None = None,
        cdp_port: int | None = None,
        viewport_css: tuple[int, int] = (1280, 800),
        device_scale: float = 2.0,
    ):
        self.base_url = base_url or f"http://127.0.0.1:{port}"
        self.cdp_port = cdp_port
        self.viewport_css = viewport_css
        self.device_scale = device_scale
        # Open on the first capture and reused for the whole run (see
        # cdp.CdpCapture); closed by close().
        self._cdp: "cdp.CdpCapture | None" = None

    @classmethod
    def connect(cls, timeout: float = DEFAULT_TIMEOUT,
                cdp_port: int | None = None) -> "WowspDriver":
        """Discover the control-server port and wait for it to respond.

        `cdp_port` turns on CDP capture; without it `capture()` reports the
        missing opt-in instead of guessing.
        """
        port = discover_port(timeout)
        driver = cls(port=port, cdp_port=cdp_port)
        driver.wait_ready(timeout)
        if cdp_port is not None:
            # Fail fast with the discovery message rather than on the first
            # capture, ~30 views later.
            cdp.discover_page_url(cdp_port, timeout=timeout)
        return driver

    def set_viewport(self, width: int, height: int, device_scale: float) -> None:
        """Pin the CSS viewport + DPR every later capture renders at."""
        self.viewport_css = (width, height)
        self.device_scale = device_scale

    # ── low-level HTTP ──────────────────────────────────────────────────

    def _post(self, path: str, payload: dict, timeout: float = 10.0) -> dict:
        data = json.dumps(payload).encode()
        req = urllib.request.Request(
            f"{self.base_url}{path}",
            data=data,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return json.loads(resp.read().decode())
        except urllib.error.HTTPError as e:
            body = e.read().decode()
            raise RuntimeError(f"POST {path} → {e.code}: {body}") from e

    def _get(self, path: str) -> dict:
        req = urllib.request.Request(f"{self.base_url}{path}", method="GET")
        with urllib.request.urlopen(req, timeout=10) as resp:
            return json.loads(resp.read().decode())

    # ── public API ──────────────────────────────────────────────────────

    def wait_ready(self, timeout: float = DEFAULT_TIMEOUT) -> None:
        """Poll GET /health until the control server responds."""
        deadline = time.monotonic() + timeout
        last_err = None
        while time.monotonic() < deadline:
            try:
                if self._get("/health").get("ok"):
                    return
            except Exception as e:  # noqa: BLE001 — connection refused while app boots
                last_err = e
            time.sleep(0.5)
        raise RuntimeError(f"control server not ready within {timeout}s: {last_err}")

    def eval(self, code: str) -> dict:
        """Eval arbitrary JS in the webview. Returns the server's response.

        Note: Tauri 2's win.eval() is fire-and-forget — it does NOT return the
        JS value. So this method only confirms the eval was dispatched, not its
        result. Existence/state assertions must be done visually via capture().
        """
        return self._post("/eval", {"code": code}, timeout=20.0)

    def goto(self, path: str) -> None:
        """Navigate to a route by clicking the matching sidebar link.

        Uses DOM click() on the sidebar <a> rather than router.push() so the
        navigation exercises the same code path a real user does. Falls back to
        history.pushState if no matching link exists.
        """
        # Click the sidebar link whose href ends with the path. RouterLink
        # renders <a href> so this is reliable.
        self.eval(
            f"""
            (function() {{
                var links = document.querySelectorAll('.sidebar__link');
                for (var i = 0; i < links.length; i++) {{
                    var href = links[i].getAttribute('href') || '';
                    if (href === {json.dumps(path)} || href.endsWith({json.dumps(path)})) {{
                        links[i].click();
                        return;
                    }}
                }}
                // Fallback: direct history navigation.
                window.history.pushState({{}}, '', {json.dumps(path)});
                window.dispatchEvent(new PopStateEvent('popstate'));
            }})()
            """
        )

    def click(self, selector: str, index: int = 0) -> None:
        """Click the nth element matching a CSS selector."""
        self.eval(
            f"""
            (function() {{
                var els = document.querySelectorAll({json.dumps(selector)});
                if (els.length > {index}) els[{index}].click();
            }})()
            """
        )

    def set_input(self, selector: str, value: str) -> None:
        """Set an <input>'s value and dispatch the input event so Vue reacts."""
        self.eval(
            f"""
            (function() {{
                var el = document.querySelector({json.dumps(selector)});
                if (!el) return;
                el.focus();
                el.value = {json.dumps(value)};
                el.dispatchEvent(new Event('input', {{ bubbles: true }}));
                el.dispatchEvent(new Event('change', {{ bubbles: true }}));
            }})()
            """
        )

    def capture(self, name: str, retries: int = 2) -> Path:
        """Render the webview to screenshots/<name>.png over CDP.

        Returns the absolute path of the saved PNG under
        %APPDATA%/WoWSP/screenshots/. The frame comes from the renderer with
        the viewport/DPR this driver pinned (`pin_viewport`), so it carries no
        window chrome and no display-scale dependence — the native window is
        never read, moved or focused.

        Retries on a degenerate render (a capture taken while the page is
        still painting a theme flip can come back mostly flat).
        """
        if self.cdp_port is None:
            raise RuntimeError(
                "capture needs a CDP port — launch the app with "
                "WOWSP_CDP_PORT=<port> (test-harness feature)"
            )
        out = raw_screenshot_dir() / f"{name}.png"
        if self._cdp is None:
            self._cdp = cdp.CdpCapture(
                self.cdp_port, self.viewport_css[0], self.viewport_css[1],
                self.device_scale,
            ).__enter__()
        last_error: Exception | None = None
        for attempt in range(retries + 1):
            try:
                self._cdp.capture(out)
            except Exception as e:  # noqa: BLE001 — retry a transient socket error
                last_error = e
                # The session died; a retry reopens it (and re-pins).
                self.close()
                if attempt < retries:
                    time.sleep(1.0)
                    self._cdp = cdp.CdpCapture(
                        self.cdp_port, self.viewport_css[0], self.viewport_css[1],
                        self.device_scale,
                    ).__enter__()
                    continue
                raise
            if out.exists() and out.stat().st_size > 5000:
                return out
            if attempt < retries:
                time.sleep(1.0)
                continue
        if last_error is not None:
            raise last_error
        return out  # last attempt even if still small (caller can assert)

    def close(self) -> None:
        """Release the CDP session (idempotent)."""
        if self._cdp is not None:
            try:
                self._cdp.__exit__(None, None, None)
            finally:
                self._cdp = None

    @staticmethod
    def sleep(seconds: float) -> None:
        time.sleep(seconds)
