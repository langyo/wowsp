"""WoWSP visual regression tests.

External Python scripts that drive a running Tauri app (built with the
`test-harness` cargo feature): DOM reads and navigation go through the
dev-only HTTP control server, and captures come from the WebView2 DevTools
protocol at a pinned viewport x DPR (scripts/visual/cdp.py) — so a frame
carries no window chrome and never depends on the display's scale.

Unlike the old frontend-bundled autoTest.ts, this code is NEVER shipped to
users — it lives entirely in scripts/ and only runs during development.
"""
