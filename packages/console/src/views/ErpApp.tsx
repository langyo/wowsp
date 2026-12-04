/**
 * /erp console — the Feishu-gated review console (the hikari rebuild of
 * the retired embedded page in relay-core/src/erp.rs).
 *
 * Flow: getErpSession() gates everything — ok:false lands on the sign-in
 * panel; ok:true opens the HkAdminShell with the whoami identity in the
 * header, the sidebar as the sole navigator (the header tab row was
 * removed — it only duplicated the sidebar), and the active view's filter
 * (feedback status / replay scope) riding the header's centre group. The
 * sidebar also carries the 贡献名单 (lifetime credits) page. Every mutation
 * confirms through HkConfirmDialog; errors toast.
 *
 * THE AUTH SURFACES ARE HIKARI'S (2026-12-04 family ruling: no bare
 * main element, no bare text, no hand-rolled centering on any auth page):
 *
 *   ┌──────────────────────┬───────────────────────────────────────────────┐
 *   │ state                │ surface                                       │
 *   ├──────────────────────┼───────────────────────────────────────────────┤
 *   │ first load           │ HkLoadingVeil                                 │
 *   │ signed out           │ HkAuthScreen + HkAuthCard, with the failure   │
 *   │  → sign in again     │ reason as an HkAlert in the screen's stage,   │
 *   │                      │ stacked above the card (the card has no error │
 *   │                      │ slot — `default` is the form body)            │
 *   │ failed sign-in that  │ HkAuthHandoff status="failed", explicitly     │
 *   │  retrying won't fix  │ `actions={["retry","back"]}` — upstream's     │
 *   │  (allowlist verdict) │ failed default is `["back"]` only             │
 *   │ session ended by the │ HkAuthHandoff status="expired"                │
 *   │  console itself      │                                               │
 *   └──────────────────────┴───────────────────────────────────────────────┘
 *
 * Centering is STRUCTURAL (HkAuthScreen's three-row shell); this file
 * carries no auth-page geometry of its own — the old .erp-login-wrap
 * min-height:100dvh flex block is gone. All copy comes from
 * erp/authCopy.ts (11 locales, see res/i18n/locales/<locale>/erp.json).
 */

import { computed, defineComponent, onMounted, ref, watch, type PropType } from "vue";
import {
  HkAdminHeader,
  HkAdminShell,
  HAlert,
  HkAuthCard,
  HkAuthHandoff,
  HkAuthScreen,
  HAvatar,
  HButton,
  HkConfirmDialog,
  HNavItem,
  HkLoadingVeil,
  HModal,
  HToast,
  HTabs,
} from "@celestia-island/hikari";
import { MessageSquareText, Package, Trophy, Users } from "@lucide/vue";

import { erpLogin, erpLogout, getErpSession, type ErpSession } from "@/shared/api";
import { erpCopyFor, resolveConsoleLocale } from "@/shared/i18n";

import CreditsView from "./erp/CreditsView";
import FeedbackView, { FEEDBACK_STATUS_TABS } from "./erp/FeedbackView";
import ReplayAdminView, { REPLAY_SCOPE_TABS, type ReplayScope } from "./erp/ReplayAdminView";
import PeopleView from "./erp/PeopleView";
import {
  authErrorText,
  landsOnFailedScreen,
  normalizeReason,
  PROBE_REFUSED_REASON,
} from "./erp/authCopy";
import { useConfirm } from "./erp/confirm";

type ViewKey = "feedback" | "replays" | "credits" | "people";

/** Which auth surface the page is showing — see the header's table. */
type Phase = "loading" | "login" | "failed" | "expired" | "ready";

/** Page-level layout styles only (component chrome is hikari's). The
 *  fill chain hands the shell's definite viewport height down to the
 *  view: the shell's padded scroll child stretches (min-height:100%),
 *  `.erp-view` grows with it, and the active table region (`.erp-table`)
 *  consumes the remainder so the HkAdminTablePage card / empty state
 *  fills the space short content leaves over instead of baring canvas. */
