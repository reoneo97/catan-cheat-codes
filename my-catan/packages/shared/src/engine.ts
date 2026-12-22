/**
 * Game engine — applies actions to produce the next game state.
 * Pure function: applyAction(state, playerId, action) → GameState
 *
 * Throws a string error message if the action is illegal.
 */

import type {
  Action,
  BoardLayout,
  DevCardType,
  GameState,
  Player,
  PlayerColor,
  ResourceType,
  Resources,
} from "./types.js";
import {
  BANK_PER_RESOURCE,
  BUILDING_COSTS,
  DEV_CARD_COUNTS,
  LARGEST_ARMY_MIN,
  LONGEST_ROAD_MIN,
  MAX_HAND_SIZE_BEFORE_DISCARD,
  RESOURCE_TYPES,
  VP_TO_WIN,
} from "./types.js";
import { generateBoard, tilesForVertex } from "./board.js";
import { cubeKey, hexVertexIds } from "./hex.js";
import {
  calculateVP,
  canPlaceCity,
  canPlaceRoad,
  canPlaceSettlement,
  hasResources,
  longestRoad,
  robberNeighbors,
  totalResources,
  tradeRatioForResource,
  validInitialRoadEdges,
  validInitialSettlementVertices,
  validRoadEdges,
} from "./rules.js";

// ── Helpers ───────────────────────────────────────────────────────────────────

function cloneState(state: GameState): GameState {
  return JSON.parse(JSON.stringify(state)) as GameState;
}

function currentPlayer(state: GameState): Player {
  return state.players[state.currentPlayerIndex];
}

function getPlayer(state: GameState, id: string): Player {
  const p = state.players.find((p) => p.id === id);
  if (!p) throw `Player ${id} not found`;
  return p;
}

function assert(condition: boolean, message: string): asserts condition {
  if (!condition) throw message;
}

function rollDie(): number {
  return Math.floor(Math.random() * 6) + 1;
}

