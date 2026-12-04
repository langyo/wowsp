import { createApp } from "vue";

import ErpApp from "@/views/ErpApp";
import { bindErpCopy, resolveConsoleLocale } from "@/shared/i18n";
import { bootHikari } from "@/shared/theme";

// ONE locale for the whole console: hikari's own chrome strings (drawer
// title, menus, tooltips), the card / hand-off copy and the admin shell's
// nav label all resolve from it. ErpApp reads the same resolver, so the
// two can never disagree — resolving in two places is how a surface ends
// up painting English over a Chinese page.
const locale = resolveConsoleLocale();
bootHikari(locale);
bindErpCopy();

createApp(ErpApp).mount("#app");