const ERP_STYLES = `
.erp-root { height: 100%; }
.erp-root .s-admin-shell-scroll > .hk-scroll-container-viewport > div { min-height: 100%; display: flex; flex-direction: column; }
.erp-view { flex: 1 1 auto; display: flex; flex-direction: column; gap: var(--space-16, 1rem); min-height: 0; }
.erp-table { flex: 1 1 auto; display: flex; flex-direction: column; min-height: 0; }
.erp-table > div { flex: 1 1 auto; display: flex; flex-direction: column; }
.erp-table > div > .hk-empty-state { flex: 1 1 auto; max-width: none; }
.erp-table > div > .hk-card { flex: 1 1 auto; }
.erp-muted { color: rgb(var(--color-muted)); font-size: var(--text-sm, 0.8125rem); }
.erp-row-actions { display: flex; gap: var(--space-6, 6px); flex-wrap: wrap; margin-top: var(--space-6, 6px); align-items: center; }
.erp-pager { display: flex; gap: var(--space-8, 8px); align-items: center; flex-wrap: wrap; }
.erp-head-row { display: flex; align-items: center; gap: var(--space-12, 12px); flex-wrap: wrap; }
.erp-head-actions { display: flex; gap: var(--space-8, 8px); flex-wrap: wrap; margin-inline-start: auto; }
.erp-section-title { font-size: var(--text-md, 0.9375rem); font-weight: 600; margin: 0 0 var(--space-8, 8px); }
.erp-modal-actions { display: flex; justify-content: flex-end; gap: var(--space-8, 8px); }
.erp-form-col { display: flex; flex-direction: column; gap: var(--space-12, 12px); }
.erp-auth-stack { display: inline-flex; flex-direction: column; gap: var(--space-12, 12px); min-width: 0; max-width: 100%; }
.erp-side { display: flex; flex-direction: column; height: 100%; padding: var(--space-16, 16px) var(--space-12, 12px); gap: var(--space-12, 12px); }
.erp-brand { font-size: var(--text-lg, 1.0625rem); font-weight: 700; margin: 0; padding: 0 var(--space-8, 8px); }
.erp-side-nav { display: flex; flex-direction: column; gap: var(--space-4, 4px); }
.erp-side-foot { margin-top: auto; display: flex; flex-direction: column; gap: var(--space-8, 8px); min-width: 0; }
.erp-who { display: flex; align-items: center; gap: var(--space-8, 8px); padding: var(--space-6, 6px) var(--space-8, 8px); border-radius: var(--radius-md, 8px); background: color-mix(in srgb, rgb(var(--color-primary)) 8%, transparent); min-width: 0; }
.erp-who span { font-size: var(--text-sm, 0.8125rem); font-weight: 600; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.erp-people-name { display: flex; align-items: center; gap: var(--space-8, 8px); min-width: 0; }
.erp-people-mono { font-family: var(--font-mono, monospace); font-size: var(--text-xs, 0.75rem); color: rgb(var(--color-muted)); word-break: break-all; }
.erp-people-admin { color: rgb(var(--color-primary)); font-weight: 600; font-size: var(--text-sm, 0.8125rem); }
.erp-people-member { color: rgb(var(--color-success)); font-weight: 600; font-size: var(--text-sm, 0.8125rem); }
`;

/**
 * HkAvatar renders <img> for any non-empty src with no error fallback
 * (HkAdminHeader rolls its own onError letter fallback) — a dead profile
 * URL (the anonymized session's placeholder avatar) then shows a
 * broken-image glyph in the sidebar. Probe each URL once with an Image
 * and drop dead ones back to the initials view.
 */
const SafeAvatar = defineComponent({
  name: "SafeAvatar",
  props: {
    src: { type: String, default: "" },
    name: { type: String, default: "" },
    size: { type: String as PropType<"sm" | "md" | "lg">, default: "md" },
  },
  setup(props) {
    const ok = ref(true);
    watch(
      () => props.src,
      (src) => {
        ok.value = true;
        if (src) {
          const probe = new Image();
          probe.onerror = () => (ok.value = false);
          probe.src = src;
        }
      },
      { immediate: true },
    );
    return () => <HAvatar name={props.name} src={ok.value ? props.src : ""} size={props.size} />;
  },
});

