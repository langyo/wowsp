"""Headless screenshot capture over the WebView2 DevTools Protocol.

Why this exists (and why it replaced the PrintWindow path for docs):

The docs gallery must be ONE pixel size on every machine, must show only the
webview content (no window frame, no invisible resize border, no other app
peeking through), and must not depend on where the physical cursor happens to
rest. Capturing the native window cannot promise any of that — GDI renders the
composited window surface, so the DPR is whatever the display is, the frame
bleeds in, and a hover tooltip is part of the picture.

CDP solves all three at once, from the renderer:

    Emulation.setDeviceMetricsOverride {width, height, deviceScaleFactor, …}
    Page.captureScreenshot {format: png, captureBeyondViewport: false}

The override pins the CSS viewport AND the device-pixel ratio, so the PNG is
exactly `width*dsf × height*dsf` regardless of the monitor. The frame comes
from the renderer's own surface — there is no window chrome to leak in and the
OS cursor never participates. Nothing is resized, moved, focused or captured
natively; the app window may sit minimized behind another app the whole time.

Discovery mirrors Chromium's: `http://127.0.0.1:<port>/json/list` lists the
page targets, each with a `webSocketDebuggerUrl`. The app is expected to run
with the test-harness feature and `WOWSP_CDP_PORT` set (see
packages/app/tauri/src/webview_args.rs::enable_cdp_port).

This module is test-only infrastructure and is never imported by the app.
"""
from __future__ import annotations

import asyncio
import base64
import json
import struct
import threading
import urllib.request
from pathlib import Path

DEFAULT_DISCOVERY_TIMEOUT = 60.0


class CdpError(RuntimeError):
    """A CDP operation failed (discovery, connect, or a protocol error)."""


def discover_page_url(port: int, timeout: float = DEFAULT_DISCOVERY_TIMEOUT) -> str:
    """Wait for the DevTools endpoint and return the app page's ws URL.

    Picks the first `page` target whose URL is not a devtools/dev-server
    surface (WebView2 also lists internal pages). Raises CdpError when the
    endpoint never appears — the usual cause is a missing
    `--remote-debugging-port` flag, so the message names the opt-in.
    """
    import time

    deadline = time.monotonic() + timeout
    last_err: Exception | None = None
    while time.monotonic() < deadline:
        try:
            with urllib.request.urlopen(
                f"http://127.0.0.1:{port}/json/list", timeout=3.0
            ) as resp:
                targets = json.loads(resp.read().decode())
        except Exception as e:  # noqa: BLE001 — endpoint not up yet
            last_err = e
            time.sleep(0.5)
            continue
        candidates: list[tuple[str, str]] = []
        for target in targets:
            if target.get("type") != "page":
                continue
            url = target.get("url") or ""
            ws = target.get("webSocketDebuggerUrl") or ""
            if not ws or url.startswith(("devtools://", "chrome-extension://")):
                continue
            candidates.append((url, ws))
        if candidates:
            # Prefer the app shell over the tray panel / overlay windows, which
            # are also type=page (tray.html, the overlay surfaces). `main` is
            # created first, so keeping list order is the fallback.
            for url, ws in candidates:
                if "/tray.html" not in url and "overlay" not in url:
                    return ws
            return candidates[0][1]
        last_err = CdpError(f"no usable page target in {json.dumps(targets)[:400]}")
        time.sleep(0.5)
    raise CdpError(
        f"CDP endpoint on 127.0.0.1:{port} unavailable within {timeout:.0f}s — "
        "run the app with --features test-harness and WOWSP_CDP_PORT set "
        f"(last error: {last_err})"
    )


