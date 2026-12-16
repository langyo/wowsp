// WoWSP HarmonyOS shell — the only page: an ArkWeb Web component hosting
// the webui production build.
// UNTESTED SKELETON — generated 2026-12-15; no HarmonyOS device or DevEco
// Studio run has validated it. See packages/harmony/README.md and
// docs/en/guides/harmonyos.md before relying on anything here.
//
// HOW THE WEBUI IS SERVED. dist/webui is mirrored into
// entry/src/main/resources/rawfile/webui/ by packages/harmony/sync_webui.py.
// The page is NOT loaded through $rawfile() / resource://rawfile/: pages
// on the resource protocol carry a NULL origin, and the ArkWeb kernel
// blocks cross-origin sub-resource loads under the file/resource schemes
// (the official "Resolving Cross-Origin Resource Access" guide). The
// webui build also relies on an origin root: Vite emits absolute
// /assets/... URLs (base: '/') and vue-router runs in history mode. So
// the shell follows the guide's method 1: the Web component loads a
// VIRTUAL HTTPS origin and onInterceptRequest answers every request under
// it from rawfile, serving index.html for extension-less paths (the
// history-mode routes). Nothing under the virtual origin reaches the
// network; every other URL (Wargaming API, GitHub, cache-mesh nodes, ...)
// returns null and loads normally — which is why module.json5 declares
// ohos.permission.INTERNET.

import { webview } from '@kit.ArkWeb';
import { router } from '@kit.ArkUI';
import { hilog } from '@kit.PerformanceAnalysisKit';

const LOG_DOMAIN: number = 0x0001;
const LOG_TAG: string = 'WoWSPShell';

/**
 * Virtual origin the webui is served under. `.local` is reserved for mDNS
 * (RFC 6762) and never resolves on the public Internet, so it cannot
 * collide with a real domain; onInterceptRequest answers before any
 * network activity, so the name is never looked up.
 */
const VIRTUAL_ORIGIN: string = 'https://wowsp.local';

/** rawfile sub-directory sync_webui.py mirrors dist/webui into. */
const RAWFILE_ROOT: string = 'webui';

/** Dark shell backing color (same as MainActivity.kt's decor-view color). */
const SHELL_COLOR: string = '#161B26';

/** Set true while developing to inspect the page with DevTools (hdc + chrome://inspect). */
const WEB_DEBUGGING: boolean = false;

/** Extension -> MIME type for intercepted responses; unknown -> byte stream. */
function mimeTypeFor(path: string): string {
  const dot: number = path.lastIndexOf('.');
  if (dot < 0) {
    return 'application/octet-stream';
  }
  const ext: string = path.substring(dot + 1).toLowerCase();
  switch (ext) {
    case 'html':
      return 'text/html';
    case 'js':
    case 'mjs':
      return 'text/javascript';
    case 'css':
      return 'text/css';
    case 'json':
    case 'map':
    case 'webmanifest':
      return 'application/json';
    case 'svg':
      return 'image/svg+xml';
    case 'png':
      return 'image/png';
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'webp':
      return 'image/webp';
    case 'gif':
      return 'image/gif';
    case 'ico':
      return 'image/x-icon';
    case 'wasm':
      return 'application/wasm';
    case 'woff':
      return 'font/woff';
    case 'woff2':
      return 'font/woff2';
    case 'ttf':
      return 'font/ttf';
    case 'txt':
      return 'text/plain';
    case 'xml':
      return 'application/xml';
    default:
      return 'application/octet-stream';
  }
}

/** Build an empty response with the given status (used for misses). */
function statusResponse(code: number, reason: string): WebResourceResponse {
  const response: WebResourceResponse = new WebResourceResponse();
  response.setResponseData('');
  response.setResponseEncoding('utf-8');
  response.setResponseMimeType('text/plain');
  response.setResponseCode(code);
  response.setReasonMessage(reason);
  response.setResponseIsReady(true);
  return response;
}

@Entry
@Component
struct Index {
  private webController: webview.WebviewController = new webview.WebviewController();
  @State pageLoading: boolean = true;
  // Avoid-area padding published by EntryAbility (vp).
  @StorageLink('wowsp.avoid.top') avoidTop: number = 0;
  @StorageLink('wowsp.avoid.bottom') avoidBottom: number = 0;
  @StorageLink('wowsp.avoid.left') avoidLeft: number = 0;
  @StorageLink('wowsp.avoid.right') avoidRight: number = 0;

  aboutToAppear(): void {
    if (WEB_DEBUGGING) {
      // Static, callable before the controller is bound to a Web component,
      // and must run on the UI thread (the official DevTools sample calls it
      // here too). Throws 401 on a bad argument; a failure must not take the
      // page down — debugging is a dev aid only.
      try {
        webview.WebviewController.setWebDebuggingAccess(true);
      } catch (err) {
        hilog.warn(LOG_DOMAIN, LOG_TAG, 'setWebDebuggingAccess failed: %{public}s', JSON.stringify(err));
      }
    }
  }

