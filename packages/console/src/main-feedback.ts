import { createApp } from "vue";

import FeedbackApp from "@/views/FeedbackApp";
import { bindErpCopy, createFeedbackI18n } from "@/shared/i18n";
import { bootHikari } from "@/shared/theme";

const i18n = createFeedbackI18n();
bootHikari(String(i18n.global.locale));
// Both entries share the copy module; binding here too keeps a scene where
// the two entry HTML files load the same component tree consistent.
bindErpCopy();

createApp(FeedbackApp).use(i18n).mount("#app");
