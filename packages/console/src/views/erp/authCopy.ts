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
 * The input vocabulary comes from the RELAY WORKER, not from a guess at
 * it: `packages/pairing-relay/crates/relay-worker/src/erp.rs` mints exactly
 * nine reasons on the callback leg (`login_failed` call sites: 8 literals
 * + the `profile{api_code}` family), and `authErrorText` words every one of them:
 *
 *   | reason           | minted when                                          |
 *   |------------------|------------------------------------------------------|
 *   | `state`          | the OAuth state does not match its cookie (CSRF leg)  |
 *   | `config`         | `FEISHU_APP_SECRET` is missing                        |
 *   | `code`           | the provider sent no usable `code`                    |
 *   | `token`          | the code→token exchange was rejected                  |
 *   | `profile-net`    | the profile read never reached Feishu                 |
 *   | `profile<N>`     | the profile read answered Feishu API code N           |
 *   | `profile-shape`  | the profile carried no `open_id`                      |
 *   | `unconfigured`   | the allowlist is empty (console closed, fail-closed)  |
 *   | `denied`         | the account is not admitted                           |
 *
 * (One more answer never reaches this module: `/api/erp/login` can 429 with
 * `rate_limited` before any redirect, which stays an HTTP error page.)
 *
 * A provider's RFC 6749 §4.1.2.1 code (`access_denied` and friends) is the
 * other family: the standard code table, not the raw provider string, is
 * what a user reads (family ruling). A `profile<N>` code carries the
 * provider's numeric suffix — the console keeps that number in the typed
 * detail, and the SENTENCE stays readable for it.
 *
 * The standard code table is HIKARI's, not a local copy: an RFC code the
 * relay or Feishu forwards is worded by `oauthErrorText` against the
 * upstream `KNOWN_OAUTH_ERROR_CODES` (37 codes — RFC 6749 §4.1.2.1 +
 * §5.2, RFC 9101, RFC 6750, OIDC Core §3.1.2.6 and the family's hand-off
 * reasons), in the dialect hikari's own locale context carries. FIVE of
 * the worker's nine literals (`state`, `code`, `token`, `unconfigured`,
 * `denied`) are also upstream members with different meanings, and the
 * collision is resolved by ORDER, never by the upstream table
 * (`authErrorText`): the worker's reasons come first (its `state` is the
 * CSRF leg, not OIDC's "response no longer valid"), so a code this host
 * words locally can never read as the upstream sentence. Nothing the
 * worker mints is pushed upstream either: those nine reasons are this
 * relay's wire vocabulary and only one host speaks it.
 *
 * An unknown reason must still render a readable sentence (never a bare
 * token) — that is `errorUnknown`, the last line of defence for a server
 * that grew a reason this table has not met yet.
 *
 * Locales: the console's own table is `res/i18n/locales/<locale>/erp.json`
 * (11 locales, parity enforced by scripts/check_i18n.py). The English copy
 * lives in this module as the FALLBACK so a surface can never render an
 * empty sentence or a raw code, even if a locale file loses a key.
 */
import {
  KNOWN_OAUTH_ERROR_CODES,
  oauthErrorText,
  setLocale as setHikariLocale,
  useI18n,
  type OAuthErrorTranslate,
} from "@celestia-island/hikari";

import { hikariLocaleOf } from "@/shared/hikariLocale";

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

/** Membership set for the documented locale tags — lets an arbitrary string
 *  (a route hand-off, a resolver result) narrow to ErpLocale without a cast. */
const ERP_LOCALE_SET: ReadonlySet<string> = new Set(ERP_LOCALES);