  /**
   * onInterceptRequest body: map a request under VIRTUAL_ORIGIN to a rawfile,
   * or return null so the request proceeds in the original (network) mode.
   */
  private serveLocal(url: string): WebResourceResponse | null {
    if (!url.startsWith(VIRTUAL_ORIGIN + '/')) {
      return null;
    }
    let path: string = url.substring(VIRTUAL_ORIGIN.length + 1);
    const query: number = path.indexOf('?');
    if (query >= 0) {
      path = path.substring(0, query);
    }
    const fragment: number = path.indexOf('#');
    if (fragment >= 0) {
      path = path.substring(0, fragment);
    }
    // Path-traversal guard: refuse `..` segments outright instead of
    // normalizing — the interceptor is the only thing standing between the
    // page and the rest of the rawfile tree.
    if (path.indexOf('..') >= 0 || path.startsWith('/')) {
      return statusResponse(403, 'Forbidden');
    }
    // History-mode fallback: an empty last segment is a directory index;
    // an extension-less last segment is a vue-router route (/playtime, ...)
    // and re-serves the SPA shell. A missing hashed asset keeps its 404 below.
    const lastSlash: number = path.lastIndexOf('/');
    const lastSegment: string = path.substring(lastSlash + 1);
    if (lastSegment.length === 0) {
      path = path + 'index.html';
    } else if (lastSegment.indexOf('.') < 0) {
      path = 'index.html';
    }
    const rel: string = RAWFILE_ROOT + '/' + path;
    let bytes: Uint8Array;
    try {
      // Throws (BusinessError) when the rawfile does not exist — the
      // existence check and the read in one call.
      //
      // WHY NOT setResponseData(fd) for the big chunks: resourceManager's
      // RawFileDescriptor is the fd of the whole HAP the rawfile lives in,
      // and a rawfile is located by fd + offset + length. WebResourceResponse
      // accepts a BARE fd with no offset/length, so an fd response would
      // read from the HAP's start, not the file — the ArrayBuffer copy is the
      // only correct route for in-HAP rawfiles (resourceManager reference,
      // RawFileDescriptor; ArkWeb WebResourceResponse.setResponseData).
      bytes = getContext(this).resourceManager.getRawFileContentSync(rel);
    } catch (err) {
      hilog.warn(LOG_DOMAIN, LOG_TAG, 'rawfile miss: %{public}s', rel);
      return statusResponse(404, 'Not Found');
    }
    // Hand the kernel an exact-size ArrayBuffer copy (a Uint8Array may be a
    // view over a larger pool, which must not leak into the response).
    const buffer: ArrayBuffer = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(buffer).set(bytes);
    const response: WebResourceResponse = new WebResourceResponse();
    response.setResponseData(buffer);
    response.setResponseEncoding('utf-8');
    response.setResponseMimeType(mimeTypeFor(path));
    response.setResponseCode(200);
    response.setReasonMessage('OK');
    response.setResponseIsReady(true);
    return response;
  }

  build() {
    Column() {
      Web({ src: VIRTUAL_ORIGIN + '/index.html', controller: this.webController })
        .javaScriptAccess(true)
        .domStorageAccess(true)
        .mixedMode(MixedMode.None)
        // API 12+ defaults this to false already; spelled out for intent.
        .fileAccess(false)
        .width('100%')
        .height('100%')
        .backgroundColor(SHELL_COLOR)
        .onPageBegin((event) => {
          if (event) {
            hilog.info(LOG_DOMAIN, LOG_TAG, 'page begin: %{public}s', event.url);
          }
        })
        .onPageEnd((event) => {
          this.pageLoading = false;
          if (event) {
            hilog.info(LOG_DOMAIN, LOG_TAG, 'page end: %{public}s', event.url);
          }
        })
        .onConsole((event) => {
          if (event) {
            hilog.info(LOG_DOMAIN, LOG_TAG, '[web] %{public}s', event.message.getMessage());
          }
          return true; // true: already logged, do not print again
        })
        .onErrorReceive((event) => {
          if (event) {
            hilog.error(LOG_DOMAIN, LOG_TAG, 'load error %{public}d (%{public}s): %{public}s',
              event.error.getErrorCode(), event.error.getErrorInfo(), event.request.getRequestUrl());
          }
        })
        .onInterceptRequest((event) => {
          if (!event) {
            return null;
          }
          return this.serveLocal(event.request.getRequestUrl());
        })
    }
    .width('100%')
    .height('100%')
    .padding({
      top: this.avoidTop,
      bottom: this.avoidBottom,
      left: this.avoidLeft,
      right: this.avoidRight,
    })
    .backgroundColor(SHELL_COLOR)
  }

  /**
   * Android back-gesture equivalent, mirroring MainActivity.kt's bridge:
   * hikari's back guards are real history entries (history.state.__hkBack),
   * so a webview backward pops the topmost sheet/drawer exactly like the
   * Kotlin path; with no web history left the exit is handed to the system
   * (returning false runs the default behavior, which takes the ability out
   * of the foreground — the equivalent of MainActivity.finish()). router.back()
   * is a no-op with a single page and kept only for a multi-page shell.
   */
  onBackPress(): boolean {
    try {
      if (this.webController.accessBackward()) {
        this.webController.backward();
        return true;
      }
    } catch (err) {
      hilog.warn(LOG_DOMAIN, LOG_TAG, 'back bridge: %{public}s', JSON.stringify(err));
    }
    router.back();
    return false;
  }
}