export default defineComponent({
  name: "ErpApp",
  setup() {
    const phase = ref<Phase>("loading");
    const session = ref<ErpSession | null>(null);
    /** The ?login=failed&reason=… code, normalized; "" when the visit is a
     *  plain unauthenticated one. */
    const loginReason = ref("");
    const view = ref<ViewKey>("feedback");
    const loggingOut = ref(false);
    // The console's locale — resolved once, before the first surface is
    // chosen, so no surface can paint English and then flip. Hikari's
    // own chrome strings follow it through setLocale (in main-erp.ts).
    // The copy resolves THROUGH the shipped table (not a module-level
    // binding), so the surfaces cannot disagree with the entry point.
    const locale = resolveConsoleLocale();

    const copy = computed(() => erpCopyFor(locale));

    // The sentence for the current reason. `authErrorText` is async because
    // an RFC code is worded from hikari's own catalog, whose locale bundle
    // loads on demand — the render reads this ref, and the reason (never
    // the whole app) re-words when the code or the dialect changes.
    const reasonText = ref("");
    watch(
      loginReason,
      (reason) => {
        const want = reason;
        void authErrorText(reason, locale).then((text) => {
          // A newer reason already claimed the ref: this answer is stale.
          if (loginReason.value === want) reasonText.value = text;
        });
      },
      { immediate: true },
    );

    // Both per-view filters ride the header's centre group, so their
    // state must live HERE (the header and each table both bind it).
    const statusFilter = ref("");
    // The replay scope defaults to "recorded": identities with no
    // recordings on the cloud stay hidden until 全部 is picked.
    const replayScope = ref<ReplayScope>("recorded");

    const { state: confirmState, confirm, onConfirm, onCancel } = useConfirm();

    onMounted(async () => {
      /** The session probe did not ANSWER at all (vs. answering `ok:false`). */
      let probeRefused = false;
      try {
        const s = await getErpSession();
        if (s.ok) {
          session.value = s;
          phase.value = "ready";
          return;
        }
      } catch {
        // Not the same thing as an anonymous session: remember that the
        // probe failed so the card can say so (see the landing note below).
        probeRefused = true;
      }
      // THE LANDING IS ONE OF TWO SURFACES (see the header table): a
      // failure a retry cannot fix (allowlist verdict) is a terminal
      // hand-off with retry/back; everything else keeps the form and puts
      // the reason above it.
      //
      // A REJECTED probe is itself a reason: the browser reached the app but
      // the session check did not answer (the worker 4xx/5xx'd or the edge
      // refused). Landing on a blank card would tell the user nothing — the
      // same "your account is broken?" silence the census set out to kill —
      // so the neutral probe sentence rides the SAME alert rail (and, being
      // a transient verdict, stays on the card with its way forward).
      const params = new URLSearchParams(window.location.search);
      const fromUrl =
        params.get("login") === "failed" ? normalizeReason(params.get("reason")) || "unknown" : "";
      loginReason.value = fromUrl || (probeRefused ? PROBE_REFUSED_REASON : "");
      phase.value = loginReason.value && landsOnFailedScreen(loginReason.value) ? "failed" : "login";
    });

    /** Back to a plain sign-in landing (the form, no leftover reason). */
    function showLogin(): void {
      loginReason.value = "";
      phase.value = "login";
    }

    /** The session is gone (a 401 anywhere, or the console ended it): the
     *  card comes back and asks for a fresh sign-in — no reason code, the
     *  user did not fail anything. */
    function loseSession(): void {
      session.value = null;
      showLogin();
    }

    /** The console closed the session itself (the logout button): the
     *  "expired" terminal screen tells the user why they are back here
     *  instead of landing them on a form that looks like a first visit. */
    function endSession(): void {
      session.value = null;
      loginReason.value = "";
      phase.value = "expired";
    }

    function askLogout(): void {
      confirm(
        {
          title: "退出登录",
          message: "将清除本机的后台会话 Cookie，需要重新通过飞书登录。",
          confirmLabel: "退出",
        },
        async () => {
          loggingOut.value = true;
          try {
            await erpLogout();
          } finally {
            loggingOut.value = false;
            endSession();
          }
        },
      );
    }

    // A stale admin cookie (env list changed since mint) must not keep
    // a demoted holder on an admin-only view.
    watch(
      () => session.value?.admin,
      (admin) => {
        if (!admin && view.value === "people") view.value = "feedback";
      },
    );

    // Bound slot objects — an inline literal is not normalized to slots
    // (the same gotcha HkAdminTablePage documents). Reactive props (the
    // header filters, the session) ride inline instead so they re-bind
    // on render.
    const peopleSlots = { onSessionLost: loseSession };

    const navFeedbackSlots = {
      icon: () => <MessageSquareText size={16} />,
      default: () => "反馈记录",
    };
    const navReplaysSlots = {
      icon: () => <Package size={16} />,
      default: () => "录像征集",
    };
    const navCreditsSlots = {
      icon: () => <Trophy size={16} />,
      default: () => "贡献名单",
    };
    const navPeopleSlots = {
      icon: () => <Users size={16} />,
      default: () => "人员管理",
    };

    const shellSlots = {
      header: (p: {
        showHamburger: boolean;
        compact: boolean;
        onHamburger: () => void;
        onOpenDrawer: () => void;
      }) => (
        <HkAdminHeader
          username={session.value?.name || "飞书用户"}
          avatarUrl={session.value?.avatar || ""}
          showHamburger={p.showHamburger}
          compact={p.compact}
          avatarAction={p.showHamburger ? "drawer" : "menu"}
          onHamburger={p.onHamburger}
          onAvatarClick={p.onOpenDrawer}
          logoutLabel="退出登录"
          onLogout={askLogout}
        >
          {{
            // The header's centre group carries the ACTIVE VIEW'S FILTER
            // — the feedback status tabs or the replays 有录像/全部 scope
            // tabs — the balanced three-zone grid pins it to the true
            // viewport middle (the shittim-chest console grammar). The
            // former view-switcher tab row is gone: it only duplicated
            // the sidebar nav. Other views leave the centre empty.
            center: () =>
              view.value === "feedback" ? (
                <HTabs
                  variant="segmented"
                  modelValue={statusFilter.value}
                  onUpdate:modelValue={(v: string) => (statusFilter.value = v)}
                  tabs={FEEDBACK_STATUS_TABS}
                />
              ) : view.value === "replays" ? (
                <HTabs
                  variant="segmented"
                  modelValue={replayScope.value}
                  onUpdate:modelValue={(v: string) => (replayScope.value = v as ReplayScope)}
                  tabs={REPLAY_SCOPE_TABS}
                />
              ) : null,
            "avatar-modal": (modal: { open: boolean; onUpdateOpen: (v: boolean) => void }) => (
              <HModal
                modelValue={modal.open}
                onUpdate:modelValue={modal.onUpdateOpen}
                title="当前账号"
                width="22rem"
              >
                {{
                  default: () => (
                    <div class="erp-form-col">
                      <SafeAvatar name={session.value?.name || "飞书用户"} src={session.value?.avatar || ""} />
                      <span>{session.value?.name || "飞书用户"}</span>
                      <span class="erp-muted">通过飞书 OAuth 登录的允许名单成员。</span>
                    </div>
                  ),
                }}
              </HModal>
            ),
          }}
        </HkAdminHeader>
      ),
      sidebar: (p: { onNavigate: () => void }) => (
        <div class="erp-side">
          <h1 class="erp-brand">WoWSP 反馈台</h1>
          <nav class="erp-side-nav">
            <HNavItem
              active={view.value === "feedback"}
              onClick={() => {
                view.value = "feedback";
                p.onNavigate();
              }}
            >
              {navFeedbackSlots}
            </HNavItem>
            <HNavItem
              active={view.value === "replays"}
              onClick={() => {
                view.value = "replays";
                p.onNavigate();
              }}
            >
              {navReplaysSlots}
            </HNavItem>
            <HNavItem
              active={view.value === "credits"}
              onClick={() => {
                view.value = "credits";
                p.onNavigate();
              }}
            >
              {navCreditsSlots}
            </HNavItem>
            {session.value?.admin ? (
              <HNavItem
                active={view.value === "people"}
                onClick={() => {
                  view.value = "people";
                  p.onNavigate();
                }}
              >
                {navPeopleSlots}
              </HNavItem>
            ) : null}
          </nav>
          <div class="erp-side-foot">
            <div class="erp-who">
              <SafeAvatar name={session.value?.name || "飞书用户"} src={session.value?.avatar || ""} size="sm" />
              <span>{session.value?.name || "飞书用户"}</span>
            </div>
          </div>
        </div>
      ),
      userPanel: (p: { onNavigate: () => void }) => (
        <div class="erp-form-col">
          <HButton
            variant="secondary"
            block
            onClick={() => {
              askLogout();
              p.onNavigate();
            }}
          >
            退出登录
          </HButton>
        </div>
      ),
      content: () =>
        view.value === "feedback" ? (
          <FeedbackView onSessionLost={loseSession} filter={statusFilter.value} />
        ) : view.value === "replays" ? (
          <ReplayAdminView onSessionLost={loseSession} scope={replayScope.value} />
        ) : view.value === "credits" ? (
          <CreditsView onSessionLost={loseSession} />
        ) : session.value?.admin ? (
          <PeopleView {...peopleSlots} />
        ) : null,
      overlays: () => (
        <>
          <HToast />
          <HkConfirmDialog
            open={confirmState.open}
            onUpdate:open={(v: boolean) => (confirmState.open = v)}
            title={confirmState.title}
            message={confirmState.message}
            confirmLabel={confirmState.confirmLabel}
            confirmVariant={confirmState.danger ? "danger" : "primary"}
            loading={confirmState.loading || loggingOut.value}
            onConfirm={() => void onConfirm()}
            onCancel={onCancel}
          />
        </>
      ),
    };

    // The sign-in panel: hikari's shell (structural centering, no dvh
    // arithmetic here) around one auth card. HkAuthCard has NO error slot
    // and no `top` slot either (its whole body is `default`; `footer` is a
    // helper-row area), so the reason CANNOT ride the card without
    // becoming its form body — the exact S0 the census caught. It rides
    // the SCREEN's stage instead, as the family's icon-led alert stacked
    // directly above the card: one auth surface, error above the form, and
    // no hand-built geometry (the stack is `inline-flex` + the shared
    // spacing token; hikari owns the centering).
    const loginPanel = () => (
      <HkAuthScreen>
        {{
          default: () => (
            <div class="erp-auth-stack">
              {loginReason.value ? <HAlert variant="error" message={reasonText.value} /> : null}
              <HkAuthCard title={copy.value.loginTitle} subtitle={copy.value.loginSubtitle}>
                {{
                  footer: () => (
                    <HButton
                      variant="primary"
                      block
                      loading={loggingOut.value}
                      onClick={() => erpLogin()}
                    >
                      {copy.value.loginAction}
                    </HButton>
                  ),
                }}
              </HkAuthCard>
            </div>
          ),
        }}
      </HkAuthScreen>
    );

    return () => (
      <div class={phase.value === "ready" ? "erp-root" : undefined}>
        <style>{ERP_STYLES}</style>
        <HkLoadingVeil active={phase.value === "loading"} label="正在检查登录状态…" />
        {phase.value === "login" ? (
          loginPanel()
        ) : phase.value === "failed" ? (
          // A failed sign-in that retrying cannot fix: the terminal
          // screen, with BOTH ways out — upstream's failed default is
          // ["back"] only, so retry is passed explicitly (family ruling).
          <HkAuthHandoff
            status="failed"
            title={copy.value.failedTitle}
            description={reasonText.value}
            actions={["retry", "back"]}
            onRetry={() => erpLogin()}
            onBack={showLogin}
          />
        ) : phase.value === "expired" ? (
          <HkAuthHandoff
            status="expired"
            title={copy.value.expiredTitle}
            description={copy.value.expiredDescription}
            onBack={showLogin}
          />
        ) : phase.value === "ready" ? (
          // No footerHeight override: the shell's band is
          // injection-driven upstream (a filled footer slot reserves it;
          // this console mounts no status bar), so the default already
          // reserves nothing.
          <HkAdminShell navTitle={copy.value.navTitle}>{shellSlots}</HkAdminShell>
        ) : null}
      </div>
    );
  },
});