function isErpLocale(locale: string): locale is ErpLocale {
  return ERP_LOCALE_SET.has(locale);
}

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
  errorConfig: string;
  errorCode: string;
  errorToken: string;
  errorProfileNet: string;
  errorProfileCode: string;
  errorProfileShape: string;
  errorProbe: string;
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
  errorConfig:
    "The console's Feishu app secret is not configured, so sign-in cannot run. " +
    "A maintainer must set FEISHU_APP_SECRET, then try again.",
  errorCode: "Feishu sent the sign-in back without an authorization code. Try again.",
  errorToken:
    "Feishu rejected the sign-in exchange, so no session was created. " +
    "Try again; a maintainer can read the reason in the console's logs.",
  errorProfileNet: "The Feishu profile read did not reach Feishu. Try again in a moment.",
  errorProfileCode: "Feishu rejected the profile read (code {code}), so no session was created.",
  errorProfileShape:
    "Feishu returned a profile without an account id, so no session could be created. " +
    "Ask a maintainer to check the app's permissions.",
  errorProbe:
    "The console could not reach its own backend to check the session. " +
    "Signing in may still work; if it does not, try again in a moment.",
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
    errorConfig: "控制台的飞书应用密钥未配置，登录无法进行。需要维护者设置 FEISHU_APP_SECRET 后重试。",
    errorCode: "飞书回跳时没有带授权码，本次没有建立会话，请重试。",
    errorToken: "飞书拒绝了登录凭据交换，本次没有建立会话。请重试；维护者可在后台日志里看到原因。",
    errorProfileNet: "读取飞书个人资料时没能连上飞书，请稍后重试。",
    errorProfileCode: "飞书拒绝了个人资料读取（错误码 {code}），本次没有建立会话。",
    errorProfileShape: "飞书返回的资料里没有账号标识，无法建立会话。请维护者检查应用的权限配置。",
    errorProbe: "控制台没能连到自己的后端来确认登录状态。登录本身可能仍然可用；如果不行，请稍后重试。",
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
    errorConfig: "控制台的飛書應用程式密鑰未設定，登入無法進行。需要維護者設定 FEISHU_APP_SECRET 後重試。",
    errorCode: "飛書回跳時沒有帶授權碼，本次沒有建立工作階段，請重試。",
    errorToken: "飛書拒絕了登入憑證交換，本次沒有建立工作階段。請重試；維護者可在後台日誌看到原因。",
    errorProfileNet: "讀取飛書個人資料時沒能連上飛書，請稍後重試。",
    errorProfileCode: "飛書拒絕了個人資料讀取（錯誤碼 {code}），本次沒有建立工作階段。",
    errorProfileShape: "飛書回傳的資料裡沒有帳號識別，無法建立工作階段。請維護者檢查應用程式的權限設定。",
    errorProbe: "控制台沒能連到自己的後端來確認登入狀態。登入本身可能仍可使用；若不行，請稍後重試。",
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
    errorConfig: "コンソールの Feishu アプリシークレットが未設定のため、サインインを実行できません。管理者が FEISHU_APP_SECRET を設定してから再試行してください。",
    errorCode: "Feishu からサインインが認可コードなしで戻りました。もう一度お試しください。",
    errorToken: "Feishu がサインインの交換を拒否したため、セッションは作成されませんでした。もう一度お試しください。理由は管理者がコンソールのログで確認できます。",
    errorProfileNet: "Feishu のプロフィール取得が Feishu に到達しませんでした。しばらくしてからもう一度お試しください。",
    errorProfileCode: "Feishu がプロフィール取得を拒否しました（コード {code}）。セッションは作成されませんでした。",
    errorProfileShape: "Feishu のプロフィールにアカウント ID が含まれておらず、セッションを作成できませんでした。管理者にアプリの権限を確認してもらってください。",
    errorProbe: "コンソールがセッション確認のために自らのバックエンドへ到達できませんでした。サインイン自体は可能かもしれません。だめな場合はしばらくしてからもう一度お試しください。",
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
    errorConfig: "콘솔의 Feishu 앱 시크릿이 설정되지 않아 로그인을 진행할 수 없습니다. 관리자가 FEISHU_APP_SECRET를 설정한 뒤 다시 시도하세요.",
    errorCode: "Feishu가 인가 코드 없이 로그인을 돌려보냈습니다. 다시 시도하세요.",
    errorToken: "Feishu가 로그인 교환을 거부해 세션이 만들어지지 않았습니다. 다시 시도하세요. 관리자는 콘솔 로그에서 원인을 확인할 수 있습니다.",
    errorProfileNet: "Feishu 프로필을 읽을 때 Feishu에 닿지 못했습니다. 잠시 후 다시 시도하세요.",
    errorProfileCode: "Feishu가 프로필 읽기를 거부했습니다(코드 {code}). 세션이 만들어지지 않았습니다.",
    errorProfileShape: "Feishu가 계정 식별자가 없는 프로필을 반환해 세션을 만들 수 없었습니다. 관리자에게 앱 권한을 확인해 달라고 요청하세요.",
    errorProbe: "콘솔이 세션을 확인하려고 자체 백엔드에 닿지 못했습니다. 로그인 자체는 될 수도 있습니다. 안 되면 잠시 후 다시 시도하세요.",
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
    errorConfig: "Секрет приложения Feishu для консоли не задан, поэтому вход невозможен. Сопровождающий должен задать FEISHU_APP_SECRET, после чего повторите попытку.",
    errorCode: "Feishu вернул вход без кода авторизации, сеанс не создан. Повторите попытку.",
    errorToken: "Feishu отклонил обмен учётных данных, сеанс не создан. Повторите попытку; причину сопровождающий может найти в журналах консоли.",
    errorProfileNet: "Запрос профиля Feishu не дошёл до Feishu. Повторите попытку через минуту.",
    errorProfileCode: "Feishu отклонил чтение профиля (код {code}), сеанс не создан.",
    errorProfileShape: "Feishu вернул профиль без идентификатора учётной записи, поэтому сеанс создать не удалось. Попросите сопровождающего проверить права приложения.",
    errorProbe: "Консоль не смогла связаться со своим бэкендом, чтобы проверить сеанс. Вход может всё ещё работать; если нет, повторите попытку через минуту.",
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
    errorConfig: "Le secret de l'application Feishu de la console n'est pas configuré, la connexion ne peut donc pas avoir lieu. Un mainteneur doit renseigner FEISHU_APP_SECRET, puis réessayez.",
    errorCode: "Feishu a renvoyé la connexion sans code d'autorisation, aucune session n'a été créée. Réessayez.",
    errorToken: "Feishu a refusé l'échange de connexion, aucune session n'a été créée. Réessayez ; un mainteneur peut en lire la raison dans les journaux de la console.",
    errorProfileNet: "La lecture du profil Feishu n'a pas atteint Feishu. Réessayez dans un instant.",
    errorProfileCode: "Feishu a refusé la lecture du profil (code {code}), aucune session n'a été créée.",
    errorProfileShape: "Feishu a renvoyé un profil sans identifiant de compte, la session n'a donc pas pu être créée. Demandez à un mainteneur de vérifier les permissions de l'application.",
    errorProbe: "La console n'a pas pu joindre son propre backend pour vérifier la session. La connexion peut encore fonctionner ; sinon, réessayez dans un instant.",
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
    errorConfig: "El secreto de la aplicación de Feishu de la consola no está configurado, así que no se puede iniciar sesión. Un mantenedor debe definir FEISHU_APP_SECRET y luego reintentar.",
    errorCode: "Feishu devolvió el inicio de sesión sin código de autorización, no se creó ninguna sesión. Inténtalo de nuevo.",
    errorToken: "Feishu rechazó el intercambio del inicio de sesión, no se creó ninguna sesión. Inténtalo de nuevo; un mantenedor puede ver el motivo en los registros de la consola.",
    errorProfileNet: "La lectura del perfil de Feishu no llegó a Feishu. Inténtalo de nuevo en un momento.",
    errorProfileCode: "Feishu rechazó la lectura del perfil (código {code}), no se creó ninguna sesión.",
    errorProfileShape: "Feishu devolvió un perfil sin identificador de cuenta, por lo que no se pudo crear la sesión. Pide a un mantenedor que revise los permisos de la aplicación.",
    errorProbe: "La consola no pudo contactar con su propio backend para comprobar la sesión. Puede que el inicio de sesión siga funcionando; si no, inténtalo de nuevo en un momento.",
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
    errorConfig: "سر تطبيق Feishu الخاص بالطرفية غير مهيّأ، لذا لا يمكن تسجيل الدخول. على أحد المشرفين تعيين FEISHU_APP_SECRET ثم إعادة المحاولة.",
    errorCode: "أعاد Feishu تسجيل الدخول دون رمز تفويض، ولم تُنشأ جلسة. أعد المحاولة.",
    errorToken: "رفض Feishu مبادلة تسجيل الدخول، ولم تُنشأ جلسة. أعد المحاولة؛ ويمكن للمشرف قراءة السبب في سجلات الطرفية.",
    errorProfileNet: "لم يصل طلب قراءة الملف الشخصي إلى Feishu. أعد المحاولة بعد قليل.",
    errorProfileCode: "رفض Feishu قراءة الملف الشخصي (الرمز {code})، ولم تُنشأ جلسة.",
    errorProfileShape: "أعاد Feishu ملفًا شخصيًا دون معرّف حساب، لذا تعذّر إنشاء الجلسة. اطلب من أحد المشرفين مراجعة أذونات التطبيق.",
    errorProbe: "تعذّر على الطرفية الوصول إلى خادمها الخلفي للتحقق من الجلسة. قد يظل تسجيل الدخول ممكنًا؛ وإلا فأعد المحاولة بعد قليل.",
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
    errorConfig: "O segredo do aplicativo Feishu do console não está configurado, então não é possível entrar. Um mantenedor precisa definir FEISHU_APP_SECRET e tentar de novo.",
    errorCode: "O Feishu devolveu o login sem código de autorização, então nenhuma sessão foi criada. Tente de novo.",
    errorToken: "O Feishu recusou a troca do login, então nenhuma sessão foi criada. Tente de novo; um mantenedor pode ver o motivo nos registros do console.",
    errorProfileNet: "A leitura do perfil do Feishu não chegou ao Feishu. Tente de novo em instantes.",
    errorProfileCode: "O Feishu recusou a leitura do perfil (código {code}), então nenhuma sessão foi criada.",
    errorProfileShape: "O Feishu devolveu um perfil sem identificador de conta, então não foi possível criar a sessão. Peça a um mantenedor para revisar as permissões do aplicativo.",
    errorProbe: "O console não conseguiu alcançar o próprio backend para verificar a sessão. O login pode continuar funcionando; se não, tente de novo em instantes.",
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
    errorConfig: "Das Feishu-App-Secret der Konsole ist nicht konfiguriert, deshalb ist keine Anmeldung möglich. Ein Maintainer muss FEISHU_APP_SECRET setzen, danach erneut versuchen.",
    errorCode: "Feishu hat die Anmeldung ohne Autorisierungscode zurückgeschickt, es wurde keine Sitzung angelegt. Bitte erneut versuchen.",
    errorToken: "Feishu hat den Anmelde-Austausch abgelehnt, es wurde keine Sitzung angelegt. Bitte erneut versuchen; ein Maintainer kann den Grund in den Konsolen-Logs nachlesen.",
    errorProfileNet: "Der Profilabruf bei Feishu hat Feishu nicht erreicht. Bitte gleich erneut versuchen.",
    errorProfileCode: "Feishu hat den Profilabruf abgelehnt (Code {code}), es wurde keine Sitzung angelegt.",
    errorProfileShape: "Feishu hat ein Profil ohne Konto-ID zurückgegeben, deshalb konnte keine Sitzung angelegt werden. Bitte einen Maintainer, die App-Berechtigungen zu prüfen.",
    errorProbe: "Die Konsole konnte ihr eigenes Backend nicht erreichen, um die Sitzung zu prüfen. Die Anmeldung funktioniert möglicherweise trotzdem; wenn nicht, bitte gleich erneut versuchen.",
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
export function fallbackCopy(locale: string): ErpAuthCopy {
  return isErpLocale(locale) ? FALLBACKS[locale] : EN;
}

