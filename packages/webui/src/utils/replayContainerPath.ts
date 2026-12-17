/**
 * The ONE replay-container rule for the webui. The two clients write
 * different container names — WG `.wowsreplay`, Lesta `.korablireplay` — and
 * the list below feeds every place that needs it (the suffix predicate, the
 * mobile picker's `accept` list, the docs), so a new container name lands in
 * exactly one spot.
 *
 * Deliberately NOT consumers of this module (each for its own reason):
 * `transport/webMock.ts` mirrors the predicate as a literal regex because the
 * mock module stays import-free by design; `utils/realms.ts` classifies the
 * client BRANCH by the Lesta extension alone, which is a different question
 * than "is this a container".
 */

/** The container extensions, with their dot, in display order. */
export const REPLAY_CONTAINER_EXTENSIONS = [".wowsreplay", ".korablireplay"] as const;

/** Case-insensitive suffix match over the list above. */
const REPLAY_CONTAINER_RE = new RegExp(
  `\\.(?:${REPLAY_CONTAINER_EXTENSIONS.map((ext) => ext.slice(1)).join("|")})$`,
  "i",
);

/** Is this a replay container path (case-insensitive extension)? Type guard:
 *  a non-string never is. */
export function isReplayContainerPath(path: unknown): path is string {
  return typeof path === "string" && REPLAY_CONTAINER_RE.test(path);
}

/** The HTML file input's `accept` value — the same extensions, comma-joined
 *  the way the attribute wants them. */
export const REPLAY_CONTAINER_ACCEPT = REPLAY_CONTAINER_EXTENSIONS.join(",");
