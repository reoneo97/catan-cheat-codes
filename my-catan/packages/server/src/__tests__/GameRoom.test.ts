import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { Server, Socket } from "socket.io";
import type { ClientGameState } from "@hexlands/shared";
import { GameRoom, RECONNECT_GRACE_MS } from "../GameRoom.js";

// ── Minimal Socket.io mocks ────────────────────────────────────────────────────

function makeIo() {
  const emit = vi.fn();
  const to = vi.fn(() => ({ emit }));
  return { io: { to } as unknown as Server, emit, to };
}

function makeSocket(id: string): Socket {
  return { id, join: vi.fn(), emit: vi.fn() } as unknown as Socket;
}

// ── Tests ──────────────────────────────────────────────────────────────────────

describe("GameRoom — lobby (before game starts)", () => {
  it("addPlayer assigns a color and tracks the player", () => {
    const { io } = makeIo();
    const room = new GameRoom("r1", io);
    const result = room.addPlayer(makeSocket("s1"), "Alice", "p1");
    expect(result).not.toBe("string");
    if (typeof result === "string") return;
    expect(result.player.color).toBeDefined();
    expect(result.player.name).toBe("Alice");
    expect(result.reconnected).toBe(false);
    expect(room.playerCount).toBe(1);
  });

  it("addPlayer deduplicates the same playerId (e.g. StrictMode double-mount)", () => {
    const { io } = makeIo();
    const room = new GameRoom("r1", io);
    room.addPlayer(makeSocket("s1"), "Alice", "p1");
    room.addPlayer(makeSocket("s2"), "Alice", "p1"); // same id, new socket
    expect(room.playerCount).toBe(1);
  });

  it("addPlayer updates socketId on re-join before game starts", () => {
    const { io } = makeIo();
    const room = new GameRoom("r1", io);
    room.addPlayer(makeSocket("s1"), "Alice", "p1");
    const result = room.addPlayer(makeSocket("s2"), "Alice", "p1");
    expect(typeof result).not.toBe("string");
    if (typeof result === "string") return;
    expect(result.reconnected).toBe(false);
  });

  it("returns an error string when room is full", () => {
    const { io } = makeIo();
    const room = new GameRoom("r1", io);
    room.addPlayer(makeSocket("s1"), "P1", "p1");
    room.addPlayer(makeSocket("s2"), "P2", "p2");
    room.addPlayer(makeSocket("s3"), "P3", "p3");
    room.addPlayer(makeSocket("s4"), "P4", "p4");
    const result = room.addPlayer(makeSocket("s5"), "P5", "p5");
    expect(typeof result).toBe("string");
    expect(result).toMatch(/full/i);
  });

  it("removePlayer before game starts removes from list", () => {
    const { io } = makeIo();
    const room = new GameRoom("r1", io);
    room.addPlayer(makeSocket("s1"), "Alice", "p1");
    room.addPlayer(makeSocket("s2"), "Bob", "p2");
    room.removePlayer("s1");
    expect(room.playerCount).toBe(1);
  });

  it("assigns different colors to different players", () => {
    const { io } = makeIo();
    const room = new GameRoom("r1", io);
    room.addPlayer(makeSocket("s1"), "P1", "p1");
    room.addPlayer(makeSocket("s2"), "P2", "p2");
    const players = room.getRoomPlayers();
    expect(players[0].color).not.toBe(players[1].color);
  });
});

describe("GameRoom — startGame", () => {
  it("fails with fewer than 2 players", () => {
    const { io } = makeIo();
    const room = new GameRoom("r1", io);
    room.addPlayer(makeSocket("s1"), "Alice", "p1");
    const err = room.startGame("s1");
    expect(err).toMatch(/2 players/i);
  });

  it("fails if requester is not in the room", () => {
    const { io } = makeIo();
    const room = new GameRoom("r1", io);
    room.addPlayer(makeSocket("s1"), "Alice", "p1");
    room.addPlayer(makeSocket("s2"), "Bob", "p2");
    const err = room.startGame("unknown-socket");
    expect(err).toMatch(/not in room/i);
  });

  it("succeeds with 2 players and sets hasStarted", () => {
    const { io } = makeIo();
    const room = new GameRoom("r1", io);
    room.addPlayer(makeSocket("s1"), "Alice", "p1");
    room.addPlayer(makeSocket("s2"), "Bob", "p2");
    const err = room.startGame("s1");
    expect(err).toBeNull();
    expect(room.hasStarted).toBe(true);
  });

  it("cannot start twice", () => {
    const { io } = makeIo();
    const room = new GameRoom("r1", io);
    room.addPlayer(makeSocket("s1"), "Alice", "p1");
    room.addPlayer(makeSocket("s2"), "Bob", "p2");
    room.startGame("s1");
    const err = room.startGame("s1");
    expect(err).toMatch(/already started/i);
  });
});

