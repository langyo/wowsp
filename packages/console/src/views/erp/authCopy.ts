/**
 * The /erp console's auth-facing copy: reason / error CODE → human text,
 * and the ONE split between "you are not signed in" and "you are signed in
 * and not allowed".
 *
 * Everything here is a pure function of (code, locale) — no Vue, no
 * fetch — so the console's tests can pin the whole table without a
 * component in the way. The rendered surfaces (ErpApp's login card, the
 * failed hand-off, PeopleView's 403 landing) only pick WHICH surface to
 * show, never how to word it.
 *
 * Two families of input reach this module:
 *
 * - **The relay's own `?login=failed&reason=…` codes** (server-minted,
 *   see the worker's `erpLoginFailureReason`): `denied` (the Feishu
 *   account is not on the allowlist), `unconfigured` (the allowlist itself
 *   is empty, so the console is closed), `state` (the OAuth state
 *   round-trip failed), plus whatever a future server adds — an unknown
 *   reason must still render a readable sentence, never the raw token.
 * - **RFC 6749 §4.1.2.1 error codes** (`access_denied` and friends) that a
 *   provider hands back on the authorize leg. The family rule is that the
 *   standard code table, not the raw provider string, is what a user
 *   reads; hikari now ships that table (`oauthErrorCodes`), and this host
 *   consumes it when the installed package carries it — see
 *   `authErrorText`. Until then the two codes a wowsp login can actually
 *   produce are spelled out locally (Residual in the PR).
 *
 * Locales: the console's own table is `res/i18n/locales/<locale>/erp.json`
 * (11 locales, parity enforced by scripts/check_i18n.py). The English copy
 * lives in this module as the FALLBACK so a surface can never render an
 * empty sentence or a raw code, even if a locale file loses a key.
 */

/** Locales the console ships copy for — the family baseline (hikari's 11).
 *  `zh-Hans` is hikari's spelling of `zh-CN`; the console's directory names
 *  follow the repo's BCP 47 table (`res/i18n/locales`). */
export const ERP_LOCALES = [
  "en-US",
  "zh-CN",
  "zh-TW",
  "ja-JP",
  "ko-KR",
  "ru-RU",
  "fr-FR",
  "es-ES",
  "ar-SA",
  "pt-BR",
  "de-DE",
] as const;

export type ErpLocale = (typeof ERP_LOCALES)[number];

/** Where the locale comes from: the `?lang=` hand-off parameter, the
 *  console's stored pick, and the browser's. Separate from the resolver so
 *  a test can drive all three without a real window. */
export interface ConsoleLocaleSource {
  query: string | null;
  saved: string | null;
  browser: string | null;
}

export const CONSOLE_LOCALE_STORAGE_KEY = "wowsp-console-locale";

const LOCALE_ALIASES: Record<string, ErpLocale> = {
  // hikari's spelling of the console's directory — the family table is the
  // baseline, so a hand-off that says `zh-Hans` must not fall to English.
  "zh-hans": "zh-CN",
};

/**
 * Resolve one console locale from the three sources, in precedence order
 * (hand-off query → stored pick → browser), tolerating `en` / `zh` short
 * tags and underscore spellings so a browser speaking `pt` lands on
 * `pt-BR` instead of English. Only locales the console HAS copy for are
 * ever returned, and the answer is always one.
 */
export function pickConsoleLocale(source: ConsoleLocaleSource): ErpLocale {
  const adopt = (raw: string | null): ErpLocale | null => {
    const want = (raw ?? "").trim().replace(/_/g, "-").toLowerCase();
    if (!want) return null;
    if (LOCALE_ALIASES[want]) return LOCALE_ALIASES[want];
    const exact = ERP_LOCALES.find((code) => code.toLowerCase() === want);
    if (exact) return exact;
    const primary = want.split("-")[0];
    return ERP_LOCALES.find((code) => code.toLowerCase().startsWith(`${primary}-`)) ?? null;
  };
  return adopt(source.query) ?? adopt(source.saved) ?? adopt(source.browser) ?? "zh-CN";
}

/** Every key the auth surfaces render. `${code}` is interpolated with the
 *  raw backend code — used ONLY by `errorUnknown`, whose whole point is to
 *  name what happened without pretending to translate it. */
