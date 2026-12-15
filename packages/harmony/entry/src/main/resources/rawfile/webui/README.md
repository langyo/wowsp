# rawfile/webui — webui build mirror (gitignored)

UNTESTED SKELETON — generated 2026-12-15; no HarmonyOS device or DevEco Studio run has validated it.

`packages/harmony/sync_webui.py` mirrors the webui production build
(`<repo>/dist/webui`, the output of `pnpm build`) into this directory so
DevEco packs it into the HAP as rawfile assets. `Index.ets` serves it
through `onInterceptRequest` under the virtual origin `https://wowsp.local/`
(see the header comment of `entry/src/main/ets/pages/Index.ets`).

Everything here is build output and never committed — `packages/harmony/.gitignore`
ignores the directory except this README and the `.gitkeep`. After cloning:

```bash
pnpm build
python packages/harmony/sync_webui.py
```