class CdpSession:
    """One CDP websocket session bound to the app page."""

    def __init__(self, ws_url: str):
        self.ws_url = ws_url
        self._ws = None
        self._next_id = 0
        self._pending: dict[int, asyncio.Future] = {}
        self._reader: asyncio.Task | None = None

    async def __aenter__(self) -> "CdpSession":
        import websockets

        self._ws = await websockets.connect(self.ws_url, max_size=64 * 1024 * 1024)
        self._reader = asyncio.create_task(self._read_loop())
        return self

    async def __aexit__(self, *exc) -> None:
        if self._reader is not None:
            self._reader.cancel()
        if self._ws is not None:
            await self._ws.close()

    async def _read_loop(self) -> None:
        reason = "socket closed"
        try:
            async for raw in self._ws:
                msg = json.loads(raw)
                msg_id = msg.get("id")
                if msg_id is not None and msg_id in self._pending:
                    fut = self._pending.pop(msg_id)
                    if not fut.done():
                        fut.set_result(msg)
        except asyncio.CancelledError:
            raise
        except Exception as e:  # noqa: BLE001 — surface as pending failures
            reason = f"socket closed: {e}"
        finally:
            # A CLEAN close (1000/1001) ends the async-for without raising, so
            # the sweep has to live in `finally`: otherwise in-flight calls sit
            # until their own timeout and report a misleading "timed out".
            for fut in self._pending.values():
                if not fut.done():
                    fut.set_exception(CdpError(f"CDP {reason}"))
            self._pending.clear()

    async def call(self, method: str, params: dict | None = None,
                   timeout: float = 30.0) -> dict:
        """Send one CDP command and await its result payload."""
        self._next_id += 1
        msg_id = self._next_id
        fut: asyncio.Future = asyncio.get_running_loop().create_future()
        self._pending[msg_id] = fut
        await self._ws.send(json.dumps({"id": msg_id, "method": method,
                                        "params": params or {}}))
        try:
            msg = await asyncio.wait_for(fut, timeout=timeout)
        except asyncio.TimeoutError as e:
            self._pending.pop(msg_id, None)
            raise CdpError(f"CDP {method} timed out after {timeout:.0f}s") from e
        if "error" in msg:
            raise CdpError(f"CDP {method} failed: {msg['error']}")
        return msg.get("result", {})

    async def evaluate(self, expression: str, timeout: float = 30.0):
        """Evaluate a JS expression and return its JSON value."""
        res = await self.call(
            "Runtime.evaluate",
            {"expression": expression, "returnByValue": True, "awaitPromise": True},
            timeout=timeout,
        )
        if "exceptionDetails" in res:
            raise CdpError(f"JS exception: {res['exceptionDetails']}")
        return res.get("result", {}).get("value")

    async def pin_viewport(self, width: int, height: int, dsf: float) -> None:
        """Pin the CSS viewport and DPR for every later capture.

        `mobile: false` keeps the desktop media queries; `dontSetVisibleSize`
        is deliberately NOT set so the renderer uses the override for layout.
        """
        await self.call(
            "Emulation.setDeviceMetricsOverride",
            {
                "width": width,
                "height": height,
                "deviceScaleFactor": dsf,
                "mobile": False,
                "screenWidth": width,
                "screenHeight": height,
            },
        )

    async def unpin_viewport(self) -> None:
        """Drop the emulation override so a still-running app relayouts to its
        real window size (WebView2 does not reliably reset it on detach)."""
        await self.call("Emulation.clearDeviceMetricsOverride")

    async def screenshot(self, out: Path) -> tuple[int, int]:
        """Capture the current viewport to `out` (PNG); returns its size."""
        res = await self.call(
            "Page.captureScreenshot",
            {"format": "png", "captureBeyondViewport": False, "fromSurface": True},
            timeout=60.0,
        )
        try:
            data = base64.b64decode(res["data"])
        except (KeyError, ValueError) as e:
            raise CdpError(f"Page.captureScreenshot returned no usable data: {e}") from e
        # Validate BEFORE writing: a rejected payload must not leave a fresh
        # bogus PNG on disk that a later conversion pass would happily adopt.
        if data[:8] != b"\x89PNG\r\n\x1a\n" or len(data) < 24:
            raise CdpError("Page.captureScreenshot returned a non-PNG payload")
        # PNG IHDR carries the pixel size; no PIL round-trip (a missing Pillow
        # would otherwise turn a GOOD capture into a failed one).
        size = struct.unpack(">II", data[16:24])
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_bytes(data)
        return size


class CdpCapture:
    """A long-lived CDP session for a batch run.

    128 gallery tiles = 128 captures. Reconnecting (and re-pinning) per frame
    costs a websocket handshake each time and makes a dropped socket look like
    a per-tile failure; one session for the whole run is both faster and the
    natural failure unit (a dead endpoint fails the run, not one tile).

    The session is created once and driven from a dedicated event loop thread,
    so callers stay synchronous (the rest of the rig is HTTP-synchronous).
    """

    def __init__(self, port: int, width: int, height: int, dsf: float):
        self.port = port
        self.width = width
        self.height = height
        self.dsf = dsf
        self._loop: asyncio.AbstractEventLoop | None = None
        self._thread: threading.Thread | None = None
        self._session: CdpSession | None = None

    def __enter__(self) -> "CdpCapture":
        self._loop = asyncio.new_event_loop()
        self._thread = threading.Thread(
            target=self._loop.run_forever, name="wowsp-cdp", daemon=True
        )
        self._thread.start()
        try:
            self._session = self._run(self._open())
            self._run(self._session.pin_viewport(self.width, self.height, self.dsf))
        except BaseException:
            # Python does not call __exit__ when __enter__ raises, so the
            # loop thread would keep running on an empty loop forever.
            self._shutdown()
            raise
        return self

    def __exit__(self, *exc) -> None:
        self._shutdown()

    def _shutdown(self) -> None:
        try:
            if self._session is not None:
                try:
                    self._run(self._session.unpin_viewport(), timeout=15.0)
                except Exception:  # noqa: BLE001 — teardown is best-effort
                    pass
                try:
                    self._run(self._session.__aexit__(None, None, None))
                except Exception:  # noqa: BLE001 — teardown is best-effort
                    pass
                self._session = None
        finally:
            loop, thread = self._loop, self._thread
            if loop is not None:
                loop.call_soon_threadsafe(loop.stop)
            if thread is not None:
                thread.join(timeout=5.0)
            if loop is not None and not loop.is_running():
                loop.close()
            self._loop = None
            self._thread = None

    async def _open(self) -> CdpSession:
        ws = discover_page_url(self.port)
        session = await CdpSession(ws).__aenter__()
        return session

    def _run(self, coro, timeout: float = 120.0):
        """Run `coro` on the session's loop and wait for its result."""
        assert self._loop is not None
        fut = asyncio.run_coroutine_threadsafe(coro, self._loop)
        return fut.result(timeout=timeout)

    def capture(self, out: Path) -> tuple[int, int]:
        assert self._session is not None
        return self._run(self._session.screenshot(out))


def capture_sync(port: int, out: Path, width: int, height: int, dsf: float) -> tuple[int, int]:
    """One-shot convenience wrapper (discover → pin → shoot) for ad-hoc use."""
    with CdpCapture(port, width, height, dsf) as cap:
        return cap.capture(out)
