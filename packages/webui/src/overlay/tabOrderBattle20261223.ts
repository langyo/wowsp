/**
 * Regression fixture: the Tab tables of the 2026-12-23 random battle
 * (map 05_Ring, 12x12 — STANDARD random with bot fill on BOTH sides: 12
 * humans + 12 `:Name:` bots; replay 20261223_183625_PASD505-Hill), read
 * off the player's screenshot with Tab held at 18:44. Ground truth for the
 * row order both surfaces predict — the live panel's orderForTab and the
 * overlay's row list — dead block included: the alive/sunk partition is
 * applied by the row list (splitRowsBySunk / orderForTab) and the client
 * key orders within each block, so the dead tail is FULL-KEY order too,
 * not sinking order. (The earlier "dead rows append as they sink" reading
 * rested on Córdoba taken for a battleship; resolved through the ship DB
 * she is a Pan-American T4 CRUISER, and with every row's TRUE alive flag —
 * bots included — the key order reproduces both tables row for row.)
 *
 * The keys are SYNTHETIC but class-major in the client's own concatenation
 * (utils/shipClass's module docs): class + (100 - tier) + NATION.SORT_ORDER
 * index + the client's localized ship name (zh-CN). The fixture uses the
 * same display-name spelling for its roster rows and telemetry key maps
 * (test-only data; production probe keys are bare record names and the app
 * appends the '[TAG]nickname' display name at compare time). Nation
 * indexes 10+ are two-digit strings
 * that lexicographically sort AHEAD of the single digits ('10' < '9' < …
 * < '1'), exactly as the client's concatenation does — which is why
 * Dunedin (commonwealth 10) and Córdoba (pan_america 11) LEAD their groups.
 * Five new Tier V ships (睦月 / 西北风 / 巴铎夫斯基 / 建威 / 德弗林格尔) carry
 * a distinct class icon that ranks AFTER destroyers; their keys here use
 * the class digit 4 for it. (The baked DB types them Destroyer /
 * Battleship, so the OFFLINE inference ranks them into those groups — the
 * client-key road is immune.)
 *
 * Test-only data: nothing under src/overlay/main.ts imports this module.
 */

/** One roster row of the battle, as the app sees it. */
export interface FixtureRow {
  /** The fixture's roster/telemetry name key (display '[TAG]nickname' spelling, test-only). */
  name: string;
  /** tempArenaInfo relation: 0 self / 1 ally / 2 enemy. */
  relation: 0 | 1 | 2;
  /** The real GameParams ship id (the replay's shipParamsId). */
  shipId: number;
  /** The client's own Tab sort key (ShipSystem: class + (100 - tier) +
   *  nation + localized ship name) — what telemetry `sortKeys` carries. */
  sortKey: string;
  /** The TRUE alive flag at 18:44 — the screenshot's gray rows. */
  alive: boolean;
  /** The ship, for reading the fixture. */
  ship: string;
}

const AGINCOURT = 3765385168;
const BRETAGNE = 4184815440;
const OMAHA = 4289640432;
const HILL = 3765319664;
const DANAE = 4185831376;
const MUTSUKI = 4184749776;
const ORION = 4185864144;
const CORDOBA = 4185830736;
const CERVERA = 4185830832;
const PHOENIX = 4269717488;
const DUGUAY_TROUIN = 4185831248;
const MAESTRALE = 4184749808;
const KONGO = 4287575760;
const SVETLANA = 4185830864;
const KAMIKAZE_R = 4267587280;
const DERFFLINGER = 4079957808;
const JIAN_WEI = 4184749264;
const FURUTAKA = 4289640144;
const QUEEN_MARY = 4081006544;
const KUMA = 4281251536;
const DUNEDIN = 4280202608;
const PODVOISKY = 4079891920;

