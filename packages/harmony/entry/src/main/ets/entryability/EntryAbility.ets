// WoWSP HarmonyOS shell — UIAbility (Stage model).
// UNTESTED SKELETON — generated 2026-12-15; no HarmonyOS device or DevEco
// Studio run has validated it. See packages/harmony/README.md and
// docs/en/guides/harmonyos.md before relying on anything here.
//
// Phone-shell system-bar handling, mirroring MainActivity.kt on Android:
// the window is switched to full-screen (immersive) layout so the page
// extends under the status bar and the navigation indicator, and the real
// avoid-area heights are published to AppStorage (in vp) so Index.ets can
// pad the Web component clear of the bars. Android WebView reports 0 for
// env(safe-area-inset-*) on bar-only (no-notch) screens, which is why the
// Kotlin side insets the webview by WindowInsets instead of trusting CSS;
// the same decision is made here. The IME is folded in the same way: the
// keyboard avoid area joins the bottom padding through max(), not sum —
// while the keyboard is up its inset already covers the indicator strip.

import { AbilityConstant, UIAbility, Want } from '@kit.AbilityKit';
import { window } from '@kit.ArkUI';
import { BusinessError } from '@kit.BasicServicesKit';
import { hilog } from '@kit.PerformanceAnalysisKit';

const LOG_DOMAIN: number = 0x0001;
const LOG_TAG: string = 'WoWSPShell';

/** Dark shell backing color (same as MainActivity.kt's decor-view color). */
const SHELL_COLOR: string = '#161B26';

/** AppStorage keys Index.ets pads the Web component with (vp). */
const KEY_TOP: string = 'wowsp.avoid.top';
const KEY_BOTTOM: string = 'wowsp.avoid.bottom';
const KEY_LEFT: string = 'wowsp.avoid.left';
const KEY_RIGHT: string = 'wowsp.avoid.right';

export default class EntryAbility extends UIAbility {
  onCreate(want: Want, launchParam: AbilityConstant.LaunchParam): void {
    hilog.info(LOG_DOMAIN, LOG_TAG, 'Ability onCreate');
  }

  onDestroy(): void {
    hilog.info(LOG_DOMAIN, LOG_TAG, 'Ability onDestroy');
  }

  onWindowStageCreate(windowStage: window.WindowStage): void {
    hilog.info(LOG_DOMAIN, LOG_TAG, 'Ability onWindowStageCreate');
    try {
      const win: window.Window = windowStage.getMainWindowSync();
      // Immersive layout: components may overlap the status bar and the
      // navigation indicator; the padding published below keeps the
      // interactive area clear of them.
      win.setWindowLayoutFullScreen(true).then(() => {
        this.publishAvoidAreas(win);
      }).catch((err: BusinessError) => {
        hilog.error(LOG_DOMAIN, LOG_TAG, 'setWindowLayoutFullScreen failed: %{public}s', err.message);
      });
      // Publish the current values right away (before the promise resolves)
      // so the very first frame already lays out clear of the bars, and
      // again on every change (rotation, keyboard, bar toggles).
      this.publishAvoidAreas(win);
      win.on('avoidAreaChange', (_info: window.AvoidAreaOptions) => {
        this.publishAvoidAreas(win);
      });
      // Match the system bars to the dark shell (cosmetic only).
      win.setWindowSystemBarProperties({
        statusBarColor: SHELL_COLOR,
        statusBarContentColor: '#FFFFFF',
        navigationBarColor: SHELL_COLOR,
        navigationBarContentColor: '#FFFFFF',
      }).catch((err: BusinessError) => {
        hilog.warn(LOG_DOMAIN, LOG_TAG, 'setWindowSystemBarProperties failed: %{public}s', err.message);
      });
    } catch (err) {
      hilog.error(LOG_DOMAIN, LOG_TAG, 'window setup failed: %{public}s', JSON.stringify(err));
    }

    windowStage.loadContent('pages/Index', (err) => {
      if (err.code) {
        hilog.error(LOG_DOMAIN, LOG_TAG, 'Failed to load the content. Cause: %{public}s', JSON.stringify(err));
        return;
      }
      hilog.info(LOG_DOMAIN, LOG_TAG, 'Succeeded in loading the content.');
    });
  }

  onWindowStageDestroy(): void {
    hilog.info(LOG_DOMAIN, LOG_TAG, 'Ability onWindowStageDestroy');
  }

  onForeground(): void {
    hilog.info(LOG_DOMAIN, LOG_TAG, 'Ability onForeground');
  }

  onBackground(): void {
    hilog.info(LOG_DOMAIN, LOG_TAG, 'Ability onBackground');
  }

  /**
   * Read the status-bar / navigation-indicator / keyboard avoid areas (px)
   * and publish them to AppStorage in vp for Index.ets. Safe to call
   * repeatedly; every value is overwritten.
   */
  private publishAvoidAreas(win: window.Window): void {
    try {
      const system: window.AvoidArea = win.getWindowAvoidArea(window.AvoidAreaType.TYPE_SYSTEM);
      const indicator: window.AvoidArea =
        win.getWindowAvoidArea(window.AvoidAreaType.TYPE_NAVIGATION_INDICATOR);
      const keyboard: window.AvoidArea = win.getWindowAvoidArea(window.AvoidAreaType.TYPE_KEYBOARD);
      AppStorage.setOrCreate(KEY_TOP, px2vp(system.topRect.height));
      // max(), not sum — see the file header.
      AppStorage.setOrCreate(KEY_BOTTOM, px2vp(Math.max(indicator.bottomRect.height, keyboard.bottomRect.height)));
      AppStorage.setOrCreate(KEY_LEFT, px2vp(Math.max(system.leftRect.width, indicator.leftRect.width)));
      AppStorage.setOrCreate(KEY_RIGHT, px2vp(Math.max(system.rightRect.width, indicator.rightRect.width)));
    } catch (err) {
      hilog.warn(LOG_DOMAIN, LOG_TAG, 'getWindowAvoidArea failed: %{public}s', JSON.stringify(err));
    }
  }
}
