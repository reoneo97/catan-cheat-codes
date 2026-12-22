/**
 * Stand-in moves for a player who has left, so the others can keep playing.
 * It only does what the rules force: it never builds, trades or plays cards.
 */

import type { Action, GameState, Resources } from "./types.js";
import { RESOURCE_TYPES } from "./types.js";
import {
  robberNeighbors,
  totalResources,
  validInitialRoadEdges,
  validInitialSettlementVertices,
  validRoadEdges,
} from "./rules.js";

function pick<T>(items: T[]): T {
  return items[Math.floor(Math.random() * items.length)];
}

/** The next move the player owes, or null if the game is not waiting on them. */
export function autoAction(state: GameState, playerId: string): Action | null {
  const player = state.players.find((p) => p.id === playerId);
  if (!player) return null;
  const isCurrent = state.players[state.currentPlayerIndex].id === playerId;

  if (state.phase === "setup") {
    if (!isCurrent) return null;
    return state.lastSetupSettlementVertex === null
      ? { type: "placeInitialSettlement", vertexId: pick(validInitialSettlementVertices(state)) }
      : {
          type: "placeInitialRoad",
          edgeId: pick(validInitialRoadEdges(state, state.lastSetupSettlementVertex)),
        };
  }
  if (state.phase !== "main") return null;

  if (state.turnPhase === "discarding") {
    const count = state.pendingDiscards[playerId];
    if (count === undefined) return null;
    const left = { ...player.resources };
    const resources: Partial<Resources> = {};
    for (let i = 0; i < count; i++) {
      const r = pick(RESOURCE_TYPES.filter((r) => left[r] > 0));
      left[r]--;
      resources[r] = (resources[r] ?? 0) + 1;
    }
    return { type: "discard", resources };
  }

  if (!isCurrent) return null;
  switch (state.turnPhase) {
    case "preRoll":
      return { type: "rollDice" };
    case "movingRobber":
      return { type: "moveRobber", coord: pick(state.board.tiles.filter((t) => !t.hasRobber)).coord };
    case "stealing": {
      const victims = robberNeighbors(state, playerId).filter((id) =>
        state.players.some((p) => p.id === id && totalResources(p.resources) > 0)
      );
      return { type: "steal", victimId: pick(victims) };
    }
    case "roadBuilding":
      return { type: "buildRoad", edgeId: pick(validRoadEdges(state, playerId)) };
    case "postRoll":
      return { type: "endTurn" };
  }
}