export interface ErpAuthCopy {
  navTitle: string;
  loginTitle: string;
  loginSubtitle: string;
  loginAction: string;
  errorDenied: string;
  errorUnconfigured: string;
  errorState: string;
  errorAccessDenied: string;
  errorUnknown: string;
  failedTitle: string;
  failedDescription: string;
  expiredTitle: string;
  expiredDescription: string;
  forbiddenTitle: string;
  forbiddenDescription: string;
  forbiddenBack: string;
}

const EN: ErpAuthCopy = {
  navTitle: "Navigation",
  loginTitle: "WoWSP feedback console",
  loginSubtitle: "Sign in with a Feishu account to review and handle feedback.",
  loginAction: "Sign in with Feishu",
  errorDenied: "This Feishu account is not on the console's allowlist. Ask a maintainer to add you.",
  errorUnconfigured:
    "The allowlist is not configured, so the console is closed by default. " +
    "A maintainer must set ERP_ALLOWED_OPEN_IDS, then try again.",
  errorState: "The sign-in round-trip could not be verified, so no session was created. Try again.",
  errorAccessDenied: "The sign-in was cancelled, or the Feishu app was not authorized.",
  errorUnknown: "Sign-in failed ({code}). Try again.",
  failedTitle: "Sign-in could not be completed",
  failedDescription: "The Feishu sign-in did not produce a session.",
  expiredTitle: "Your session ended",
  expiredDescription: "The console closed your session. Sign in again to continue.",
  forbiddenTitle: "Not available for this account",
  forbiddenDescription:
    "You are signed in, but this account may not open this page. Any other console page that " +
    "answers the same way means the account needs more access — ask a maintainer to grant it.",
  forbiddenBack: "Back to the console",
};

/** Shipped fallbacks per locale. A locale file missing a key falls back to
 *  its own table here, then to English — never to the raw code. */