describe("GameRoom — in-game player management", () => {
  function startedRoom() {
    const { io, emit, to } = makeIo();
    const room = new GameRoom("r1", io);
    room.addPlayer(makeSocket("s1"), "Alice", "p1");
    room.addPlayer(makeSocket("s2"), "Bob", "p2");
    room.startGame("s1");
    return { room, emit, to };
  }

  it("unknown player cannot join after game starts", () => {
    const { room } = startedRoom();
    const result = room.addPlayer(makeSocket("s99"), "Charlie", "p99");
    expect(typeof result).toBe("string");
    expect(result).toMatch(/already started/i);
  });

  it("known player can reconnect after game starts", () => {
    const { room } = startedRoom();
    const result = room.addPlayer(makeSocket("s1-new"), "Alice", "p1");
    expect(typeof result).not.toBe("string");
    if (typeof result === "string") return;
    expect(result.reconnected).toBe(true);
  });

  it("removePlayer of unknown socket is a no-op", () => {
    const { room } = startedRoom();
    expect(() => room.removePlayer("does-not-exist")).not.toThrow();
  });
});

describe("GameRoom — restartGame", () => {
  it("fails if game not started", () => {
    const { io } = makeIo();
    const room = new GameRoom("r1", io);
    room.addPlayer(makeSocket("s1"), "Alice", "p1");
    const err = room.restartGame("s1");
    expect(err).toMatch(/not started/i);
  });

  it("resets game state on restart", () => {
    const { io } = makeIo();
    const room = new GameRoom("r1", io);
    room.addPlayer(makeSocket("s1"), "Alice", "p1");
    room.addPlayer(makeSocket("s2"), "Bob", "p2");
    room.startGame("s1");
    const err = room.restartGame("s1");
    expect(err).toBeNull();
    expect(room.hasStarted).toBe(true); // still started (new game)
  });
});

describe("GameRoom — handleAction", () => {
  it("returns error if game not started", () => {
    const { io } = makeIo();
    const room = new GameRoom("r1", io);
    const err = room.handleAction("s1", { type: "rollDice" });
    expect(err).toMatch(/not started/i);
  });

  it("returns error if socket not in room", () => {
    const { io } = makeIo();
    const room = new GameRoom("r1", io);
    room.addPlayer(makeSocket("s1"), "Alice", "p1");
    room.addPlayer(makeSocket("s2"), "Bob", "p2");
    room.startGame("s1");
    const err = room.handleAction("unknown", { type: "rollDice" });
    expect(err).toMatch(/not in room/i);
  });
});