/** The one RFC 6749 code wowsp words itself: `access_denied` is what a
 *  provider really appends when a user cancels, and the console's sentence
 *  for it is already translated in all eleven locales, so it stays local.
 *  Every OTHER code from the standard table is left to the upstream table
 *  (see `authErrorText`); a code this host maps must NOT be inferred from a
 *  regex, or a provider's free text would land in a user-facing sentence. */
const RFC6749_MAPPED = new Set(["access_denied"]);

/**
 * The relay worker's OWN failure reasons → the copy key that words each.
 * Keyed by the LITERALS the worker mints (`relay-worker/src/erp.rs`
 * `login_failed` call sites); `profile<N>` is the one family — the worker
 * interpolates Feishu's numeric API code into it (`format!("profile{api_code}")`),
 * so it is matched by prefix and the number rides `errorProfileCode`'s
 * `{code}` slot as typed detail.
 */
type SentenceKey =
  | "errorState"
  | "errorConfig"
  | "errorCode"
  | "errorToken"
  | "errorProfileNet"
  | "errorProfileCode"
  | "errorProfileShape"
  | "errorUnconfigured"
  | "errorDenied"
  | "errorAccessDenied"
  | "errorProbe"
  | "errorUnknown";

const RELAY_REASON_KEYS: Record<string, SentenceKey> = {
  state: "errorState",
  config: "errorConfig",
  code: "errorCode",
  token: "errorToken",
  "profile-net": "errorProfileNet",
  "profile-shape": "errorProfileShape",
  unconfigured: "errorUnconfigured",
  denied: "errorDenied",
};