// Fixture roster order: allies then enemies, humans then bots (test grouping,
// NOT the Tab order and not a replay-record capture); the surfaces under test
// derive the real row order.
const ROWS: readonly FixtureRow[] = [
  // ── Allies (relation 0/1) ──
  { name: "[BRAGA]Ellis_Karanikolaou", relation: 1, shipId: AGINCOURT, sortKey: "1954阿金库尔", alive: true, ship: "Agincourt BB V UK" },
  { name: "[KS-KB]Mnnnn_007x", relation: 1, shipId: BRETAGNE, sortKey: "1955布列塔尼", alive: true, ship: "Bretagne BB V France" },
  { name: "MonkeyBalls", relation: 1, shipId: OMAHA, sortKey: "2951奥马哈", alive: true, ship: "Omaha CA V USA" },
  { name: "[HOOD]langyo", relation: 0, shipId: HILL, sortKey: "3951希尔", alive: true, ship: "Hill DD V USA (self)" },
  { name: "[WDDD]RAJATH45", relation: 1, shipId: DANAE, sortKey: "2964达娜厄", alive: false, ship: "Danae CA IV UK" },
  { name: "[HNY]peach_yaoyao", relation: 1, shipId: MUTSUKI, sortKey: "4950睦月", alive: false, ship: "睦月 T V Japan (new class)" },
  { name: ":Kuznetsov:", relation: 1, shipId: ORION, sortKey: "1964俄里翁", alive: false, ship: "Orion BB IV UK (bot)" },
  { name: ":Duquesne:", relation: 1, shipId: CORDOBA, sortKey: "29611科尔多瓦", alive: false, ship: "Córdoba CA IV Pan-America (bot)" },
  { name: ":Halsey:", relation: 1, shipId: CERVERA, sortKey: "29612塞韦拉海军上将", alive: false, ship: "Almirante Cervera CA IV Spain (bot)" },
  { name: ":Spee:", relation: 1, shipId: PHOENIX, sortKey: "2961凤凰城", alive: false, ship: "Phoenix CA IV USA (bot)" },
  { name: ":Radford:", relation: 1, shipId: DUGUAY_TROUIN, sortKey: "2965迪盖特鲁安", alive: false, ship: "Duguay-Trouin CA IV France (bot)" },
  { name: ":Tegetthoff:", relation: 1, shipId: MAESTRALE, sortKey: "4956西北风", alive: false, ship: "Maestrale T V Italy (new class, bot)" },
  // ── Enemies (relation 2) ──
  { name: "Metropolitan_Symphony", relation: 2, shipId: KONGO, sortKey: "1950金刚", alive: true, ship: "Kongo BB V Japan" },
  { name: "tommy_1121", relation: 2, shipId: SVETLANA, sortKey: "2962斯维特拉那", alive: true, ship: "Svetlana CA IV Russia" },
  { name: "[TANIO]zasdkoplm", relation: 2, shipId: KAMIKAZE_R, sortKey: "3950神风R", alive: true, ship: "Kamikaze R DD V Japan" },
  { name: "12123L19", relation: 2, shipId: DERFFLINGER, sortKey: "4953德弗林格尔", alive: true, ship: "Derfflinger T V Germany (new class)" },
  { name: "zhangweixin_2026", relation: 2, shipId: JIAN_WEI, sortKey: "4957建威", alive: false, ship: "建威 T V Pan-Asia (new class)" },
  { name: "LWlw2", relation: 2, shipId: FURUTAKA, sortKey: "2950古鹰", alive: false, ship: "Furutaka CA V Japan" },
  { name: ":Fisher:", relation: 2, shipId: QUEEN_MARY, sortKey: "1964玛丽女王", alive: false, ship: "Queen Mary BB IV UK (bot)" },
  { name: ":Souchon:", relation: 2, shipId: KUMA, sortKey: "2960球磨", alive: false, ship: "Kuma CA IV Japan (bot)" },
  { name: ":Bouvet:", relation: 2, shipId: DUNEDIN, sortKey: "29610达尼丁", alive: false, ship: "Dunedin CA IV Commonwealth (bot)" },
  { name: ":Schofield:", relation: 2, shipId: SVETLANA, sortKey: "2962斯维特拉那", alive: false, ship: "Svetlana CA IV Russia (bot)" },
  { name: ":Courbet:", relation: 2, shipId: PHOENIX, sortKey: "2961凤凰城", alive: false, ship: "Phoenix CA IV USA (bot)" },
  { name: ":Krabbe:", relation: 2, shipId: PODVOISKY, sortKey: "4952巴铎夫斯基", alive: false, ship: "巴铎夫斯基 T V Russia (new class, bot)" },
];

/** The battle's `dateTime` identity. */
export const BATTLE_20261223 = "20261223_183625";

/** The OBSERVED ally Tab table, top to bottom (the screenshot's left
 *  column): [alive by key] ++ [sunk by key], bots in their true slots. */
export const ALLY_TAB_ROWS_20261223: readonly string[] = [
  "[BRAGA]Ellis_Karanikolaou",
  "[KS-KB]Mnnnn_007x",
  "MonkeyBalls",
  "[HOOD]langyo",
  ":Kuznetsov:",
  ":Duquesne:",
  ":Halsey:",
  ":Spee:",
  "[WDDD]RAJATH45",
  ":Radford:",
  "[HNY]peach_yaoyao",
  ":Tegetthoff:",
];

/** The OBSERVED enemy Tab table, top to bottom. */
export const ENEMY_TAB_ROWS_20261223: readonly string[] = [
  "Metropolitan_Symphony",
  "tommy_1121",
  "[TANIO]zasdkoplm",
  "12123L19",
  ":Fisher:",
  "LWlw2",
  ":Souchon:",
  ":Bouvet:",
  ":Courbet:",
  ":Schofield:",
  ":Krabbe:",
  "zhangweixin_2026",
];

/** The side each observed row belongs to, with its sunk state. */
export const allyRows = (): FixtureRow[] => ROWS.filter((r) => r.relation <= 1);
export const enemyRows = (): FixtureRow[] => ROWS.filter((r) => r.relation > 1);

/** Telemetry `sortKeys` (name → the client's own key): full coverage of
 *  all 24 rows, humans and bots alike. */
export const clientSortKeys = (): Record<string, string> =>
  Object.fromEntries(ROWS.map((r) => [r.name, r.sortKey]));

/** Telemetry `players` (name → alive) as the plugin's FIXED build emits it —
 *  bots INCLUDED. Every dead name here is a trusted sunk member. */
export const aliveMap = (): Record<string, boolean> =>
  Object.fromEntries(ROWS.map((r) => [r.name, r.alive]));

/** The trusted sunk set per side, as the telemetry handlers derive it from
 *  `players` (live-split membership, `players[name] === false`). */
export const sunkBySide = (): { ally: Set<string>; enemy: Set<string> } => ({
  ally: new Set(allyRows().filter((r) => !r.alive).map((r) => r.name)),
  enemy: new Set(enemyRows().filter((r) => !r.alive).map((r) => r.name)),
});

/** Arena vehicles (the overlay's ArenaInfo shape) in this fixture roster order. */
export const arenaVehicles = (): Array<{ id: number; name: string; relation: number; shipId: number }> =>
  ROWS.map((r, i) => ({ id: i + 1, name: r.name, relation: r.relation, shipId: r.shipId }));

/** The human (non-bot) names, for landing per-player stats. */
export const humanNames = (): string[] => ROWS.map((r) => r.name).filter((n) => !n.startsWith(":"));
