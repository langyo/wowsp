/** Pure layout and sizing metrics of the replay-playback export: the shared
 *  logical composition grid (map square, side columns, header, team rows,
 *  recorder panel) and the frame geometry derived from it.
 *
 *  Split out of playbackExport.ts so the arithmetic stays testable and reusable
 *  without pulling the encoders in; playbackExport.ts re-exports every name
 *  so existing importers are unchanged. */
import { TACTICAL_SIZE } from "./tactical/render";
import { FOOT_H } from "@/features/share/shotKit";

/** Logical edge of the map square — paintEnlargedMap draws in this space. */
export const EXPORT_LOGICAL = TACTICAL_SIZE;
/** Logical width of one side column (team HP list + damage/chat panel). */
export const EXPORT_SIDE_W = 190;
/** Logical width of the whole composition (map square plus both columns). */
export const EXPORT_TOTAL_LOGICAL = EXPORT_LOGICAL + EXPORT_SIDE_W * 2;
/** Header band height in logical units: the scorebar pill row (score ·
 *  cap chips · score), the battle clock UNDER the caps (the live app reads
 *  the time from the transport bar; a clip needs it visible, and beside
 *  the chips it crowded them), then the ship-icon strip row. */
export const EXPORT_HEADER_H = 112;
/** The header band's corner blocks (map · mode · start time left, duration
 *  · winner right): two dim lines each, clear of the centre pill. The pill
 *  band spans y 6..50, so its own centre is 28; the 2026-11-21 「字太小、位置
 *  太高看不清」 report fixed both blocks to that midline — the title line at
 *  cy-7 and the detail line at cy+9, symmetric about the pill, instead of
 *  the old 10/28 top-hugging baselines. */
export const EXPORT_HEADER_CORNER_INSET = 10;
/** The pill band's vertical centre both corner blocks centre against. */
export const EXPORT_HEADER_CORNER_MID_CY = 28;
/** The two corner baselines, symmetric about the pill's midline: title
 *  above (cy-7), detail below (cy+9). */
export const EXPORT_HEADER_CORNER_CY: readonly [number, number] = [
  EXPORT_HEADER_CORNER_MID_CY - 7,
  EXPORT_HEADER_CORNER_MID_CY + 9,
];
/** Title line 12px, detail 11px (was 10 / 9 — the legibility report). */
export const EXPORT_HEADER_CORNER_FONTS: readonly [number, number] = [12, 11];
export const EXPORT_HEADER_CORNER_ALPHAS: readonly [number, number] = [0.78, 0.6];
/** Team-list portion of a side column; the rest is damage (left) or the
 *  chat log (right). */
export const EXPORT_TEAM_H = 452;

/* Team column metrics ---------------------------------------------------
 * The live roster's FULL mode rebuilt inside the clip's 190 x 452 side
 * column: a two-line header (the configured column labels over the team
 * averages - the live head's own mini table header) plus up to 12
 * three-line entries (nick + medals / class glyph + tier + ship + the
 * first two stats / HP bar). Budget: 6 inset + 26 header + 12 x 34 = 440
 * <= 452, so the damage/chat panels below keep their exact offsets (13
 * entries would need 474; the game fields 12 a side). */
export const EXPORT_TEAM_INSET = 6;
/** Header band: one title row (side name + alive count, the column
 *  labels on the right) over one averages row - ~26px, the live head's
 *  shape. */
export const EXPORT_TEAM_HEADER_H = 26;
/** ONE entry's pitch: 12px nick line, 11px ship line, 5px HP bar. */
export const EXPORT_TEAM_ENTRY_H = 34;
/** Hard row cap (the game's own team size). */
export const EXPORT_TEAM_MAX_ROWS = 12;
/** Header text bands, from the header's own top edge. */
export const EXPORT_TEAM_HEADER_TITLE_CY = 8;
export const EXPORT_TEAM_HEADER_STAT_CY = 19.5;
/** Entry internals, from the entry's top edge. */
export const EXPORT_TEAM_NAME_CY = 8;
export const EXPORT_TEAM_SHIP_CY = 19.5;
export const EXPORT_TEAM_HP_TOP = 26.5;
export const EXPORT_TEAM_HP_H = 5;
/** ONE fixed nickname size for the whole column - the live roster's own
 *  reading. The 2026-11-20 report: per-name fillFit shrink made every row
 *  a different size; names now ellipsize instead of shrinking. */