/** `profile10005` → true. Deliberately NOT a bare `profile*` prefix: the
 *  two dash-suffixed reasons above are named members, not this family. */
function isProfileCodeReason(code: string): boolean {
  return /^profile\d+$/.test(code);
}

/**
 * The synthetic reason the console feeds through the SAME rail when the
 * session probe itself was refused (the worker answered 4xx/5xx instead of
 * `{ok:false}`). It is not a server code — hence the `console-` prefix, which
 * no relay literal uses — so the two vocabularies stay distinguishable in
 * logs and in `errorUnknown`'s `{code}` slot.
 */
export const PROBE_REFUSED_REASON = "console-probe-refused";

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
  if (!injected) return fallbackCopy(locale);
  // A locale file that lost a key must not blank the sentence: fill each
  // gap from that locale's own fallback, then from English.
  const base = fallbackCopy(locale);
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

/** The upstream code table, as a LOOKUP set — the bare array answers
 *  `includes`, this answers the question the branch below actually asks. */
const UPSTREAM_CODES: ReadonlySet<string> = new Set(KNOWN_OAUTH_ERROR_CODES);

/** Point hikari's module i18n context at `dialect`, once per dialect.
 *
 *  hikari 0.55.543's `setLocale` is SYNCHRONOUS in effect: the locale
 *  bundles come from an eager `import.meta.glob` that runs at module load,
 *  so the catalogue is built on the spot (`buildLocaleMessages`) and the
 *  active tables are swapped inside the call. The `async` signature is the
 *  API shape, not a load — so an `await` here is not what makes the
 *  dialect apply, and there is no "fire and forget renders the previous
 *  dialect" failure to defend against. */
