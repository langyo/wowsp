import { computed, defineComponent, ref } from "vue";
import { useI18n } from "vue-i18n";
import { Search, Database, Ship } from "@lucide/vue";
import { HkTable, HkTag } from "@celestia-island/hikari";
import { ships, shipName, nationFlag } from "@/data/ships";
import "./WindowFrames.scss";

/** Default rows: a few iconic hulls from the real 1168-ship roster. */
const SHOWCASE_NAMES = ["Montana", "Yamato", "Shimakaze", "Hakuryū", "Des Moines", "Gato"];
/** Rows shown at most (the module is a taste of the full table). */
const MAX_ROWS = 8;

/**
 * LookupWindow — ship-database intro module for the homepage, styled after
 * the classic ship-tool table: a live search against the REAL 15.6 roster
 * and a compact result table (tier / class / nation / name / HP).
 */
export default defineComponent({
  name: "LookupWindow",
  setup() {
    const { t, locale } = useI18n();
    const q = ref("");

    const rows = computed(() => {
      const query = q.value.trim().toLowerCase();
      if (!query) {
        return SHOWCASE_NAMES.map((n) => ships.find((s) => s.n.en === n)).filter(Boolean);
      }
      return ships
        .filter((s) => `${s.n.en} ${shipName(s, locale.value)}`.toLowerCase().includes(query))
        .slice(0, MAX_ROWS);
    });

    /* Standard HkTable column set + rows (2026-12-19 sweep): the showcase
     * result table was hand-rolled. Titles reuse the same i18n keys. */
    const lookupColumns = computed(() => [
      { key: "tier", title: t("lookup.cols.tier"), align: "right" as const },
      { key: "type", title: t("lookup.cols.type") },
      { key: "nation", title: t("lookup.cols.nation") },
      { key: "name", title: t("lookup.cols.name") },
      { key: "hp", title: t("lookup.cols.hp"), align: "right" as const },
    ]);

    /** One rendered row: the ship plus the pre-resolved display strings (the
     *  render reads the locale at row-build time, so a locale switch
     *  recomputes both). */
    interface LookupRow {
      id: string;
      tier: number;
      type: string;
      nation: string;
      localName: string;
      enName: string;
      hp: number | null;
    }
    const lookupRows = computed<LookupRow[]>(() =>
      rows.value.filter(Boolean).map((s) => ({
        id: s!.id,
        tier: s!.tier,
        type: s!.type,
        nation: s!.nation,
        localName: shipName(s!, locale.value),
        enName: s!.n.en,
        hp: s!.hp,
      })),
    );

    return () => (
      <div class="mod-win glass-panel lookup-win">
        {/* window chrome */}
        <div class="mod-win__chrome">
          <span class="mod-win__title">
            <Ship size={13} />
            {t("showcase.lookup.win.title")}
            <HkTag variant="primary">{t("showcase.lookup.win.count", { n: ships.length })}</HkTag>
          </span>
          <span class="mod-win__search">
            <Database size={12} />
            15.6
          </span>
        </div>

        {/* functional search pill (queries the real roster) */}
        <div class="lookup-win__searchrow">
          <Search size={14} />
          <input
            class="lookup-win__input"
            type="search"
            value={q.value}
            placeholder={t("showcase.lookup.win.placeholder")}
            onInput={(e) => { q.value = (e.target as HTMLInputElement).value; }}
          />
        </div>

        {/* result table (ship-tool style) */}
        <div class="lookup-win__tablewrap">
          {/* copyCells is OFF: this is a content-first site (`.site`
              re-enables user-select: text), the site mounts no HkToast
              host (a copy would be a silent write), and hikari's copy hint
              is English-only here — the browser's own select/copy is the
              gesture these showcase tables want. */}
          <HkTable
            size="sm"
            class="lookup-win__table"
            copyCells={false}
            columns={lookupColumns.value}
            rows={lookupRows.value}
            rowKey="id"
            total={lookupRows.value.length}
            emptyText={t("lookup.empty")}
          >
            {{
              "cell-tier": ({ row }: { row: LookupRow }) => (
                <span class={["lookup-win__tier", row.tier >= 10 ? "is-top" : ""].join(" ")}>
                  {row.tier}
                </span>
              ),
              "cell-type": ({ row }: { row: LookupRow }) => (
                <span>{t(`lookup.types.${row.type}`)}</span>
              ),
              "cell-nation": ({ row }: { row: LookupRow }) => (
                <span class="lookup-win__nation">
                  <span class="lookup-win__flag">{nationFlag(row.nation)}</span>
                  {t(`lookup.nations.${row.nation}`)}
                </span>
              ),
              "cell-name": ({ row }: { row: LookupRow }) => (
                <span class="lookup-win__namecell">
                  {row.localName}
                  {row.localName !== row.enName ? (
                    <span class="lookup-win__sub">{row.enName}</span>
                  ) : null}
                </span>
              ),
              "cell-hp": ({ row }: { row: LookupRow }) => (
                <span>{row.hp ? row.hp.toLocaleString() : "—"}</span>
              ),
            }}
          </HkTable>
        </div>
      </div>
    );
  },
});