export const EXPORT_TEAM_NAME_SIZE = 12;
export const EXPORT_TEAM_SHIP_SIZE = 11;
/** Medal badge edge (the live roster's cinnabar seal glyphs at row size). */
export const EXPORT_TEAM_MEDAL_TAG_SCALE = 0.82;
export const EXPORT_TEAM_MEDAL_GAP = 4;
/** Stat text/label sizes and the right-hand track pitch. */
export const EXPORT_TEAM_STAT_TEXT_SIZE = 10;
export const EXPORT_TEAM_STAT_LABEL_SIZE = 8.5;
/** Wide enough for the widest formatted value ("123,456" at 10px) minus
 *  the track's 2px guard; two tracks leave the identity band ~88px. */
export const EXPORT_TEAM_STAT_TRACK_W = 40;
/** Gap between the line-2 identity band and the stat tracks (the stats'
 *  left guard, so a long ship name never touches a value). */
export const EXPORT_TEAM_STAT_GAP = 6;
/** Line 2's FIXED identity cell: class glyph + roman tier live in this
 *  one box and its content is centered inside it, so every row's ship
 *  name starts on the SAME x no matter how wide the tier numeral is
 *  (26px was the report's example; the shipped face needs 36 to hold the
 *  12px glyph and "VIII" at 11px — the tier shrinks to fit the rest). */
export const EXPORT_TEAM_ID_CELL_W = 36;
/** Gap inside that cell (glyph → tier) and after it (cell → ship name). */
export const EXPORT_TEAM_ID_GAP = 4;
/** How many of the user's configured stats params a team column shows:
 *  the FIRST TWO, in the stats config's own order (the live full mode's
 *  order and formatters, trimmed to the clip's width budget). */
export const EXPORT_TEAM_STAT_COLS = 2;
/** Horizontal inset every team-column line keeps (HP bar included). */
export const EXPORT_TEAM_INSET_X = 8;

/** How many entries fit one side's roster area (12 with the shipped
 *  metrics - the layout's own capacity, not the row cap). The stats band
 *  is HORIZONTAL only: turning it off widens the identity band but never
 *  changes the entry pitch, so the capacity (and therefore the 452px
 *  budget) holds identically with the stat band at zero width. */
export function teamEntryCapacity(available = EXPORT_TEAM_H): number {
  const forRows = available - EXPORT_TEAM_INSET - EXPORT_TEAM_HEADER_H;
  return Math.max(0, Math.floor(forRows / EXPORT_TEAM_ENTRY_H));
}

/** Width of the right-hand stat band for the columns actually painted
 *  under EXPORT_TEAM_STAT_COLS. Zero when the stats toggle is off - the
 *  identity band then runs to the column's right inset. */
export function teamStatBandWidth(columns: readonly unknown[]): number {
  return visibleTeamStats(columns).length * EXPORT_TEAM_STAT_TRACK_W;
}

/** Line 2's fixed identity cell geometry: the class glyph and the roman
 *  tier ride ONE cell and their group is centered inside it, so the ship
 *  name after the cell starts on the SAME x on every row. A tier that
 *  out-measures the cell shrinks first (the caller fits it against the
 *  cell's remaining width); a content group narrower than the cell
 *  centers, a full one starts flush left (never a negative offset). */
export function teamIdentityCell(
  cellX: number,
  cellW: number,
  iconSize: number,
  gap: number,
  tierW: number,
  hasIcon: boolean,
): { iconX: number; tierX: number; contentW: number } {
  const contentW =
    (hasIcon ? iconSize : 0) + (tierW > 0 ? (hasIcon ? gap : 0) + tierW : 0);
  const cx = cellX + Math.max(0, (cellW - contentW) / 2);
  return {
    iconX: cx,
    tierX: cx + (hasIcon ? iconSize + gap : 0),
    contentW,
  };
}

/** The first `EXPORT_TEAM_STAT_COLS` entries of a configured column list -
 *  the slice BOTH the header and the entries paint, so the averages and
 *  the cells can never drift onto different columns. */
export function visibleTeamStats<T>(columns: readonly T[]): T[] {
  return columns.slice(0, EXPORT_TEAM_STAT_COLS);
}