const hikariDialects = new Set<string>();

function applyHikariDialect(dialect: string): void {
  if (hikariDialects.has(dialect)) return;
  setHikariLocale(dialect).catch(() => {
    // A catalog that failed to apply leaves hikari on whatever it had; the
    // RFC sentence must still render, so the failure is not thrown into
    // the screen and the dialect is retried on the next call.
    hikariDialects.delete(dialect);
  });
  hikariDialects.add(dialect);
}

/** A translator BOUND to one dialect, or `null` when hikari did not take
 *  it (`setLocale` stores its tables behind a Vue reactive proxy, so the
 *  dialect is read back rather than assumed).
 *
 *  THE KEYS ARE HIKARI'S, WHOLE. `oauthErrorText` hands its translator
 *  `hikari::oauthError.<code>` / `hikari::oauthError.unknown` — not the
 *  bare wire code. A snapshot keyed by `code` therefore answers every
 *  lookup with `undefined` and the `?? fallback` renders hikari's ENGLISH
 *  constant in every locale: the switch looks wired, tests pass, and no
 *  translation ever reaches the screen. The snapshot is keyed by the key
 *  `t` was asked for, verbatim.
 *
 *  The snapshot also preserves hikari's own lookup order (the active
 *  locale's catalogue, then its bundled `en`), so a code the dialect lacks
 *  reads exactly what hikari's `t` would have returned. */
