import { describe, it, expect, vi, afterEach } from "vitest";
import {
  STANDARD_LAYOUT,
  allBoardEdgeIds,
  applyAction,
  boardAdjacentEdges,
  canPlaceRoad,
  createGame,
  edgeEndVertices,
  edgeHexKeys,
  hexEdgeIds,
  hexVertexIds,
  isLandHex,
  longestRoad,
  parseCubeKey,
  robberNeighbors,
} from "../index.js";
import type { Action, GameState, Resources } from "../index.js";

const SEATS = [
  { id: "a", name: "A", color: "red" as const },
  { id: "b", name: "B", color: "blue" as const },
  { id: "c", name: "C", color: "green" as const },
];
const CENTER = { q: 0, r: 0, s: 0 };
const none = (): Resources => ({ wood: 0, brick: 0, wheat: 0, ore: 0, sheep: 0 });

/** Player A's turn on an empty board, with empty hands. */
function mainState(turnPhase: GameState["turnPhase"] = "postRoll"): GameState {
  const s = createGame("t", SEATS, STANDARD_LAYOUT);
  s.phase = "main";
  s.turnPhase = turnPhase;
  s.dice = turnPhase === "preRoll" ? null : [2, 3];
  return s;
}

function robberTo(s: GameState, coord = CENTER) {
  for (const t of s.board.tiles) t.hasRobber = t.coord.q === coord.q && t.coord.r === coord.r;
}

function mockDice(d1: number, d2: number) {
  vi.spyOn(Math, "random")
    .mockReturnValueOnce((d1 - 0.5) / 6)
    .mockReturnValueOnce((d2 - 0.5) / 6);
}

afterEach(() => vi.restoreAllMocks());

describe("development cards", () => {
  it("a knight played before rolling still leaves the roll to do", () => {
    let s = mainState("preRoll");
    robberTo(s, { q: 1, r: 0, s: -1 });
    s.players[0].devCards = ["knight"];
    s = applyAction(s, "a", { type: "playKnight" });
    s = applyAction(s, "a", { type: "moveRobber", coord: CENTER });
    expect(s.turnPhase).toBe("preRoll");
    expect(() => applyAction(s, "a", { type: "endTurn" })).toThrow();
    expect(applyAction(s, "a", { type: "rollDice" }).dice).not.toBeNull();
  });

  it("allows one card per turn, and another next turn", () => {
    let s = mainState();
    s.players[0].devCards = ["monopoly", "monopoly"];
    s = applyAction(s, "a", { type: "playMonopoly", resource: "wood" });
    expect(() => applyAction(s, "a", { type: "playMonopoly", resource: "ore" })).toThrow("one");
    s = applyAction(s, "a", { type: "endTurn" });
    expect(s.devCardPlayedThisTurn).toBe(false);
  });

  it("year of plenty cannot overdraw the bank", () => {
    const s = mainState();
    s.players[0].devCards = ["yearOfPlenty"];
    s.bank.ore = 1;
    expect(() =>
      applyAction(s, "a", { type: "playYearOfPlenty", resource1: "ore", resource2: "ore" })
    ).toThrow();
  });

  it("road building is refused with no roads left", () => {
    const s = mainState();
    s.players[0].devCards = ["roadBuilding"];
    s.players[0].remainingRoads = 0;
    expect(() => applyAction(s, "a", { type: "playRoadBuilding" })).toThrow("No roads left");
  });

  it("road building ends early when the second road has nowhere to go", () => {
    let s = mainState();
    const [first] = hexEdgeIds(CENTER);
    // An opponent holds every road touching `first`, so nothing can follow it.
    for (const e of edgeEndVertices(first).flatMap((v) => boardAdjacentEdges(v, s.board))) {
      if (e !== first) s.board.roads[e] = { playerId: "b" };
    }
    s.board.buildings[edgeEndVertices(first)[0]] = { playerId: "a", type: "settlement" };
    s.players[0].devCards = ["roadBuilding"];
    s = applyAction(s, "a", { type: "playRoadBuilding" });
    s = applyAction(s, "a", { type: "buildRoad", edgeId: first });
    expect(s.turnPhase).toBe("postRoll");
  });

  it("buying the winning victory point card wins immediately", () => {
    let s = mainState();
    s.players[0].devCards = Array(9).fill("victoryPoint");
    s.players[0].resources = { ...none(), ore: 1, wheat: 1, sheep: 1 };
    s.devCardDeck = ["victoryPoint"];
    s = applyAction(s, "a", { type: "buyDevCard" });
    expect(s.winnerId).toBe("a");
    expect(s.players[0].publicVP).toBe(10);
  });
});

describe("winning", () => {
  it("only happens on your own turn", () => {
    let s = mainState();
    s.players[1].devCards = Array(10).fill("victoryPoint");
    s = applyAction(s, "a", { type: "cancelTrade" });
    expect(s.phase).toBe("main");
    s = applyAction(s, "a", { type: "endTurn" });
    expect(s.winnerId).toBe("b");
    expect(() => applyAction(s, "b", { type: "rollDice" })).toThrow("over");
  });
});

describe("robber", () => {
  it("can only steal from a neighbour who has cards", () => {
    const s = mainState("stealing");
    robberTo(s);
    const [v0, , v2] = hexVertexIds(CENTER);
    s.board.buildings[v0] = { playerId: "b", type: "settlement" };
    s.board.buildings[v2] = { playerId: "a", type: "settlement" };
    s.players[1].resources.ore = 1;
    s.players[2].resources.ore = 5;
    expect(robberNeighbors(s, "a")).toEqual(["b"]);
    expect(() => applyAction(s, "a", { type: "steal", victimId: "c" })).toThrow();
    expect(applyAction(s, "a", { type: "steal", victimId: "b" }).players[0].resources.ore).toBe(1);
  });

  it("steals a random card, not a random resource type", () => {
    const s = mainState("stealing");
    robberTo(s);
    s.board.buildings[hexVertexIds(CENTER)[0]] = { playerId: "b", type: "settlement" };
    s.players[1].resources = { ...none(), wood: 9, sheep: 1 };
    vi.spyOn(Math, "random").mockReturnValue(0.8); // 9th of 10 cards
    expect(applyAction(s, "a", { type: "steal", victimId: "b" }).players[0].resources.wood).toBe(1);
  });
});