const FALLBACKS: Record<ErpLocale, ErpAuthCopy> = {
  "en-US": EN,
  "zh-CN": {
    navTitle: "导航",
    loginTitle: "WoWSP 反馈台",
    loginSubtitle: "使用飞书账号登录后即可查看与处理反馈。",
    loginAction: "使用飞书登录",
    errorDenied: "该飞书账号不在后台允许名单内，请联系维护者。",
    errorUnconfigured:
      "后台允许名单未配置，控制台已默认关闭。把维护者 open_id 写入 ERP_ALLOWED_OPEN_IDS 后重试。",
    errorState: "登录回跳校验未通过，本次没有建立会话，请重试。",
    errorAccessDenied: "登录已被取消，或飞书应用未获授权。",
    errorUnknown: "登录失败（{code}），请重试。",
    failedTitle: "登录未能完成",
    failedDescription: "飞书登录没有建立会话。",
    expiredTitle: "会话已结束",
    expiredDescription: "控制台结束了本次会话。重新登录后即可继续。",
    forbiddenTitle: "该账号无权访问",
    forbiddenDescription:
      "你已登录，但当前账号不能打开这个页面。若其它后台页面也给出同样的提示，" +
      "说明该账号需要更多权限，请联系维护者授予。",
    forbiddenBack: "返回控制台",
  },
  "zh-TW": {
    navTitle: "導覽",
    loginTitle: "WoWSP 回饋後台",
    loginSubtitle: "使用飛書帳號登入後即可查看與處理回饋。",
    loginAction: "使用飛書登入",
    errorDenied: "此飛書帳號不在後台允許名單內，請聯絡維護者。",
    errorUnconfigured:
      "後台允許名單未設定，控制台預設關閉。把維護者的 open_id 寫入 ERP_ALLOWED_OPEN_IDS 後重試。",
    errorState: "登入回跳驗證未通過，本次沒有建立工作階段，請重試。",
    errorAccessDenied: "登入已取消，或飛書應用程式未獲授權。",
    errorUnknown: "登入失敗（{code}），請重試。",
    failedTitle: "登入未能完成",
    failedDescription: "飛書登入沒有建立工作階段。",
    expiredTitle: "工作階段已結束",
    expiredDescription: "控制台結束了這次工作階段。重新登入後即可繼續。",
    forbiddenTitle: "此帳號無權存取",
    forbiddenDescription:
      "你已登入，但目前帳號不能開啟這個頁面。若其它後台頁面也給出同樣的提示，" +
      "代表此帳號需要更多權限，請聯絡維護者授予。",
    forbiddenBack: "返回控制台",
  },
  "ja-JP": {
    navTitle: "ナビゲーション",
    loginTitle: "WoWSP フィードバックコンソール",
    loginSubtitle: "Feishu アカウントでサインインすると、フィードバックを確認・対応できます。",
    loginAction: "Feishu でサインイン",
    errorDenied: "この Feishu アカウントはコンソールの許可リストにありません。管理者に追加を依頼してください。",
    errorUnconfigured:
      "許可リストが未設定のため、コンソールは既定で閉じています。管理者が ERP_ALLOWED_OPEN_IDS を設定してから再試行してください。",
    errorState: "サインインの往復を検証できず、セッションは作成されませんでした。もう一度お試しください。",
    errorAccessDenied: "サインインが取り消されたか、Feishu アプリが許可されていません。",
    errorUnknown: "サインインに失敗しました（{code}）。もう一度お試しください。",
    failedTitle: "サインインを完了できませんでした",
    failedDescription: "Feishu のサインインでセッションが作成されませんでした。",
    expiredTitle: "セッションが終了しました",
    expiredDescription: "コンソールがこのセッションを終了しました。続けるにはもう一度サインインしてください。",
    forbiddenTitle: "このアカウントでは利用できません",
    forbiddenDescription:
      "サインイン済みですが、このアカウントではこのページを開けません。他のコンソールページでも同じ応答が返る場合は、" +
      "このアカウントに権限の追加が必要です。管理者に依頼してください。",
    forbiddenBack: "コンソールに戻る",
  },
  "ko-KR": {
    navTitle: "탐색",
    loginTitle: "WoWSP 피드백 콘솔",
    loginSubtitle: "Feishu 계정으로 로그인하면 피드백을 확인하고 처리할 수 있습니다.",
    loginAction: "Feishu로 로그인",
    errorDenied: "이 Feishu 계정은 콘솔 허용 목록에 없습니다. 관리자에게 추가를 요청하세요.",
    errorUnconfigured:
      "허용 목록이 설정되지 않아 콘솔이 기본적으로 닫혀 있습니다. 관리자가 ERP_ALLOWED_OPEN_IDS를 설정한 뒤 다시 시도하세요.",
    errorState: "로그인 왕복을 검증하지 못해 세션이 만들어지지 않았습니다. 다시 시도하세요.",
    errorAccessDenied: "로그인이 취소되었거나 Feishu 앱이 승인되지 않았습니다.",
    errorUnknown: "로그인에 실패했습니다({code}). 다시 시도하세요.",
    failedTitle: "로그인을 완료하지 못했습니다",
    failedDescription: "Feishu 로그인으로 세션이 만들어지지 않았습니다.",
    expiredTitle: "세션이 종료되었습니다",
    expiredDescription: "콘솔이 이 세션을 종료했습니다. 계속하려면 다시 로그인하세요.",
    forbiddenTitle: "이 계정에서는 사용할 수 없습니다",
    forbiddenDescription:
      "로그인은 되어 있지만 이 계정으로는 이 페이지를 열 수 없습니다. 다른 콘솔 페이지도 같은 응답을 준다면 " +
      "이 계정에 권한 추가가 필요합니다. 관리자에게 요청하세요.",
    forbiddenBack: "콘솔로 돌아가기",
  },
  "ru-RU": {
    navTitle: "Навигация",
    loginTitle: "Консоль отзывов WoWSP",
    loginSubtitle: "Войдите с учётной записью Feishu, чтобы просматривать отзывы и работать с ними.",
    loginAction: "Войти через Feishu",
    errorDenied: "Эта учётная запись Feishu отсутствует в списке допуска консоли. Попросите сопровождающего добавить её.",
    errorUnconfigured:
      "Список допуска не настроен, поэтому консоль по умолчанию закрыта. Сопровождающий должен задать ERP_ALLOWED_OPEN_IDS, после чего повторите попытку.",
    errorState: "Не удалось проверить обратный переход при входе, сеанс не создан. Повторите попытку.",
    errorAccessDenied: "Вход отменён или приложению Feishu не выдано разрешение.",
    errorUnknown: "Не удалось войти ({code}). Повторите попытку.",
    failedTitle: "Вход не удалось завершить",
    failedDescription: "Вход через Feishu не создал сеанс.",
    expiredTitle: "Сеанс завершён",
    expiredDescription: "Консоль завершила этот сеанс. Войдите снова, чтобы продолжить.",
    forbiddenTitle: "Недоступно для этой учётной записи",
    forbiddenDescription:
      "Вы вошли, но этой учётной записи нельзя открыть данную страницу. Если другие страницы консоли отвечают так же, " +
      "учётной записи нужны дополнительные права — попросите сопровождающего их выдать.",
    forbiddenBack: "Вернуться в консоль",
  },
  "fr-FR": {
    navTitle: "Navigation",
    loginTitle: "Console de retours WoWSP",
    loginSubtitle: "Connectez-vous avec un compte Feishu pour consulter et traiter les retours.",
    loginAction: "Se connecter avec Feishu",
    errorDenied: "Ce compte Feishu ne figure pas dans la liste d'autorisation de la console. Demandez à un mainteneur de l'ajouter.",
    errorUnconfigured:
      "La liste d'autorisation n'est pas configurée, la console est donc fermée par défaut. Un mainteneur doit renseigner ERP_ALLOWED_OPEN_IDS, puis réessayez.",
    errorState: "L'aller-retour de connexion n'a pas pu être vérifié, aucune session n'a été créée. Réessayez.",
    errorAccessDenied: "La connexion a été annulée, ou l'application Feishu n'a pas été autorisée.",
    errorUnknown: "Échec de la connexion ({code}). Réessayez.",
    failedTitle: "La connexion n'a pas pu aboutir",
    failedDescription: "La connexion Feishu n'a pas créé de session.",
    expiredTitle: "Votre session a pris fin",
    expiredDescription: "La console a mis fin à cette session. Reconnectez-vous pour continuer.",
    forbiddenTitle: "Indisponible pour ce compte",
    forbiddenDescription:
      "Vous êtes connecté, mais ce compte ne peut pas ouvrir cette page. Si d'autres pages de la console répondent de la même façon, " +
      "ce compte a besoin de droits supplémentaires : demandez à un mainteneur de les accorder.",
    forbiddenBack: "Retour à la console",
  },
  "es-ES": {
    navTitle: "Navegación",
    loginTitle: "Consola de comentarios de WoWSP",
    loginSubtitle: "Inicia sesión con una cuenta de Feishu para revisar y atender los comentarios.",
    loginAction: "Iniciar sesión con Feishu",
    errorDenied: "Esta cuenta de Feishu no está en la lista de permitidos de la consola. Pide a un mantenedor que la añada.",
    errorUnconfigured:
      "La lista de permitidos no está configurada, así que la consola está cerrada por defecto. Un mantenedor debe definir ERP_ALLOWED_OPEN_IDS y luego reintentar.",
    errorState: "No se pudo verificar el retorno del inicio de sesión, así que no se creó ninguna sesión. Inténtalo de nuevo.",
    errorAccessDenied: "El inicio de sesión se canceló, o la aplicación de Feishu no quedó autorizada.",
    errorUnknown: "El inicio de sesión falló ({code}). Inténtalo de nuevo.",
    failedTitle: "No se pudo completar el inicio de sesión",
    failedDescription: "El inicio de sesión con Feishu no creó una sesión.",
    expiredTitle: "Tu sesión ha terminado",
    expiredDescription: "La consola cerró esta sesión. Vuelve a iniciar sesión para continuar.",
    forbiddenTitle: "No disponible para esta cuenta",
    forbiddenDescription:
      "Has iniciado sesión, pero esta cuenta no puede abrir esta página. Si otras páginas de la consola responden igual, " +
      "la cuenta necesita más permisos: pide a un mantenedor que los conceda.",
    forbiddenBack: "Volver a la consola",
  },
  "ar-SA": {
    navTitle: "التنقل",
    loginTitle: "طرفية ملاحظات WoWSP",
    loginSubtitle: "سجّل الدخول بحساب Feishu لمراجعة الملاحظات ومعالجتها.",
    loginAction: "تسجيل الدخول عبر Feishu",
    errorDenied: "هذا الحساب على Feishu ليس في قائمة المسموح لهم في الطرفية. اطلب من أحد المشرفين إضافته.",
    errorUnconfigured:
      "قائمة المسموح لهم غير مهيّأة، لذا الطرفية مغلقة افتراضيًا. على المشرف تعيين ERP_ALLOWED_OPEN_IDS ثم إعادة المحاولة.",
    errorState: "تعذّر التحقق من رحلة تسجيل الدخول العائدة، ولم تُنشأ جلسة. أعد المحاولة.",
    errorAccessDenied: "أُلغي تسجيل الدخول، أو لم يُصرَّح لتطبيق Feishu.",
    errorUnknown: "فشل تسجيل الدخول ({code}). أعد المحاولة.",
    failedTitle: "لم يكتمل تسجيل الدخول",
    failedDescription: "تسجيل الدخول عبر Feishu لم يُنشئ جلسة.",
    expiredTitle: "انتهت جلستك",
    expiredDescription: "أنهت الطرفية هذه الجلسة. سجّل الدخول من جديد للمتابعة.",
    forbiddenTitle: "غير متاح لهذا الحساب",
    forbiddenDescription:
      "أنت مسجّل الدخول، لكن هذا الحساب لا يمكنه فتح هذه الصفحة. إذا أجابت صفحات أخرى في الطرفية بالطريقة نفسها، " +
      "فالحساب بحاجة إلى صلاحيات إضافية؛ اطلب من أحد المشرفين منحها.",
    forbiddenBack: "العودة إلى الطرفية",
  },
  "pt-BR": {
    navTitle: "Navegação",
    loginTitle: "Console de feedback do WoWSP",
    loginSubtitle: "Entre com uma conta Feishu para revisar e tratar os feedbacks.",
    loginAction: "Entrar com Feishu",
    errorDenied: "Esta conta Feishu não está na lista de permissões do console. Peça a um mantenedor para adicioná-la.",
    errorUnconfigured:
      "A lista de permissões não está configurada, então o console fica fechado por padrão. Um mantenedor precisa definir ERP_ALLOWED_OPEN_IDS e tentar de novo.",
    errorState: "Não foi possível verificar o retorno do login, então nenhuma sessão foi criada. Tente de novo.",
    errorAccessDenied: "O login foi cancelado, ou o aplicativo Feishu não foi autorizado.",
    errorUnknown: "Falha no login ({code}). Tente de novo.",
    failedTitle: "Não foi possível concluir o login",
    failedDescription: "O login com Feishu não criou uma sessão.",
    expiredTitle: "Sua sessão terminou",
    expiredDescription: "O console encerrou esta sessão. Entre novamente para continuar.",
    forbiddenTitle: "Indisponível para esta conta",
    forbiddenDescription:
      "Você está conectado, mas esta conta não pode abrir esta página. Se outras páginas do console responderem da mesma forma, " +
      "a conta precisa de mais permissões: peça a um mantenedor para concedê-las.",
    forbiddenBack: "Voltar ao console",
  },
  "de-DE": {
    navTitle: "Navigation",
    loginTitle: "WoWSP-Feedback-Konsole",
    loginSubtitle: "Mit einem Feishu-Konto anmelden, um Feedback zu sichten und zu bearbeiten.",
    loginAction: "Mit Feishu anmelden",
    errorDenied: "Dieses Feishu-Konto steht nicht auf der Zulassungsliste der Konsole. Bitte einen Maintainer, es hinzuzufügen.",
    errorUnconfigured:
      "Die Zulassungsliste ist nicht konfiguriert, deshalb ist die Konsole standardmäßig geschlossen. Ein Maintainer muss ERP_ALLOWED_OPEN_IDS setzen, danach erneut versuchen.",
    errorState: "Der Rückweg der Anmeldung konnte nicht geprüft werden, es wurde keine Sitzung angelegt. Bitte erneut versuchen.",
    errorAccessDenied: "Die Anmeldung wurde abgebrochen oder die Feishu-App wurde nicht autorisiert.",
    errorUnknown: "Anmeldung fehlgeschlagen ({code}). Bitte erneut versuchen.",
    failedTitle: "Anmeldung konnte nicht abgeschlossen werden",
    failedDescription: "Die Feishu-Anmeldung hat keine Sitzung erzeugt.",
    expiredTitle: "Deine Sitzung ist beendet",
    expiredDescription: "Die Konsole hat diese Sitzung beendet. Melde dich erneut an, um fortzufahren.",
    forbiddenTitle: "Für dieses Konto nicht verfügbar",
    forbiddenDescription:
      "Du bist angemeldet, aber dieses Konto darf diese Seite nicht öffnen. Antworten andere Seiten der Konsole genauso, " +
      "braucht das Konto zusätzliche Rechte — bitte einen Maintainer, sie zu erteilen.",
    forbiddenBack: "Zurück zur Konsole",
  },
};

