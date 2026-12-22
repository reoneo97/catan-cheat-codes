import { describe, it, expect } from "vitest";
import {
  LAYOUTS,
  RESOURCE_TYPES,
  allBoardVertexIds,
  applyAction,
  autoAction,
  calculateVP,
  canPlaceCity,
  canPlaceSettlement,
  createGame,
  hasResources,
  tradeRatioForResource,
  validRoadEdges,
  BUILDING_COSTS,
} from "../index.js";
import type { Action, GameState } from "../index.js";

const rand = <T,>(xs: readonly T[]): T => xs[Math.floor(Math.random() * xs.length)];

/** Every kind of optional move that looks playable; the engine has the final say. */
function optionalMoves(s: GameState, id: string): Action[] {
  const me = s.players.find((p) => p.id === id)!;
  const r = () => rand(RESOURCE_TYPES);
  const moves: Action[] = [];
  if (!s.devCardPlayedThisTurn) {
    if (me.devCards.includes("knight")) moves.push({ type: "playKnight" });
    if (me.devCards.includes("roadBuilding")) moves.push({ type: "playRoadBuilding" });
    if (me.devCards.includes("monopoly")) moves.push({ type: "playMonopoly", resource: r() });
    if (me.devCards.includes("yearOfPlenty"))
      moves.push({ type: "playYearOfPlenty", resource1: r(), resource2: r() });
  }
  if (s.turnPhase !== "postRoll") return moves;

  const vertices = allBoardVertexIds(s.board);
  const cities = vertices.filter((v) => canPlaceCity(s, id, v));
  const settlements = vertices.filter((v) => canPlaceSettlement(s, id, v));
  const roads = validRoadEdges(s, id);
  if (cities.length && hasResources(me, BUILDING_COSTS.city))
    moves.push({ type: "buildCity", vertexId: rand(cities) });
  if (settlements.length && hasResources(me, BUILDING_COSTS.settlement))
    moves.push({ type: "buildSettlement", vertexId: rand(settlements) });
  if (roads.length && !settlements.length && hasResources(me, BUILDING_COSTS.road))
    moves.push({ type: "buildRoad", edgeId: rand(roads) });
  if (hasResources(me, BUILDING_COSTS.devCard)) moves.push({ type: "buyDevCard" });
  for (const give of RESOURCE_TYPES) {
    const amount = tradeRatioForResource(s, id, give);
    if (me.resources[give] >= amount) moves.push({ type: "bankTrade", give, want: r(), amount });
  }
  return moves;
}

function checkInvariants(s: GameState, bankSize: number, deckSize: number) {
  for (const r of RESOURCE_TYPES) {
    const amounts = [s.bank[r], ...s.players.map((p) => p.resources[r])];
    expect(Math.min(...amounts)).toBeGreaterThanOrEqual(0);
    expect(amounts.reduce((a, b) => a + b)).toBe(bankSize);
  }
  const cards = s.players.flatMap((p) => [...p.devCards, ...p.devCardsPlayed, ...p.devCardsBoughtThisTurn]);
  expect(cards.length + s.devCardDeck.length).toBe(deckSize);
  expect(s.board.tiles.filter((t) => t.hasRobber)).toHaveLength(1);
  expect(s.players.filter((p) => p.hasLongestRoad).map((p) => p.id)).toEqual(
    s.longestRoadPlayerId ? [s.longestRoadPlayerId] : []
  );
  for (const p of s.players) {
    const mine = Object.values(s.board.buildings).filter((b) => b.playerId === p.id);
    expect(mine.filter((b) => b.type === "settlement").length + p.remainingSettlements).toBe(5);
    expect(mine.filter((b) => b.type === "city").length + p.remainingCities).toBe(4);
  }
}

describe.each([
  [LAYOUTS.standard, 4, 19, 25],
  [LAYOUTS.largemap, 6, 24, 34],
] as const)("random full games: $label", (layout, playerCount, bankSize, deckSize) => {
  it("keep every invariant and reach a winner", () => {
    const colors = ["red", "blue", "green", "orange", "purple", "pink"] as const;
    for (let game = 0; game < 3; game++) {
      let s = createGame(
        "fuzz",
        colors.slice(0, playerCount).map((color, i) => ({ id: `p${i}`, name: `P${i}`, color })),
        layout
      );
      for (let step = 0; step < 5_000 && s.phase !== "ended"; step++) {
        const current = s.players[s.currentPlayerIndex].id;
        const canAct = s.phase === "main" && (s.turnPhase === "postRoll" || s.turnPhase === "preRoll");
        const moves = canAct ? optionalMoves(s, current) : [];
        if (moves.length > 0 && Math.random() < 0.85) {
          try {
            s = applyAction(s, current, rand(moves));
          } catch (e) {
            expect(typeof e, String(e)).toBe("string"); // a rule rejection, not a crash
            continue;
          }
        } else {
          const owed = s.players.map((p) => [p.id, autoAction(s, p.id)] as const).filter(([, a]) => a);
          expect(owed.length).toBeGreaterThan(0); // the game is never stuck
          s = applyAction(s, owed[0][0], owed[0][1]!);
        }
        checkInvariants(s, bankSize, deckSize);
      }
      expect(s.phase).toBe("ended");
      expect(calculateVP(s, s.players.find((p) => p.id === s.winnerId)!)).toBeGreaterThanOrEqual(10);
    }
  }, 60_000);
});
