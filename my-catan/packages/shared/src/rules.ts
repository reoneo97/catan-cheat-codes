/**
 * Move validation — pure functions, no side effects.
 * All functions return true if the move is legal given the current game state.
 */

import type { Board, Player, Resources, ResourceType, VertexId, EdgeId } from "./types.js";
import { RESOURCE_TYPES } from "./types.js";
import { hexVertexIds, edgeEndVertices } from "./hex.js";
import {
  allBoardEdgeIds,
  allBoardVertexIds,
  boardAdjacentVertices,
  boardAdjacentEdges,
} from "./board.js";

/** Placement rules only need the board, so they accept server and client state alike. */
type HasBoard = { board: Board };

// ── Resource helpers ──────────────────────────────────────────────────────────

export function hasResources(player: Player, cost: Partial<Resources>): boolean {
  return RESOURCE_TYPES.every((r) => (player.resources[r] ?? 0) >= (cost[r] ?? 0));
}

export function totalResources(resources: Resources): number {
  return RESOURCE_TYPES.reduce((sum, r) => sum + resources[r], 0);
}

// ── Settlement placement ──────────────────────────────────────────────────────

/**
 * A vertex is a valid settlement location if:
 * 1. No building already exists there.
 * 2. No building exists on any adjacent vertex ("distance rule").
 * 3. The player has a road leading there (waived during setup).
 */
export function canPlaceSettlement(
  state: HasBoard,
  playerId: string,
  vertexId: VertexId,
  ignoreRoadRule = false
): boolean {
  const { board } = state;

  if (board.buildings[vertexId]) return false;

  const adjacent = boardAdjacentVertices(vertexId, board);
  if (adjacent.some((v) => board.buildings[v])) return false;

  if (ignoreRoadRule) return true;

  const adjEdges = boardAdjacentEdges(vertexId, board);
  return adjEdges.some((eid) => board.roads[eid]?.playerId === playerId);
}

/** Valid initial settlement vertices: no road rule, just distance rule. */
export function validInitialSettlementVertices(state: HasBoard): VertexId[] {
  return allBoardVertexIds(state.board).filter((v) =>
    canPlaceSettlement(state, "", v, true)
  );
}

// ── City upgrade ──────────────────────────────────────────────────────────────

export function canPlaceCity(state: HasBoard, playerId: string, vertexId: VertexId): boolean {
  const building = state.board.buildings[vertexId];
  return building?.playerId === playerId && building.type === "settlement";
}

// ── Road placement ────────────────────────────────────────────────────────────

/**
 * A road can be placed on an edge if:
 * 1. It is an edge of the board (coastal edges count) with no road on it.
 * 2. At least one endpoint connects to the player's network and is not
 *    blocked by an opponent's building.
 */
export function canPlaceRoad(state: HasBoard, playerId: string, edgeId: EdgeId): boolean {
  if (!allBoardEdgeIds(state.board).includes(edgeId)) return false;
  if (state.board.roads[edgeId]) return false;
  return edgeEndVertices(edgeId).some((v) => vertexConnectsRoadForPlayer(state, playerId, v));
}

/** Every edge where the player could legally place a road. */
export function validRoadEdges(state: HasBoard, playerId: string): EdgeId[] {
  return allBoardEdgeIds(state.board).filter((e) => canPlaceRoad(state, playerId, e));
}

/**
 * A vertex "connects" for a player's road if:
 * - The player has a building there, OR
 * - The player has an adjacent road and no opponent building blocks it.
 */
function vertexConnectsRoadForPlayer(
  state: HasBoard,
  playerId: string,
  vertexId: VertexId
): boolean {
  const { board } = state;
  const building = board.buildings[vertexId];

  if (building) return building.playerId === playerId;

  const adjEdges = boardAdjacentEdges(vertexId, board);
  return adjEdges.some((eid) => board.roads[eid]?.playerId === playerId);
}

/** Valid initial road edges adjacent to a just-placed setup settlement. */
export function validInitialRoadEdges(
  state: HasBoard,
  settlementVertex: VertexId
): EdgeId[] {
  return boardAdjacentEdges(settlementVertex, state.board).filter(
    (eid) => !state.board.roads[eid]
  );
}

// ── Longest road ──────────────────────────────────────────────────────────────

/**
 * The player's longest continuous road, as edge IDs in order.
 *
 * This is a walk that uses each road at most once, so a fork only counts one of
 * its branches. The walk may end at an opponent's building but not pass it.
 */
export function longestRoadPath(state: HasBoard, playerId: string): EdgeId[] {
  const { roads, buildings } = state.board;
  const edgesAt = new Map<VertexId, Array<{ edge: EdgeId; to: VertexId }>>();
  for (const [edge, road] of Object.entries(roads)) {
    if (road.playerId !== playerId) continue;
    const [a, b] = edgeEndVertices(edge);
    for (const [from, to] of [[a, b], [b, a]]) {
      if (!edgesAt.has(from)) edgesAt.set(from, []);
      edgesAt.get(from)!.push({ edge, to });
    }
  }

  let best: EdgeId[] = [];
  const path: EdgeId[] = [];
  const used = new Set<EdgeId>();

  function walk(from: VertexId): void {
    if (path.length > best.length) best = [...path];
    const building = buildings[from];
    if (path.length > 0 && building && building.playerId !== playerId) return;
    for (const { edge, to } of edgesAt.get(from) ?? []) {
      if (used.has(edge)) continue;
      used.add(edge);
      path.push(edge);
      walk(to);
      path.pop();
      used.delete(edge);
    }
  }

  for (const start of edgesAt.keys()) walk(start);
  return best;
}

export function longestRoad(state: HasBoard, playerId: string): number {
  return longestRoadPath(state, playerId).length;
}

// ── Robber ────────────────────────────────────────────────────────────────────

/** Opponents with a building on the robber's tile, whether or not they hold cards. */
export function robberNeighbors(state: HasBoard, playerId: string): string[] {
  const tile = state.board.tiles.find((t) => t.hasRobber);
  if (!tile) return [];
  const owners = hexVertexIds(tile.coord)
    .map((v) => state.board.buildings[v]?.playerId)
    .filter((id): id is string => id !== undefined && id !== playerId);
  return Array.from(new Set(owners));
}

// ── Bank / Port trading ───────────────────────────────────────────────────────

/** Returns the best trade ratio a player has for a given resource. */
export function tradeRatioForResource(
  state: HasBoard,
  playerId: string,
  resource: ResourceType
): number {
  let ratio = 4;
  const { board } = state;

  for (const [vertexId, building] of Object.entries(board.buildings)) {
    if (building.playerId !== playerId) continue;
    const port = board.ports.find((p) => p.vertices.includes(vertexId));
    if (!port) continue;
    if (port.resource === resource || port.resource === "generic") {
      ratio = Math.min(ratio, port.ratio);
    }
  }

  return ratio;
}

// ── Victory points ────────────────────────────────────────────────────────────

/** Total VP for a player (including hidden VP dev cards). */
export function calculateVP(state: HasBoard, player: Player): number {
  let vp = 0;

  for (const building of Object.values(state.board.buildings)) {
    if (building.playerId !== player.id) continue;
    vp += building.type === "settlement" ? 1 : 2;
  }

  if (player.hasLargestArmy) vp += 2;
  if (player.hasLongestRoad) vp += 2;

  // VP cards count from the moment they are bought.
  for (const cards of [player.devCards, player.devCardsBoughtThisTurn]) {
    vp += cards.filter((c) => c === "victoryPoint").length;
  }

  return vp;
}
