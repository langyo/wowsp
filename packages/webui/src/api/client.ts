/**
 * WoWSP API client — thin wrappers over the transport singleton that map
 * each Tauri command to a typed call, so feature code imports
 * `api.detectGameInstall()` instead of touching `transport.invoke(RPC...)`
 * directly. The definitions live in the domain modules under `./modules/`
 * (shell, game, replay, stats, respack, modhub, pairing, gateway,
 * contribution);
 * this file composes the `api` object and re-exports every symbol so
 * `@/api/client` importers see the exact same surface as before the split.
 */
import { accountOnlineApi } from "./modules/accountOnline";
import { shellApi } from "./modules/shell";
import { matchSharingApi } from "./modules/matchSharing";
import { markersApi } from "./modules/markers";
import { gameApi } from "./modules/game";
import { replayApi } from "./modules/replay";
import { statsApi } from "./modules/stats";
import { resPackApi } from "./modules/respack";
import { modHubApi } from "./modules/modhub";
import { pairingApi } from "./modules/pairing";
import { gatewayApi } from "./modules/gateway";
import { statsCacheApi } from "./modules/statsCache";
import { contributionApi } from "./modules/contribution";
import { decisionApi } from "./modules/decision";
import { chatTranslateApi } from "./modules/chat";
import { localBattlesApi } from "./modules/localBattles";
import { gameCrashApi } from "./modules/gamecrash";
import { modIntegrityApi } from "./modules/modintegrity";

export * from "./modules/accountOnline";
export * from "./modules/shell";
export * from "./modules/matchSharing";
export * from "./modules/markers";
export * from "./modules/game";
export * from "./modules/replay";
export * from "./modules/stats";
export * from "./modules/respack";
export * from "./modules/modhub";
export * from "./modules/pairing";
export * from "./modules/gateway";
export * from "./modules/statsCache";
export * from "./modules/contribution";
export * from "./modules/decision";
export * from "./modules/chat";
export * from "./modules/localBattles";
export * from "./modules/gamecrash";
export * from "./modules/modintegrity";

export const api = {
  ...decisionApi,
  ...accountOnlineApi,
  ...shellApi,
  ...matchSharingApi,
  ...markersApi,
  ...gameApi,
  ...replayApi,
  ...statsApi,
  ...resPackApi,
  ...modHubApi,
  ...pairingApi,
  ...gatewayApi,
  ...statsCacheApi,
  ...contributionApi,
  ...chatTranslateApi,
  ...localBattlesApi,
  ...gameCrashApi,
  ...modIntegrityApi,
};