function snapshotTranslator(dialect: string): OAuthErrorTranslate | null {
  const seen: Record<string, string> = {};
  try {
    const context = useI18n();
    if (context.locale !== dialect) return null;
    for (const code of KNOWN_OAUTH_ERROR_CODES) {
      const key = `hikari::oauthError.${code}`;
      seen[key] = context.t(key, oauthErrorText(code));
    }
    const unknown = "hikari::oauthError.unknown";
    seen[unknown] = context.t(unknown, oauthErrorText(""));
  } catch {
    return null;
  }
  return (key, fallback) => seen[key] ?? fallback;
}

/** `dialect → translator`. A miss (`null`) is not cached: the dialect is
 *  retried on the next call instead of pinning every later RFC sentence to
 *  English. */
const hikariTranslators = new Map<string, OAuthErrorTranslate | null>();

/** Apply the dialect, then snapshot its catalogues. */
function hikariTranslatorOf(dialect: string): OAuthErrorTranslate | null {
  if (hikariDialects.has(dialect)) {
    const cached = hikariTranslators.get(dialect);
    return cached ?? null;
  }
  applyHikariDialect(dialect);
  const translator = snapshotTranslator(dialect);
  if (translator) hikariTranslators.set(dialect, translator);
  return translator;
}

/** Render `code` through the upstream table in hikari's DIALECT of
 *  `locale` — its own copy, not our locale file.
 *
 *  `oauthErrorText` translates through the translator it is handed, and
 *  hikari's module context is the only thing that carries its catalogs, so
 *  the translator is built from there rather than mounted through a
 *  composable: this module is a pure function of (code, locale) by contract
 *  (no Vue, no component context), and a translator call is what makes the
 *  dialect reach the screen at all (hikari's `en` bundle would otherwise
 *  win over its named-constant fallback).
 *
 *  Reading hikari's module state is sanctioned: `useI18n` is a thin reader
 *  over that state, and the snapshot above re-checks it before trusting
 *  it. Synchronous, because `setLocale` is (see `applyHikariDialect`). */
function upstreamErrorText(code: string, locale: string): string {
  const translate = hikariTranslatorOf(hikariLocaleOf(locale));
  return oauthErrorText(code, translate ?? undefined);
}

/**
 * The sentence a failed sign-in shows for `reason`.
 *
 * The order is the contract — a code worded EARLIER can never be reworded
 * by a later step, and the last step is the only one that shows the code:
 *
 *   1. the RELAY WORKER's nine reasons (its own wire vocabulary — `state`,
 *      `code`, `token`, `unconfigured`, `denied` are also upstream members,
 *      but they mean different things there, so they are answered HERE
 *      first);
 *   2. the `profile<N>` family (the provider's numeric code rides it);
 *   3. `access_denied`, the one RFC code with local copy;
 *   4. the UPSTREAM table, for every other RFC code the standard sets
 *      name (`invalid_grant`, `invalid_scope`, `consent_required`, …);
 *   5. the synthetic probe refusal;
 *   6. `errorUnknown` — the last line of defence, and the only sentence
 *      that carries the raw code in its `{code}` slot.
 *
 * Step 4 reads hikari's catalogue for the console's dialect (see
 * `upstreamErrorText`); hikari's catalogues are eager, so the whole
 * function stays synchronous — no Promise reaches a render.
 */
export function authErrorText(reason: string | null | undefined, locale: string): string {
  const copy = copyFor(locale);
  const code = normalizeReason(reason);
  const key = RELAY_REASON_KEYS[code];
  if (key) return copy[key];
  if (isProfileCodeReason(code)) {
    // The sentence is readable; the provider's numeric code stays as the
    // typed detail inside it (never the leading token).
    return copy.errorProfileCode.replace("{code}", code.slice("profile".length));
  }
  if (RFC6749_MAPPED.has(code)) return copy.errorAccessDenied;
  // An RFC code the standard sets name is worded by the family table, in
  // hikari's dialect. Un-named codes fall through: the upstream generic
  // sentence would say "unknown" without the recovery advice this
  // console's `errorUnknown` carries ("Try again.").
  if (UPSTREAM_CODES.has(code)) return upstreamErrorText(code, locale);
  if (code === PROBE_REFUSED_REASON) return copy.errorProbe;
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