describe("bank shortage", () => {
  function rollOnCenter(claims: Array<[string, "settlement" | "city"]>, bank: number) {
    const s = mainState("preRoll");
    robberTo(s, { q: 2, r: 0, s: -2 });
    for (const t of s.board.tiles) t.number = undefined;
    const tile = s.board.tiles.find((t) => t.coord.q === 0 && t.coord.r === 0)!;
    tile.terrain = "ore";
    tile.number = 5;
    claims.forEach(([playerId, type], i) => {
      s.board.buildings[hexVertexIds(CENTER)[i * 2]] = { playerId, type };
    });
    s.bank.ore = bank;
    mockDice(2, 3);
    return applyAction(s, "a", { type: "rollDice" });
  }

  it("pays nobody when several players are owed more than the bank has", () => {
    const s = rollOnCenter([["a", "city"], ["b", "settlement"]], 2);
    expect(s.players.map((p) => p.resources.ore)).toEqual([0, 0, 0]);
    expect(s.bank.ore).toBe(2);
  });

  it("gives a sole claimant whatever is left", () => {
    const s = rollOnCenter([["a", "city"], ["a", "settlement"]], 2);
    expect(s.players[0].resources.ore).toBe(2);
    expect(s.bank.ore).toBe(0);
  });
});

describe("untrusted payloads", () => {
  const bad = (action: unknown, s = mainState()) =>
    expect(() => applyAction(s, "a", action as Action)).toThrow();

  it("rejects negative, fractional and one-sided trades", () => {
    bad({ type: "offerTrade", give: { wood: -5 }, want: {} });
    bad({ type: "offerTrade", give: { wood: 0.5 }, want: { ore: 1 } });
    const s = mainState();
    s.players[0].resources.wood = 3;
    bad({ type: "offerTrade", give: { wood: 1 }, want: {} }, s);
    bad({ type: "offerTrade", give: { wood: 1 }, want: { wood: 2 } }, s);
    bad({ type: "offerTrade", give: null, want: { ore: 1 } }, s);
  });

  it("rejects unknown resources", () => {
    const s = mainState();
    s.players[0].devCards = ["monopoly"];
    bad({ type: "playMonopoly", resource: "gold" }, s);
    bad({ type: "bankTrade", give: "gold", want: "ore", amount: 4 });
  });

  it("rejects negative discards", () => {
    const s = mainState("discarding");
    s.pendingDiscards = { a: 4 };
    s.players[0].resources = { ...none(), wood: 9 };
    bad({ type: "discard", resources: { wood: 5, ore: -1 } }, s);
  });

  it("accepting a trade you cannot pay for is refused", () => {
    let s = mainState();
    s.players[0].resources.wood = 1;
    s = applyAction(s, "a", { type: "offerTrade", give: { wood: 1 }, want: { ore: 1 } });
    const offerId = s.tradeOffer!.id;
    expect(() => applyAction(s, "b", { type: "respondTrade", offerId, response: "accept" })).toThrow();
  });
});

describe("roads", () => {
  const ring = () => hexEdgeIds(CENTER);
  const give = (s: GameState, playerId: string, edges: string[]) => {
    for (const e of edges) s.board.roads[e] = { playerId };
  };

  it("can run along the coast", () => {
    const s = mainState();
    const coastal = allBoardEdgeIds(s.board).filter((e) =>
      edgeHexKeys(e).some((k) => !isLandHex(parseCubeKey(k), s.board))
    );
    expect(coastal).toHaveLength(30);
    s.board.buildings[edgeEndVertices(coastal[0])[0]] = { playerId: "a", type: "settlement" };
    expect(canPlaceRoad(s, "a", coastal[0])).toBe(true);
  });

  it("a fork counts only its longest branch", () => {
    const s = mainState();
    give(s, "a", boardAdjacentEdges(hexVertexIds(CENTER)[0], s.board));
    expect(Object.keys(s.board.roads)).toHaveLength(3);
    expect(longestRoad(s, "a")).toBe(2);
  });

  it("a loop with a tail counts every road", () => {
    const s = mainState();
    give(s, "a", ring());
    const tail = boardAdjacentEdges(hexVertexIds(CENTER)[0], s.board).find((e) => !ring().includes(e))!;
    give(s, "a", [tail]);
    expect(longestRoad(s, "a")).toBe(7);
  });

  it("an opponent's building cuts a road, and the title is lost", () => {
    let s = mainState();
    give(s, "b", ring().slice(0, 5));
    s.longestRoadPlayerId = "b";
    s.players[1].hasLongestRoad = true;

    const v = hexVertexIds(CENTER)[2]; // joins b's 2nd and 3rd roads
    const approach = boardAdjacentEdges(v, s.board).find((e) => !ring().includes(e))!;
    give(s, "a", [approach]);
    s.players[0].resources = { wood: 1, brick: 1, wheat: 1, sheep: 1, ore: 0 };
    s = applyAction(s, "a", { type: "buildSettlement", vertexId: v });
    expect(longestRoad(s, "b")).toBe(3);
    expect(s.longestRoadPlayerId).toBeNull();
    expect(s.players[1].hasLongestRoad).toBe(false);
  });
});