function shuffleDeck(types: DevCardType[]): DevCardType[] {
  const deck = [...types];
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

function buildDevDeck(counts: Record<DevCardType, number>): DevCardType[] {
  const cards = (Object.entries(counts) as [DevCardType, number][]).flatMap(([type, count]) =>
    Array<DevCardType>(count).fill(type)
  );
  return shuffleDeck(cards);
}

/** Actions come from the network, so their fields cannot be trusted to match the types. */
function assertResource(value: unknown): asserts value is ResourceType {
  assert(RESOURCE_TYPES.includes(value as ResourceType), "Unknown resource");
}

/** Validates a resource bundle and returns a clean copy with only known resources. */
function parseBundle(value: unknown): Resources {
  assert(typeof value === "object" && value !== null, "Invalid resources");
  const bundle = {} as Resources;
  for (const r of RESOURCE_TYPES) {
    const n = (value as Partial<Resources>)[r] ?? 0;
    assert(Number.isInteger(n) && n >= 0, "Invalid resource amount");
    bundle[r] = n;
  }
  return bundle;
}

function addResources(resources: Resources, add: Partial<Resources>): void {
  for (const r of RESOURCE_TYPES) {
    resources[r] = (resources[r] ?? 0) + (add[r] ?? 0);
  }
}

function subtractResources(resources: Resources, sub: Partial<Resources>): void {
  for (const r of RESOURCE_TYPES) {
    resources[r] = (resources[r] ?? 0) - (sub[r] ?? 0);
  }
}

function log(state: GameState, message: string): void {
  state.log.push(message);
  if (state.log.length > 200) state.log.shift();
}

function pushSnapshot(state: GameState): void {
  const gained: Record<string, number> = {};
  for (const p of state.players) {
    gained[p.id] = RESOURCE_TYPES.reduce((s, r) => s + (p.stats.resourcesGained[r] ?? 0), 0);
  }
  state.history.snapshots.push({ turn: state.turnNumber, gained });
}

// ── Update longest road / largest army ───────────────────────────────────────

/**
 * Reassess the Longest Road card. The holder keeps it on a tie. If their road
 * was cut below the new maximum, it goes to the sole longest player, or to
 * nobody when several players tie for longest.
 */
function updateLongestRoad(state: GameState): void {
  const lengths = new Map(state.players.map((p) => [p.id, longestRoad(state, p.id)]));
  const max = Math.max(...lengths.values());
  const holderId = state.longestRoadPlayerId;

  let nextId: string | null = null;
  if (max >= LONGEST_ROAD_MIN) {
    const leaders = state.players.filter((p) => lengths.get(p.id) === max);
    if (leaders.some((p) => p.id === holderId)) nextId = holderId;
    else if (leaders.length === 1) nextId = leaders[0].id;
  }
  if (nextId === holderId) return;

  const previous = state.players.find((p) => p.id === holderId);
  const next = state.players.find((p) => p.id === nextId);
  if (previous) previous.hasLongestRoad = false;
  if (next) next.hasLongestRoad = true;
  state.longestRoadPlayerId = nextId;

  if (next) {
    log(state, `${next.name} takes Longest Road${previous ? ` from ${previous.name}` : ""}!`);
  } else {
    log(state, `${previous!.name} loses Longest Road`);
  }
}

function updateLargestArmy(state: GameState, player: Player): void {
  if (player.knightsPlayed < LARGEST_ARMY_MIN) return;

  const currentHolder = state.largestArmyPlayerId;
  if (!currentHolder) {
    state.largestArmyPlayerId = player.id;
    player.hasLargestArmy = true;
    log(state, `${player.name} takes Largest Army!`);
    return;
  }
  if (currentHolder === player.id) return;

  const holder = state.players.find((p) => p.id === currentHolder)!;
  if (player.knightsPlayed > holder.knightsPlayed) {
    holder.hasLargestArmy = false;
    player.hasLargestArmy = true;
    state.largestArmyPlayerId = player.id;
    log(state, `${player.name} takes Largest Army from ${holder.name}!`);
  }
}

/** You can only win on your own turn, so only the current player is checked. */
function checkWinner(state: GameState): void {
  const player = currentPlayer(state);
  if (calculateVP(state, player) >= VP_TO_WIN) {
    state.winnerId = player.id;
    state.phase = "ended";
    log(state, `🏆 ${player.name} wins!`);
  }
}

// ── Resource distribution ─────────────────────────────────────────────────────

function distributeResources(state: GameState, roll: number): void {
  const { board } = state;
  const owed = new Map<ResourceType, Map<Player, number>>();

  for (const tile of board.tiles) {
    if (tile.number !== roll || tile.hasRobber) continue;
    const resource = tile.terrain as ResourceType;
    if (!RESOURCE_TYPES.includes(resource)) continue;

    for (const v of hexVertexIds(tile.coord)) {
      const building = board.buildings[v];
      if (!building) continue;
      const player = getPlayer(state, building.playerId);
      if (!owed.has(resource)) owed.set(resource, new Map());
      const claims = owed.get(resource)!;
      claims.set(player, (claims.get(player) ?? 0) + (building.type === "settlement" ? 1 : 2));
    }
  }

  for (const [resource, claims] of owed) {
    const total = Array.from(claims.values()).reduce((a, b) => a + b, 0);
    const short = total > state.bank[resource];
    // When the bank cannot pay everyone, nobody is paid, unless only one player is owed.
    if (short && claims.size > 1) {
      log(state, `The bank is short of ${resource}, so nobody receives any`);
      continue;
    }
    for (const [player, claim] of claims) {
      const amount = Math.min(claim, state.bank[resource]);
      if (amount === 0) continue;
      player.resources[resource] += amount;
      state.bank[resource] -= amount;
      player.stats.resourcesGained[resource] += amount;
      log(state, `${player.name} receives ${amount}x ${resource}`);
    }
  }
}

// ── Setup phase helpers ───────────────────────────────────────────────────────

function advanceSetup(state: GameState): void {
  const { setupOrder, setupIndex, setupRound } = state;

  if (setupRound === 1) {
    if (setupIndex < setupOrder.length - 1) {
      state.setupIndex++;
    } else {
      // Start second round (reverse order)
      state.setupRound = 2;
      // setupIndex stays at last player
    }
  } else {
    // Round 2: going backwards
    if (setupIndex > 0) {
      state.setupIndex--;
    } else {
      // Setup complete — transition to main game
      state.phase = "main";
      state.turnPhase = "preRoll";
      state.currentPlayerIndex = state.players.findIndex(
        (p) => p.id === setupOrder[0]
      );
      log(state, "Setup complete! Game begins.");
      pushSnapshot(state); // turn 0 baseline
      return;
    }
  }

  state.currentPlayerIndex = state.players.findIndex(
    (p) => p.id === setupOrder[state.setupIndex]
  );
  state.lastSetupSettlementVertex = null;
}

// ── Action handlers ───────────────────────────────────────────────────────────

export function applyAction(
  state: GameState,
  playerId: string,
  action: Action
): GameState {
  const next = cloneState(state);
  applyActionMut(next, playerId, action);
  if (next.phase === "main") checkWinner(next);
  syncPublicVP(next);
  return next;
}

/**
 * Recomputes publicVP for every player: buildings + special cards. VP dev cards
 * stay hidden until the game ends.
 */
function syncPublicVP(state: GameState): void {
  for (const player of state.players) {
    const total = calculateVP(state, player);
    const hidden = [...player.devCards, ...player.devCardsBoughtThisTurn].filter(
      (c) => c === "victoryPoint"
    ).length;
    player.publicVP = state.phase === "ended" ? total : total - hidden;
  }
}

/** The phase to return to after a card or the robber resolves; the roll may still be due. */
function resumeTurn(state: GameState): void {
  state.turnPhase = state.dice ? "postRoll" : "preRoll";
}

function assertCanPlayDevCard(state: GameState, player: Player, card: DevCardType): void {
  assert(
    state.turnPhase === "preRoll" || state.turnPhase === "postRoll",
    "Cannot play a development card now"
  );
  assert(!state.devCardPlayedThisTurn, "Only one development card per turn");
  assert(player.devCards.includes(card), "You don't have that card");
}

function consumeDevCard(state: GameState, player: Player, card: DevCardType): void {
  player.devCards.splice(player.devCards.indexOf(card), 1);
  player.devCardsPlayed.push(card);
  state.devCardPlayedThisTurn = true;
}

function applyActionMut(state: GameState, playerId: string, action: Action): void {
  const cp = currentPlayer(state);

  assert(state.phase !== "ended", "The game is over");

  // ── Dev-only cheat actions (GameRoom only allows them in the devtest room) ─
  if (action.type === "devGrant") {
    assertResource(action.resource);
    const granter = state.players.find((p) => p.id === playerId);
    if (granter) granter.resources[action.resource] = (granter.resources[action.resource] ?? 0) + 1;
    return;
  }

  // ── Setup phase ────────────────────────────────────────────────────────────
  if (state.phase === "setup") {
    if (action.type === "placeInitialSettlement") {
      assert(cp.id === playerId, "Not your turn");
      assert(state.lastSetupSettlementVertex === null, "Already placed settlement this turn");

      const valid = validInitialSettlementVertices(state);
      assert(valid.includes(action.vertexId), "Invalid settlement location");
      assert(cp.remainingSettlements > 0, "No settlements left");

      state.board.buildings[action.vertexId] = { playerId, type: "settlement" };
      cp.remainingSettlements--;
      state.lastSetupSettlementVertex = action.vertexId;
      log(state, `${cp.name} places a settlement`);

      // Round 2: collect resources from adjacent tiles
      if (state.setupRound === 2) {
        const adjacentTiles = tilesForVertex(action.vertexId, state.board.tiles);
        for (const tile of adjacentTiles) {
          const resource = tile.terrain as ResourceType;
          if (RESOURCE_TYPES.includes(resource) && state.bank[resource] > 0) {
            cp.resources[resource]++;
            state.bank[resource]--;
            cp.stats.resourcesGained[resource]++;
            log(state, `${cp.name} receives 1x ${resource} (setup)`);
          }
        }
      }
      return;
    }

    if (action.type === "placeInitialRoad") {
      assert(cp.id === playerId, "Not your turn");
      assert(state.lastSetupSettlementVertex !== null, "Place settlement first");

      const validEdges = validInitialRoadEdges(state, state.lastSetupSettlementVertex!);
      assert(validEdges.includes(action.edgeId), "Invalid road location");
      assert(cp.remainingRoads > 0, "No roads left");

      state.board.roads[action.edgeId] = { playerId };
      cp.remainingRoads--;
      log(state, `${cp.name} places a road`);

      advanceSetup(state);
      return;
    }

    throw "Invalid action during setup";
  }

  // ── Main phase ─────────────────────────────────────────────────────────────

  // Discard action (any player with >7 cards after a 7)
  if (action.type === "discard") {
    assert(state.turnPhase === "discarding", "Not a discarding phase");
    const player = getPlayer(state, playerId);
    const required = state.pendingDiscards[playerId];
    assert(required !== undefined, "You don't need to discard");

    const discarded = parseBundle(action.resources);
    const discardCount = totalResources(discarded);
    assert(discardCount === required, `Must discard exactly ${required} cards`);
    assert(hasResources(player, discarded), "Not enough resources to discard");

    subtractResources(player.resources, discarded);
    addResources(state.bank, discarded);
    delete state.pendingDiscards[playerId];
    log(state, `${player.name} discards ${discardCount} card(s)`);

    if (Object.keys(state.pendingDiscards).length === 0) {
      state.turnPhase = "movingRobber";
    }
    return;
  }

  // Respond to a trade offer (any non-current player can accept/reject)
  if (action.type === "respondTrade") {
    assert(state.tradeOffer !== null, "No active trade offer");
    assert(state.tradeOffer!.id === action.offerId, "Trade offer ID mismatch");
    assert(playerId in state.tradeOffer!.responses, "Not a trade target");
    assert(action.response === "accept" || action.response === "reject", "Invalid response");
    if (action.response === "accept") {
      assert(
        hasResources(getPlayer(state, playerId), state.tradeOffer!.want),
        "Not enough resources to accept"
      );
    }
    state.tradeOffer!.responses[playerId] = action.response;
    return;
  }

  // All remaining actions require it to be your turn
  assert(cp.id === playerId, "Not your turn");

  switch (action.type) {
    case "rollDice": {
      assert(state.turnPhase === "preRoll", "Already rolled");
      const d1 = rollDie();
      const d2 = rollDie();
      state.dice = [d1, d2];
      const roll = d1 + d2;
      log(state, `${cp.name} rolls ${d1} + ${d2} = ${roll}`);

      if (roll === 7) {
        // Discard phase
        const pending: Record<string, number> = {};
        for (const p of state.players) {
          const total = totalResources(p.resources);
          if (total > MAX_HAND_SIZE_BEFORE_DISCARD) {
            pending[p.id] = Math.floor(total / 2);
          }
        }

        if (Object.keys(pending).length > 0) {
          state.pendingDiscards = pending;
          state.turnPhase = "discarding";
        } else {
          state.turnPhase = "movingRobber";
        }
      } else {
        distributeResources(state, roll);
        resumeTurn(state);
      }
      break;
    }

    case "moveRobber": {
      assert(
        state.turnPhase === "movingRobber",
        "Cannot move robber now"
      );
      const newKey = cubeKey(action.coord);
      const isLand = state.board.landHexes.some((c) => cubeKey(c) === newKey);
      assert(isLand, "Robber must be placed on a land tile");

      const currentRobberTile = state.board.tiles.find((t) => t.hasRobber);
      assert(
        !currentRobberTile || cubeKey(currentRobberTile.coord) !== newKey,
        "Robber must move to a different tile"
      );

      const target = state.board.tiles.find((t) => cubeKey(t.coord) === newKey);
      assert(target !== undefined, "Tile not found");
      if (currentRobberTile) currentRobberTile.hasRobber = false;
      target.hasRobber = true;
      log(state, `${cp.name} moves the robber`);

      const victims = robberNeighbors(state, playerId)
        .map((id) => getPlayer(state, id))
        .filter((p) => totalResources(p.resources) > 0);
      if (victims.length > 1) {
        state.turnPhase = "stealing";
      } else {
        if (victims.length === 1) stealFrom(state, cp, victims[0]);
        resumeTurn(state);
      }
      break;
    }

    case "steal": {
      assert(state.turnPhase === "stealing", "Cannot steal now");
      assert(
        robberNeighbors(state, playerId).includes(action.victimId),
        "That player is not next to the robber"
      );
      const victim = getPlayer(state, action.victimId);
      assert(totalResources(victim.resources) > 0, "That player has no cards");
      stealFrom(state, cp, victim);
      resumeTurn(state);
      break;
    }

    case "buildSettlement": {
      assert(state.turnPhase === "postRoll", "Roll first");
      assert(canPlaceSettlement(state, playerId, action.vertexId), "Invalid location");
      assert(hasResources(cp, BUILDING_COSTS.settlement), "Not enough resources");
      assert(cp.remainingSettlements > 0, "No settlements left");

      subtractResources(cp.resources, BUILDING_COSTS.settlement);
      addResources(state.bank, BUILDING_COSTS.settlement);
      addResources(cp.stats.resourcesSpent, BUILDING_COSTS.settlement);
      state.board.buildings[action.vertexId] = { playerId, type: "settlement" };
      cp.remainingSettlements--;
      state.history.buildEvents.push({ turn: state.turnNumber, playerId, building: "settlement" });
      log(state, `${cp.name} builds a settlement`);
      updateLongestRoad(state);
      break;
    }

    case "buildCity": {
      assert(state.turnPhase === "postRoll", "Roll first");
      assert(canPlaceCity(state, playerId, action.vertexId), "Invalid location");
      assert(hasResources(cp, BUILDING_COSTS.city), "Not enough resources");
      assert(cp.remainingCities > 0, "No cities left");

      subtractResources(cp.resources, BUILDING_COSTS.city);
      addResources(state.bank, BUILDING_COSTS.city);
      addResources(cp.stats.resourcesSpent, BUILDING_COSTS.city);
      state.board.buildings[action.vertexId] = { playerId, type: "city" };
      cp.remainingCities--;
      cp.remainingSettlements++;
      state.history.buildEvents.push({ turn: state.turnNumber, playerId, building: "city" });
      log(state, `${cp.name} builds a city`);
      break;
    }

    case "buildRoad": {
      const isRoadBuilding = state.turnPhase === "roadBuilding";
      assert(
        state.turnPhase === "postRoll" || isRoadBuilding,
        "Roll first"
      );
      assert(canPlaceRoad(state, playerId, action.edgeId), "Invalid road location");
      assert(cp.remainingRoads > 0, "No roads left");

      if (!isRoadBuilding) {
        assert(hasResources(cp, BUILDING_COSTS.road), "Not enough resources");
        subtractResources(cp.resources, BUILDING_COSTS.road);
        addResources(state.bank, BUILDING_COSTS.road);
        addResources(cp.stats.resourcesSpent, BUILDING_COSTS.road);
      }

      state.board.roads[action.edgeId] = { playerId };
      cp.remainingRoads--;
      log(state, `${cp.name} builds a road`);
      updateLongestRoad(state);

      if (isRoadBuilding) {
        state.roadBuildingRoadsLeft--;
        // The second road is forfeited if there is nowhere left to put it.
        if (state.roadBuildingRoadsLeft === 0 || validRoadEdges(state, playerId).length === 0) {
          state.roadBuildingRoadsLeft = 0;
          resumeTurn(state);
        }
      }
      break;
    }

    case "buyDevCard": {
      assert(state.turnPhase === "postRoll", "Roll first");
      assert(hasResources(cp, BUILDING_COSTS.devCard), "Not enough resources");
      assert(state.devCardDeck.length > 0, "Dev card deck is empty");

      subtractResources(cp.resources, BUILDING_COSTS.devCard);
      addResources(state.bank, BUILDING_COSTS.devCard);
      addResources(cp.stats.resourcesSpent, BUILDING_COSTS.devCard);
      cp.stats.devCardsDrawn++;
      const card = state.devCardDeck.pop()!;
      cp.devCardsBoughtThisTurn.push(card);
      log(state, `${cp.name} buys a development card`);
      break;
    }

    case "playKnight": {
      assertCanPlayDevCard(state, cp, "knight");
      consumeDevCard(state, cp, "knight");
      cp.knightsPlayed++;
      log(state, `${cp.name} plays a Knight`);
      updateLargestArmy(state, cp);
      state.turnPhase = "movingRobber";
      break;
    }

    case "playRoadBuilding": {
      assertCanPlayDevCard(state, cp, "roadBuilding");
      assert(cp.remainingRoads > 0, "No roads left");
      assert(validRoadEdges(state, playerId).length > 0, "Nowhere to place a road");
      consumeDevCard(state, cp, "roadBuilding");
      state.roadBuildingRoadsLeft = Math.min(2, cp.remainingRoads);
      state.turnPhase = "roadBuilding";
      log(state, `${cp.name} plays Road Building`);
      break;
    }

    case "playYearOfPlenty": {
      assertCanPlayDevCard(state, cp, "yearOfPlenty");
      const picks = [action.resource1, action.resource2];
      for (const r of picks) {
        assertResource(r);
        const wanted = picks.filter((p) => p === r).length;
        assert(state.bank[r] >= wanted, `The bank doesn't have ${wanted} ${r}`);
      }
      consumeDevCard(state, cp, "yearOfPlenty");
      for (const r of picks) {
        cp.resources[r]++;
        state.bank[r]--;
      }
      log(state, `${cp.name} plays Year of Plenty (${picks.join(", ")})`);
      break;
    }

    case "playMonopoly": {
      assertCanPlayDevCard(state, cp, "monopoly");
      assertResource(action.resource);
      consumeDevCard(state, cp, "monopoly");
      let total = 0;
      for (const p of state.players) {
        if (p.id === playerId) continue;
        total += p.resources[action.resource];
        p.resources[action.resource] = 0;
      }
      cp.resources[action.resource] += total;
      log(state, `${cp.name} plays Monopoly on ${action.resource} (+${total})`);
      break;
    }

    case "bankTrade": {
      assert(state.turnPhase === "postRoll", "Roll first");
      assertResource(action.give);
      assertResource(action.want);
      assert(action.give !== action.want, "Pick two different resources");
      const ratio = tradeRatioForResource(state, playerId, action.give);
      assert(action.amount === ratio, `Trade ratio for ${action.give} is ${ratio}:1`);
      assert(cp.resources[action.give] >= ratio, "Not enough resources");
      assert(state.bank[action.want] > 0, `Bank has no ${action.want}`);
      cp.resources[action.give] -= ratio;
      state.bank[action.give] += ratio;
      cp.resources[action.want]++;
      state.bank[action.want]--;
      log(state, `${cp.name} trades ${ratio}x ${action.give} → 1x ${action.want}`);
      break;
    }

    case "offerTrade": {
      assert(state.turnPhase === "postRoll", "Roll first");
      const give = parseBundle(action.give);
      const want = parseBundle(action.want);
      assert(
        totalResources(give) > 0 && totalResources(want) > 0,
        "Both sides of a trade need at least one card"
      );
      assert(
        RESOURCE_TYPES.every((r) => give[r] === 0 || want[r] === 0),
        "Cannot trade a resource for itself"
      );
      assert(hasResources(cp, give), "Not enough resources to offer");
      const responses: Record<string, "accept" | "reject" | null> = {};
      for (const p of state.players) {
        if (p.id !== playerId) responses[p.id] = null;
      }
      state.tradeOffer = {
        id: `trade-${Date.now()}`,
        fromPlayerId: playerId,
        give,
        want,
        responses,
      };
      log(state, `${cp.name} offers a trade`);
      break;
    }

    case "acceptTrade": {
      assert(state.turnPhase === "postRoll", "Cannot trade now");
      assert(state.tradeOffer !== null, "No active trade");
      const offer = state.tradeOffer!;
      const partner = getPlayer(state, action.partnerId);
      assert(offer.responses[action.partnerId] === "accept", "Partner did not accept");
      assert(hasResources(cp, offer.give), "Not enough resources");
      assert(hasResources(partner, offer.want), "Partner doesn't have resources");

      subtractResources(cp.resources, offer.give);
      addResources(cp.resources, offer.want);
      subtractResources(partner.resources, offer.want);
      addResources(partner.resources, offer.give);
      state.tradeOffer = null;
      log(state, `${cp.name} trades with ${partner.name}`);
      break;
    }

    case "cancelTrade": {
      state.tradeOffer = null;
      break;
    }

    case "endTurn": {
      assert(state.turnPhase === "postRoll", "Roll first");
      state.tradeOffer = null;

      // Move newly bought dev cards to hand
      cp.devCards.push(...cp.devCardsBoughtThisTurn);
      cp.devCardsBoughtThisTurn = [];

      pushSnapshot(state); // snapshot at current turnNumber before advancing
      state.turnNumber++;

      state.dice = null;
      state.devCardPlayedThisTurn = false;
      state.currentPlayerIndex = (state.currentPlayerIndex + 1) % state.players.length;
      state.turnPhase = "preRoll";
      const next = currentPlayer(state);
      log(state, `${next.name}'s turn`);
      break;
    }

    default:
      throw `Unknown action type`;
  }
}

// ── Steal helper ──────────────────────────────────────────────────────────────

function stealFrom(state: GameState, thief: Player, victim: Player): void {
  // Drawn from the hand, so each card is equally likely, not each resource type.
  const hand = RESOURCE_TYPES.flatMap((r) => Array<ResourceType>(victim.resources[r]).fill(r));
  if (hand.length === 0) return;
  const resource = hand[Math.floor(Math.random() * hand.length)];
  victim.resources[resource]--;
  thief.resources[resource]++;
  thief.stats.stolenByMe++;
  victim.stats.stolenFromMe++;
  log(state, `${thief.name} steals 1 resource from ${victim.name}`);
}

// ── Initial game state ────────────────────────────────────────────────────────

export function createGame(
  gameId: string,
  players: Array<{ id: string; name: string; color: PlayerColor }>,
  layout: BoardLayout
): GameState {
  const emptyResources = (): Resources =>
    ({ wood: 0, brick: 0, wheat: 0, ore: 0, sheep: 0 });

  const emptyStats = () => ({
    resourcesGained: emptyResources(),
    resourcesSpent: emptyResources(),
    stolenFromMe: 0,
    stolenByMe: 0,
    devCardsDrawn: 0,
  });

  const gamePlayers: Player[] = players.map((p) => ({
    ...p,
    resources: emptyResources(),
    stats: emptyStats(),
    devCards: [],
    devCardsPlayed: [],
    devCardsBoughtThisTurn: [],
    remainingSettlements: 5,
    remainingCities: 4,
    remainingRoads: 15,
    knightsPlayed: 0,
    hasLargestArmy: false,
    hasLongestRoad: false,
    publicVP: 0,
    connected: true,
  }));

  const bankSize = layout.bankPerResource ?? BANK_PER_RESOURCE;
  const setupOrder = gamePlayers.map((p) => p.id);

  return {
    id: gameId,
    layoutId: layout.id,
    phase: "setup",
    turnPhase: "preRoll",
    players: gamePlayers,
    currentPlayerIndex: 0,
    board: generateBoard(layout),
    dice: null,
    bank: { wood: bankSize, brick: bankSize, wheat: bankSize, ore: bankSize, sheep: bankSize },
    devCardDeck: buildDevDeck(layout.devCardCounts ?? DEV_CARD_COUNTS),
    largestArmyPlayerId: null,
    longestRoadPlayerId: null,
    tradeOffer: null,
    pendingDiscards: {},
    roadBuildingRoadsLeft: 0,
    devCardPlayedThisTurn: false,
    winnerId: null,
    log: ["Game started!"],
    setupOrder,
    setupIndex: 0,
    setupRound: 1,
    lastSetupSettlementVertex: null,
    turnNumber: 0,
    history: { snapshots: [], buildEvents: [] },
  };
}