/** Locale-table keys are flat JSON under `auth.*` (see erp.json). */
export function fallbackCopy(locale: ErpLocale): ErpAuthCopy {
  return FALLBACKS[locale] ?? EN;
}

/** The two RFC 6749 codes a wowsp sign-in can actually surface on its own.
 *  Anything else from the standard table is left to the upstream table (see
 *  `authErrorText`); a code this host maps must NOT be inferred from a
 *  regex, or a provider's free text would land in a user-facing sentence. */
const RFC6749_MAPPED = new Set(["access_denied"]);

/** The relay's own failure reasons the console words itself. */
const RELAY_REASONS = new Set(["denied", "unconfigured", "state"]);

/** `<locale> → copy` for every locale the console resolves. Injected by
 *  the i18n instance at boot (`bindErpAuthCopy`); the module keeps working
 *  without it (English fallbacks), so unit tests and any surface mounted
 *  before i18n exists never see an empty sentence. */
let table: ((locale: string) => ErpAuthCopy) | null = null;

export function bindErpAuthCopy(resolve: (locale: string) => ErpAuthCopy): void {
  table = resolve;
}

/** The copy for `locale`: the injected table filled from that locale's own
 *  fallbacks, then English. */
export function copyFor(locale: string): ErpAuthCopy {
  const injected = table?.(locale);
  if (!injected) return fallbackCopy(locale as ErpLocale);
  // A locale file that lost a key must not blank the sentence: fill each
  // gap from that locale's own fallback, then from English.
  const base = fallbackCopy(locale as ErpLocale);
  const out = { ...EN } as ErpAuthCopy;
  for (const key of Object.keys(EN) as (keyof ErpAuthCopy)[]) {
    const value = injected[key] || base[key] || EN[key];
    if (value) out[key] = value;
  }
  return out;
}