/* Recorder panel metrics ------------------------------------------------
 * The left column's bottom block: the recorder's damage headline, then
 * their FULL ribbon set and the two damage-source columns (the 2026-11-21
 * 「勋带弄齐全 + 造成/受到伤害来源」 request). It sits under the roster band
 * exactly like the chat log: the roster keeps EXPORT_TEAM_H, then a 10px
 * top gap and a 6px bottom inset — 760 - 452 - 10 - 6 = 292 logical px, the
 * budget every band below must fit.
 *
 * Stack, from the panel's top edge:
 *   0   .. 118  the existing block: title badge, the 28px total, then the
 *               frag / taken rows (each with its own badge)
 *   128 .. 192  ribbon strip: a 10px caption + THREE 17px rows of icon+count
 *               cells, 3 per row — 9 cells cover the app's whole
 *               authoritative set (7 kinds, RIBBON_SOURCES). The 2026-11-21
 *               「勋带放大 + 去掉自绘底板」 report: the bundled art is drawn
 *               30px wide (was 20) and the painter draws NO capsule/plate of
 *               its own — a 30px art + its count needs ~56px, so the cells
 *               went 4-per-row to 3.
 *   202 .. 285  two damage-source columns: a 10px caption + 5 rows at 14px
 *   => 285 <= 292: 7px of slack, so no band can clip the column's bottom.
 */
/** Top gap between the roster band and the recorder panel (the chat log's
 *  own offset). */
export const EXPORT_RECORDER_TOP_GAP = 10;
/** Bottom inset the column keeps under the panel (the chat log's own). */
export const EXPORT_RECORDER_BOTTOM_INSET = 6;
/** The panel's height budget in logical units: 292 with the shipped
 *  metrics. The optional argument is the column height the caller has. */
export function recorderPanelHeight(available = EXPORT_LOGICAL): number {
  return (
    available -
    EXPORT_TEAM_H -
    EXPORT_RECORDER_TOP_GAP -
    EXPORT_RECORDER_BOTTOM_INSET
  );
}
/** Bottom edge of the existing headline block, from the panel's top (the
 *  second row's badge bottom is 115.5; 118 keeps a hair of pad). */
export const EXPORT_RECORDER_BLOCK_H = 118;
/** Gap between the bands. */
export const EXPORT_RECORDER_BAND_GAP = 10;
/** Ribbon strip: caption band + three cell rows. */
export const EXPORT_RECORDER_RIBBON_CAPTION_H = 13;
export const EXPORT_RECORDER_RIBBON_ROW_H = 17;
export const EXPORT_RECORDER_RIBBON_ROWS = 3;
export const EXPORT_RECORDER_RIBBON_COLS = 3;
/** Icon WIDTH (the bundled ribbon art is 40 x 15 — the wide end-screen
 *  strip). The 2026-11-21 「勋带放大」 report took it from 20 to 30 logical
 *  px, which is why a row holds three cells (30px art + a plain count needs
 *  the ~56px a third of the 170px inner width gives it). */
export const EXPORT_RECORDER_RIBBON_ICON_W = 30;
export const EXPORT_RECORDER_RIBBON_ICON_H =
  (EXPORT_RECORDER_RIBBON_ICON_W * 15) / 40;
/** Gap between a cell's art and its plain count (the count's own left edge
 *  when no art could be decoded). */
export const EXPORT_RECORDER_RIBBON_COUNT_PAD = 3;
/** Count face (shrunk only when a 4-digit count needs the room). */
export const EXPORT_RECORDER_RIBBON_COUNT_SIZE = 9;
export const EXPORT_RECORDER_RIBBON_COUNT_MIN_SIZE = 7.5;
/** Source columns: caption band + five 14px rows each. */
export const EXPORT_RECORDER_SOURCE_CAPTION_H = 13;
export const EXPORT_RECORDER_SOURCE_ROW_H = 14;
/** Rows per column — the DISPLAY clamp (see foldRecorderSources): the
 *  ledger keeps every counterparty; the panel lists the top five. */
export const EXPORT_RECORDER_SOURCE_ROWS = 5;
export const EXPORT_RECORDER_SOURCE_COLUMNS = 2;
/** Horizontal inset of every panel line (the existing headline block's
 *  10px) and the gap between the two source columns. */
export const EXPORT_RECORDER_INSET_X = 10;
export const EXPORT_RECORDER_SOURCE_GAP = 6;
/** Text faces inside the two added bands. The values sit one step smaller
 *  than the names: at 82px per column a 6-digit figure at 10px would leave
 *  the roster name barely four characters. */
