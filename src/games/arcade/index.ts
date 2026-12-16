import { CATALOGUE, getGame } from "./catalogue.js";
import { info, play, type ArcadeResult, type GameInfo } from "./engine.js";
import type { RandomSource } from "../../rng/index.js";

export { CATALOGUE, getGame } from "./catalogue.js";
export { ArcadeError, ORBIT_MAX_BPS, ORBIT_MIN_BPS, ORBIT_SPACE, orbitWinOutcomes } from "./engine.js";
export type { ArcadeResult, GameInfo } from "./engine.js";

export const arcadeInfo = (): GameInfo[] => CATALOGUE.map(info);
export function playArcade(id: string, params: unknown, rng: RandomSource): ArcadeResult {
  const g = getGame(id);
  if (!g) throw new RangeError(`unknown game: ${id}`);
  return play(g, params, rng);
}
