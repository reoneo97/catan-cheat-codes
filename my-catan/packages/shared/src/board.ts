/**
 * Board generation and query helpers.
 *
 * generateBoard(layout) produces a randomised Board from any BoardLayout.
 * All query functions (adjacency, land checks, etc.) derive the board
 * shape from board.landHexes rather than a hardcoded global.
 */

import type { Board, BoardLayout, CubeCoord, EdgeId, Port, Tile, VertexId } from "./types.js";
import { cubeAdd, cubeKey, hexEdgeIds, hexVertexIds, CUBE_DIRECTIONS } from "./hex.js";

// ── Fisher-Yates shuffle ──────────────────────────────────────────────────────

function shuffle<T>(arr: T[]): T[] {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// ── Number placement ──────────────────────────────────────────────────────────

/** "Red" (6/8) and "extreme" (2/12) tokens may not touch a token of the same group. */
function numberGroup(n: number | undefined): "red" | "extreme" | null {
  if (n === 6 || n === 8) return "red";
  if (n === 2 || n === 12) return "extreme";
  return null;
}

/** Indices of tiles whose token breaks the adjacency rule. */
function conflictingTiles(tiles: Tile[], neighbors: number[][]): number[] {
  return tiles.flatMap((tile, i) => {
    const group = numberGroup(tile.number);
    return group && neighbors[i].some((n) => numberGroup(tiles[n].number) === group) ? [i] : [];
  });
}

/**
 * Swap conflicting tokens with random other tokens until none conflict. Unlike
 * reshuffling the whole board, this converges quickly on every layout size. The
 * cap only matters for a layout where the rule cannot be satisfied; that yields
 * a playable board with adjacent tokens instead of no board.
 */
function separateNumbers(tiles: Tile[]): void {
  const indexByKey = new Map(tiles.map((t, i) => [cubeKey(t.coord), i]));
  const neighbors = tiles.map((t) =>
    CUBE_DIRECTIONS.map((d) => indexByKey.get(cubeKey(cubeAdd(t.coord, d)))).filter(
      (i): i is number => i !== undefined
    )
  );
  const numbered = tiles.flatMap((t, i) => (t.number === undefined ? [] : [i]));

  for (let attempt = 0; attempt < 10_000; attempt++) {
    const conflicts = conflictingTiles(tiles, neighbors);
    if (conflicts.length === 0) return;
    const a = tiles[conflicts[Math.floor(Math.random() * conflicts.length)]];
    const b = tiles[numbered[Math.floor(Math.random() * numbered.length)]];
    [a.number, b.number] = [b.number, a.number];
  }
}

// ── Board generation ──────────────────────────────────────────────────────────

/** Generate a randomised Board from a layout definition. */
export function generateBoard(layout: BoardLayout): Board {
  const terrains = shuffle(layout.terrainDistribution);
  const numbers = shuffle(layout.numberDistribution);
  // There is one robber, however many deserts the layout has.
  const robberIndex = Math.max(0, terrains.indexOf("desert"));
  let numberIndex = 0;

  const tiles: Tile[] = layout.landHexes.map((coord, i) => ({
    coord,
    terrain: terrains[i],
    number: terrains[i] === "desert" ? undefined : numbers[numberIndex++],
    hasRobber: i === robberIndex,
  }));
  separateNumbers(tiles);

  const ports: Port[] = layout.ports.map((def) => {
    const vIds = hexVertexIds(def.hex);
    return {
      vertices: [vIds[def.vertexIndices[0]], vIds[def.vertexIndices[1]]],
      resource: def.resource,
      ratio: def.resource === "generic" ? 3 : 2,
    } satisfies Port;
  });

  return {
    tiles,
    buildings: {},
    roads: {},
    ports,
    landHexes: layout.landHexes,
  };
}

// ── Topology ──────────────────────────────────────────────────────────────────

interface Topology {
  landKeys: Set<string>;
  vertexIds: VertexId[];
  edgeIds: EdgeId[];
  adjacentVertices: Map<VertexId, VertexId[]>;
  adjacentEdges: Map<VertexId, EdgeId[]>;
}

/**
 * A board's graph depends only on its land hexes, which never change during a
 * game, so it is computed once per shape. The key is the shape itself because
 * the engine clones the board on every action.
 */
const topologyCache = new Map<string, Topology>();

function topology(board: Board): Topology {
  const cacheKey = board.landHexes.map(cubeKey).join(";");
  const cached = topologyCache.get(cacheKey);
  if (cached) return cached;

  const vertices = new Map<VertexId, Set<VertexId>>();
  const vertexEdges = new Map<VertexId, Set<EdgeId>>();
  const edges = new Set<EdgeId>();

  for (const hex of board.landHexes) {
    const vIds = hexVertexIds(hex);
    const eIds = hexEdgeIds(hex); // edge i joins vertex i and vertex i+1
    eIds.forEach((eid, i) => {
      const ends = [vIds[i], vIds[(i + 1) % 6]];
      edges.add(eid);
      ends.forEach((v, end) => {
        if (!vertices.has(v)) {
          vertices.set(v, new Set());
          vertexEdges.set(v, new Set());
        }
        vertices.get(v)!.add(ends[1 - end]);
        vertexEdges.get(v)!.add(eid);
      });
    });
  }

  const toArrays = <T>(m: Map<string, Set<T>>) =>
    new Map(Array.from(m, ([k, v]) => [k, Array.from(v)] as const));
  const result: Topology = {
    landKeys: new Set(board.landHexes.map(cubeKey)),
    vertexIds: Array.from(vertices.keys()),
    edgeIds: Array.from(edges),
    adjacentVertices: toArrays(vertices),
    adjacentEdges: toArrays(vertexEdges),
  };
  topologyCache.set(cacheKey, result);
  return result;
}

export function isLandHex(coord: CubeCoord, board: Board): boolean {
  return topology(board).landKeys.has(cubeKey(coord));
}

/** All vertex IDs present on the board. */
export function allBoardVertexIds(board: Board): VertexId[] {
  return topology(board).vertexIds;
}

/** All edge IDs present on the board, including coastal (land-sea) edges. */
export function allBoardEdgeIds(board: Board): EdgeId[] {
  return topology(board).edgeIds;
}

/** Vertex IDs one edge away from a given vertex. */
export function boardAdjacentVertices(vertexId: VertexId, board: Board): VertexId[] {
  return topology(board).adjacentVertices.get(vertexId) ?? [];
}

/** Edge IDs touching a vertex, including coastal (land-sea) edges. */
export function boardAdjacentEdges(vertexId: VertexId, board: Board): EdgeId[] {
  return topology(board).adjacentEdges.get(vertexId) ?? [];
}

// ── Tile helpers ──────────────────────────────────────────────────────────────

/** Tiles adjacent to a vertex (up to 3). */
export function tilesForVertex(vertexId: VertexId, tiles: Tile[]): Tile[] {
  return tiles.filter((tile) => hexVertexIds(tile.coord).includes(vertexId));
}

/** Returns the port at a given vertex, or undefined if none. */
export function portAtVertex(vertexId: VertexId, ports: Port[]): Port | undefined {
  return ports.find((p) => p.vertices.includes(vertexId));
}