export const EXPORT_RECORDER_CAPTION_SIZE = 10;
export const EXPORT_RECORDER_SOURCE_SIZE = 10;
export const EXPORT_RECORDER_SOURCE_VALUE_SIZE = 9;

/** Height of the ribbon strip's band (caption + the cell rows). */
export function recorderRibbonBandHeight(): number {
  return (
    EXPORT_RECORDER_RIBBON_CAPTION_H +
    EXPORT_RECORDER_RIBBON_ROWS * EXPORT_RECORDER_RIBBON_ROW_H
  );
}

/** Height of the two source columns' band (caption + the row stack). */
export function recorderSourceBandHeight(): number {
  return (
    EXPORT_RECORDER_SOURCE_CAPTION_H +
    EXPORT_RECORDER_SOURCE_ROWS * EXPORT_RECORDER_SOURCE_ROW_H
  );
}

/** One width available to a source column: the panel's inner width minus
 *  the inter-column gap, halved (82 with the shipped metrics). */
export function recorderSourceColumnWidth(): number {
  return (
    (EXPORT_SIDE_W -
      2 * EXPORT_RECORDER_INSET_X -
      (EXPORT_RECORDER_SOURCE_COLUMNS - 1) * EXPORT_RECORDER_SOURCE_GAP) /
    EXPORT_RECORDER_SOURCE_COLUMNS
  );
}

/** The bands' top edges, from the panel's top edge, plus the stack height
 *  they occupy — the single source both the painter and the budget test
 *  read, so a metric change can never drift the two apart. */
export interface RecorderPanelBands {
  ribbonsTop: number;
  sourcesTop: number;
  stackH: number;
}

export function recorderPanelBands(): RecorderPanelBands {
  const ribbonsTop = EXPORT_RECORDER_BLOCK_H + EXPORT_RECORDER_BAND_GAP;
  const sourcesTop =
    ribbonsTop + recorderRibbonBandHeight() + EXPORT_RECORDER_BAND_GAP;
  return {
    ribbonsTop,
    sourcesTop,
    stackH: sourcesTop + recorderSourceBandHeight(),
  };
}

/** Does the whole stack fit the panel's budget? (The 292px assertion.) */
export function recorderPanelFits(available = recorderPanelHeight()): boolean {
  return recorderPanelBands().stackH <= available;
}

export interface PlaybackExportLayout {
  /** Composition width in device px (even — codecs need it). */
  width: number;
  /** Composition height in device px (even). */
  height: number;
  /** Device px per logical unit. */
  scale: number;
  /** Device-px left edge of the map square (right edge of the ally
   *  column). */
  mapLeft: number;
  /** Device-px top edge of the map square. */
  mapTop: number;
  /** Map square edge in device px. */
  mapSize: number;
  /** Device-px top edge of the footer band (0-height when off). */
  footerTop: number;
  /** Footer band height in device px (0 when off). */
  footerHeight: number;
}

/** Resolve the frame geometry for one export (pure — unit-tested). The
 *  user-facing "resolution" is the composition width; the map square and
 *  side columns derive from it through the shared logical space. */
export function playbackExportLayout(
  targetWidth: number,
  footer: boolean,
): PlaybackExportLayout {
  const width = Math.max(2, Math.round(targetWidth) - (Math.round(targetWidth) % 2));
  const scale = width / EXPORT_TOTAL_LOGICAL;
  const mapTop = EXPORT_HEADER_H * scale;
  const footerHeight = footer ? FOOT_H * scale : 0;
  const rawH = (EXPORT_HEADER_H + EXPORT_LOGICAL + (footer ? FOOT_H : 0)) * scale;
  // Even-Ceil: codecs want even heights, and rounding UP never clips the
  // map square — the ≤2px slack lands as background between the map and
  // the footer band (or at the frame's bottom edge with the footer off),
  // where nothing else paints.
  const ceil = Math.ceil(rawH);
  const height = ceil % 2 === 0 ? ceil : ceil + 1;
  return {
    width,
    height,
    scale,
    mapLeft: EXPORT_SIDE_W * scale,
    mapTop,
    mapSize: EXPORT_LOGICAL * scale,
    footerTop: height - footerHeight,
    footerHeight,
  };
}