/**
 * The 401 / 403 split — the ONE place the two are told apart.
 *
 * The API client rejects with the backend's `{error: code}` string (or
 * `HTTP <status>` when the body carried none). `unauthorized` means the
 * session is gone (the cookie expired, was revoked, or was never minted):
 * the only recovery is a fresh sign-in. `forbidden` means the session is
 * FINE and the account is not allowed to do this: signing in again fixes
 * nothing, so the console must not throw the user back at the login card.
 */
export type AuthFailure = "unauthorized" | "forbidden" | "other";

export function classifyAuthFailure(error: unknown): AuthFailure {
  const code =
    error instanceof Error ? error.message.trim() : String(error ?? "").trim();
  if (code === "forbidden" || code === "HTTP 403") return "forbidden";
  if (code === "unauthorized" || code === "HTTP 401") return "unauthorized";
  return "other";
}

/** The reason a failed sign-in carries: the relay's `reason=`, or an RFC
 *  6749 error code a provider appended. Whitespace / case noise is
 *  normalized so `Access_Denied` and `access_denied` are one code. */
export function normalizeReason(reason: string | null | undefined): string {
  return (reason ?? "").trim().toLowerCase();
}

/**
 * The sentence a failed sign-in shows for `reason`.
 *
 * The raw code never reaches the sentence unless nothing maps it, and even
 * then it rides `errorUnknown`'s `{code}` slot (a named code inside a
 * translated sentence) rather than being painted on its own.
 */
export function authErrorText(reason: string | null | undefined, locale: string): string {
  const copy = copyFor(locale);
  const code = normalizeReason(reason);
  if (RELAY_REASONS.has(code)) {
    if (code === "denied") return copy.errorDenied;
    if (code === "unconfigured") return copy.errorUnconfigured;
    return copy.errorState;
  }
  if (RFC6749_MAPPED.has(code)) return copy.errorAccessDenied;
  return copy.errorUnknown.replace("{code}", code || "unknown");
}

/**
 * Should a failed `?login=failed&reason=…` land on the FAILED terminal
 * screen, or stay on the login card with an alert above the form?
 *
 * - `denied` / `unconfigured` are standing conditions: the same account
 *   signing in again changes nothing until a maintainer acts, so the screen
 *   says so once with `retry`/`back` (the user may still have a second
 *   account) instead of inviting a loop of the same failure.
 * - Everything else (`state`, a provider error, an unknown reason) is
 *   usually transient: the card keeps the form and shows the reason ABOVE
 *   it, so the way forward (sign in again) stays one click away.
 */
export function landsOnFailedScreen(reason: string | null | undefined): boolean {
  const code = normalizeReason(reason);
  return code === "denied" || code === "unconfigured";
}
