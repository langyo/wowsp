/** Resource attributions: the piggy-stickers entry must stay listed with
 *  resolvable i18n keys — dropping it would silently lose the PigHub
 *  attribution in 设置 → 支持与致谢. */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { RESOURCE_ATTRIBUTIONS } from "./attributions";

const LOCALES = [
  "ar-SA",
  "de-DE",
  "en-US",
  "es-ES",
  "fr-FR",
  "ja-JP",
  "ko-KR",
  "pt-BR",
  "ru-RU",
  "zh-CN",
  "zh-TW",
] as const;

describe("the piggy sticker attribution", () => {
  it("stays listed among the resource partners", () => {
    const entry = RESOURCE_ATTRIBUTIONS.find((a) => a.id === "piggy-stickers");
    expect(entry).toBeDefined();
    expect(entry!.url).toContain("PigHub-DB");
  });

  it("resolves its role/note keys in every locale's about.attribution", () => {
    const entry = RESOURCE_ATTRIBUTIONS.find((a) => a.id === "piggy-stickers")!;
    for (const locale of LOCALES) {
      const about = JSON.parse(
        readFileSync(join(process.cwd(), "../../res/i18n/locales", locale, "about.json"), "utf8"),
      ) as { attribution: Record<string, string> };
      for (const key of [entry.roleKey!, entry.noteKey!]) {
        expect(about.attribution[key], `${locale}.${key}`).toBeTruthy();
      }
    }
  });
});