describe("GameRoom — disconnects", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  /** Starts a game and records the latest state each socket was sent. */
  function game(playerCount: number) {
    const views = new Map<string, ClientGameState>();
    const io = {
      to: (socketId: string) => ({
        emit: (event: string, data: ClientGameState) => {
          if (event === "gameState") views.set(socketId, data);
        },
      }),
    } as unknown as Server;
    const room = new GameRoom("r1", io);
    for (let i = 1; i <= playerCount; i++) room.addPlayer(makeSocket(`s${i}`), `P${i}`, `p${i}`);
    room.startGame("s1");
    return { room, view: (socketId: string) => views.get(socketId)! };
  }

  it("a page refresh does not hand the win to the opponent", () => {
    const { room, view } = game(2);
    room.removePlayer("s1");
    expect(view("s2").phase).toBe("setup");
    vi.advanceTimersByTime(RECONNECT_GRACE_MS - 1);
    room.addPlayer(makeSocket("s1b"), "P1", "p1");
    vi.advanceTimersByTime(RECONNECT_GRACE_MS * 2);
    expect(view("s2").phase).toBe("setup");
    expect(view("s2").players.every((p) => p.connected)).toBe(true);
  });

  it("the last player wins once the others' grace period runs out", () => {
    const { room, view } = game(2);
    room.removePlayer("s1");
    vi.advanceTimersByTime(RECONNECT_GRACE_MS);
    expect(view("s2").phase).toBe("ended");
    expect(view("s2").winnerId).toBe("p2");
  });

  it("leaving on purpose forfeits at once", () => {
    const { room, view } = game(2);
    room.removePlayer("s1", true);
    expect(view("s2").winnerId).toBe("p2");
  });

  it("nobody wins when everyone disconnects, and the game can resume", () => {
    const { room, view } = game(2);
    room.removePlayer("s1");
    room.removePlayer("s2");
    vi.advanceTimersByTime(RECONNECT_GRACE_MS * 5);
    room.addPlayer(makeSocket("s2b"), "P2", "p2");
    expect(view("s2b").phase).toBe("setup");
    room.addPlayer(makeSocket("s1b"), "P1", "p1");
    vi.advanceTimersByTime(RECONNECT_GRACE_MS * 5);
    expect(view("s1b").phase).toBe("setup");
  });

  it("a larger game carries on past a player who left", () => {
    const { room, view } = game(3);
    room.removePlayer("s1", true); // it was their turn
    const s = view("s2");
    expect(s.phase).toBe("setup");
    expect(s.players[s.currentPlayerIndex].id).toBe("p2");
    expect(Object.keys(s.board.roads)).toHaveLength(1);
  });

  it("a restart drops players who left, and needs two who stayed", () => {
    const three = game(3);
    three.room.removePlayer("s1", true);
    expect(three.room.restartGame("s2")).toBeNull();
    expect(three.view("s2").players.map((p) => p.id)).toEqual(["p2", "p3"]);

    const two = game(2);
    two.room.removePlayer("s1", true);
    expect(two.room.restartGame("s2")).toMatch(/2 players/);
  });
});

describe("GameRoom — hidden information", () => {
  it("never sends the deck or opponents' hands", () => {
    const { io, emit } = makeIo();
    const room = new GameRoom("devtest", io);
    room.addPlayer(makeSocket("s1"), "Alice", "p1");
    room.addPlayer(makeSocket("s2"), "Bob", "p2");
    room.startGame("s1");
    room.handleAction("s1", { type: "devGrant", resource: "ore" });

    const views = emit.mock.calls.map((c) => c[1] as ClientGameState);
    const mine = views.filter((v) => v.myPlayerId === "p1").pop()!;
    const theirs = views.filter((v) => v.myPlayerId === "p2").pop()!;
    expect(mine).not.toHaveProperty("devCardDeck");
    expect(mine.devCardDeckSize).toBe(25);
    expect(mine.players[0].resources.ore).toBe(1);
    expect(theirs.players[0].resources.ore).toBe(0);
    expect(theirs.players[0].resourceCount).toBe(1);
  });

  it("only grants free resources in the devtest room", () => {
    const { io } = makeIo();
    const room = new GameRoom("r1", io);
    room.addPlayer(makeSocket("s1"), "Alice", "p1");
    room.addPlayer(makeSocket("s2"), "Bob", "p2");
    room.startGame("s1");
    expect(room.handleAction("s1", { type: "devGrant", resource: "ore" })).toBe("Invalid action");
  });
});

describe("GameRoom — layouts", () => {
  it("room size follows the layout", () => {
    const { io } = makeIo();
    const room = new GameRoom("r1", io);
    expect(room.setLayout("largemap")).toBeNull();
    for (let i = 1; i <= 6; i++) {
      expect(typeof room.addPlayer(makeSocket(`s${i}`), `P${i}`, `p${i}`)).not.toBe("string");
    }
    expect(new Set(room.getRoomPlayers().map((p) => p.color)).size).toBe(6);
    expect(room.addPlayer(makeSocket("s7"), "P7", "p7")).toMatch(/full/i);
    expect(room.setLayout("standard")).toMatch(/at most 4/);
    expect(room.setLayout("constructor")).toMatch(/unknown/i);
  });
});
