import type { Action, ClientGameState, GameState, LobbyPlayer } from "@hexlands/shared";
import {
  applyAction,
  autoAction,
  createGame,
  DEFAULT_LAYOUT_ID,
  LAYOUTS,
  PLAYER_COLORS,
  totalResources,
} from "@hexlands/shared";
import type { Server, Socket } from "socket.io";
import { loadRoom, saveRoom } from "./redis.js";

interface RoomPlayer extends LobbyPlayer {
  /** Empty while the player has no live connection. */
  socketId: string;
}

interface SavedRoom {
  state: GameState;
  players: LobbyPlayer[];
}

/** How long a dropped player has to reconnect before the game goes on without them. */
export const RECONNECT_GRACE_MS = 60_000;

/** The only room where the resource-granting test action is allowed. */
const DEV_ROOM_ID = "devtest";

export class GameRoom {
  readonly id: string;
  private players: RoomPlayer[] = [];
  private state: GameState | null = null;
  private io: Server;
  private layoutId: string;
  /** Running reconnect countdowns, by player ID. */
  private graceTimers = new Map<string, NodeJS.Timeout>();
  /** Players who left or ran out of time. Their forced moves are played for them. */
  private away = new Set<string>();
  /** When the last player disconnected, or null while anyone is connected. */
  private emptySince: number | null = Date.now();

  constructor(id: string, io: Server, layoutId = DEFAULT_LAYOUT_ID) {
    this.id = id;
    this.io = io;
    this.layoutId = LAYOUTS[layoutId] ? layoutId : DEFAULT_LAYOUT_ID;
  }

  get playerCount(): number {
    return this.players.length;
  }

  get hasStarted(): boolean {
    return this.state !== null;
  }

  get currentLayoutId(): string {
    return this.layoutId;
  }

  /** True if nobody has been connected for at least `ms`. */
  isIdle(ms: number): boolean {
    return this.emptySince !== null && Date.now() - this.emptySince >= ms;
  }

  getRoomPlayers(): LobbyPlayer[] {
    return this.players.map(({ id, name, color }) => ({ id, name, color }));
  }

  getPlayerBySocket(socketId: string): LobbyPlayer | undefined {
    return this.players.find((p) => p.socketId === socketId);
  }

  // ── Lobby ───────────────────────────────────────────────────────────────────

  setLayout(layoutId: string): string | null {
    if (this.hasStarted) return "Cannot change layout after game has started";
    const layout = Object.hasOwn(LAYOUTS, layoutId) ? LAYOUTS[layoutId] : undefined;
    if (!layout) return `Unknown layout: ${layoutId}`;
    if (this.players.length > layout.players.max) {
      return `${layout.label} fits at most ${layout.players.max} players`;
    }
    this.layoutId = layoutId;
    return null;
  }

  startGame(socketId: string): string | null {
    if (this.hasStarted) return "Already started";
    if (this.players.length < 2) return "Need at least 2 players";
    if (!this.getPlayerBySocket(socketId)) return "Not in room";
    this.newGame();
    return null;
  }

  restartGame(socketId: string): string | null {
    if (!this.hasStarted) return "Game not started";
    if (!this.getPlayerBySocket(socketId)) return "Not in room";
    // Players who have left lose their seat; ones still in their grace period keep it.
    const staying = this.players.filter((p) => !this.away.has(p.id));
    if (staying.length < 2) return "Need at least 2 players";
    this.players = staying;
    this.away.clear();
    this.newGame();
    return null;
  }

  private newGame(): void {
    this.state = createGame(this.id, this.getRoomPlayers(), LAYOUTS[this.layoutId]);
    for (const p of this.state.players) {
      p.connected = this.players.some((rp) => rp.id === p.id && rp.socketId !== "");
    }
    this.broadcast();
  }

  // ── Connections ─────────────────────────────────────────────────────────────

  addPlayer(
    socket: Socket,
    name: string,
    playerId: string
  ): { player: LobbyPlayer; reconnected: boolean } | string {
    const existing = this.players.find((p) => p.id === playerId);

    if (this.state) {
      if (!existing) return "Game already started";
      const wasEmpty = this.emptySince !== null;
      existing.socketId = socket.id;
      this.emptySince = null;
      this.clearGrace(playerId);
      this.away.delete(playerId);
      this.setConnected(playerId, true);
      if (wasEmpty) {
        // Everyone was gone (or the server restarted), so give the others time to return.
        for (const p of this.players) if (p.socketId === "") this.startGrace(p.id);
      }
      this.broadcast();
      return { player: existing, reconnected: true };
    }

    // The same player rejoining before the game starts (page refresh, StrictMode)
    if (existing) {
      existing.socketId = socket.id;
      return { player: existing, reconnected: false };
    }

    if (this.players.length >= LAYOUTS[this.layoutId].players.max) return "Room is full";

    const usedColors = new Set(this.players.map((p) => p.color));
    const color = PLAYER_COLORS.find((c) => !usedColors.has(c))!;
    const player: RoomPlayer = { id: playerId, name, color, socketId: socket.id };
    this.players.push(player);
    this.emptySince = null;
    return { player, reconnected: false };
  }

  /**
   * Handle a closed connection. A player who left on purpose is away at once.
   * One who dropped (refresh, lost signal) first gets a grace period.
   */
  removePlayer(socketId: string, leftOnPurpose = false): void {
    const player = this.players.find((p) => p.socketId === socketId);
    if (!player) return;
    player.socketId = "";

    if (!this.state) {
      this.players = this.players.filter((p) => p !== player);
      this.io.to(this.id).emit("playerLeft", player.id);
    }
    if (this.players.every((p) => p.socketId === "")) this.emptySince = Date.now();
    if (!this.state) return;

    this.setConnected(player.id, false);
    if (leftOnPurpose) {
      this.markAway(player.id);
    } else {
      this.startGrace(player.id);
      this.broadcast();
    }
  }

  /** Stop timers so a discarded room can be garbage collected. */
  dispose(): void {
    for (const id of [...this.graceTimers.keys()]) this.clearGrace(id);
  }

  private setConnected(playerId: string, connected: boolean): void {
    const p = this.state?.players.find((p) => p.id === playerId);
    if (p) p.connected = connected;
  }

  private startGrace(playerId: string): void {
    this.clearGrace(playerId);
    this.away.delete(playerId);
    const timer = setTimeout(() => this.markAway(playerId), RECONNECT_GRACE_MS);
    timer.unref();
    this.graceTimers.set(playerId, timer);
  }

  private clearGrace(playerId: string): void {
    clearTimeout(this.graceTimers.get(playerId));
    this.graceTimers.delete(playerId);
  }

  private markAway(playerId: string): void {
    this.clearGrace(playerId);
    this.away.add(playerId);
    if (!this.state) return;

    const remaining = this.players.filter((p) => !this.away.has(p.id));
    if (this.state.phase !== "ended" && remaining.length === 1 && remaining[0].socketId !== "") {
      this.state.winnerId = remaining[0].id;
      this.state.phase = "ended";
      this.state.log.push(`${remaining[0].name} wins — all other players left!`);
    }
    this.playForAwayPlayers();
    this.broadcast();
  }

  // ── Actions ─────────────────────────────────────────────────────────────────

  handleAction(socketId: string, action: Action): string | null {
    if (!this.state) return "Game not started";
    const player = this.getPlayerBySocket(socketId);
    if (!player) return "Not in room";

    try {
      if (action.type === "devGrant" && this.id !== DEV_ROOM_ID) return "Invalid action";
      this.state = applyAction(this.state, player.id, action);
    } catch (err) {
      return typeof err === "string" ? err : "Invalid action";
    }
    this.playForAwayPlayers();
    this.broadcast();
    return null;
  }

  /** Make the forced moves of away players until the game waits on someone present. */
  private playForAwayPlayers(): void {
    // With nobody connected the game pauses instead of playing itself.
    if (this.away.size === 0 || this.players.every((p) => p.socketId === "")) return;
    let moved = true;
    while (moved && this.state && this.state.phase !== "ended") {
      moved = false;
      for (const id of this.away) {
        const action: Action | null = autoAction(this.state, id);
        if (!action) continue;
        this.state = applyAction(this.state, id, action);
        moved = true;
      }
      // Everyone remaining may be mid-grace; stop once all seats are away.
      if (this.away.size === this.players.length) return;
    }
  }

  // ── State sync ──────────────────────────────────────────────────────────────

  /** Send each connected player their own view of the game, and persist it. */
  private broadcast(): void {
    if (!this.state) return;

    for (const { id, socketId } of this.players) {
      if (socketId) this.io.to(socketId).emit("gameState", this.toClientState(this.state, id));
    }

    // Fire-and-forget: saveRoom logs its own errors.
    const saved: SavedRoom = { state: this.state, players: this.getRoomPlayers() };
    void saveRoom(this.id, saved);
  }

  /** Restore a room from Redis. Returns null if nothing is stored. */
  static async load(roomId: string, io: Server): Promise<GameRoom | null> {
    const data = (await loadRoom(roomId)) as SavedRoom | null;
    if (!data?.state || !data.players) return null;

    const room = new GameRoom(roomId, io, data.state.layoutId);
    room.state = data.state;
    // Nobody is connected yet; sockets are filled in as players return.
    for (const p of room.state.players) p.connected = false;
    room.players = data.players.map((p) => ({ ...p, socketId: "" }));
    console.log(`  [redis] restored room ${roomId} (${room.players.length} players, phase=${data.state.phase})`);
    return room;
  }

  /** Strip hidden information for the receiving player. */
  private toClientState(state: GameState, forPlayerId: string): ClientGameState {
    const { devCardDeck, ...visible } = state;
    return {
      ...visible,
      devCardDeckSize: devCardDeck.length,
      myPlayerId: forPlayerId,
      players: state.players.map((p) => {
        const resourceCount = totalResources(p.resources);
        if (p.id === forPlayerId || state.phase === "ended") return { ...p, resourceCount };
        return {
          ...p,
          resourceCount,
          resources: { wood: 0, brick: 0, wheat: 0, ore: 0, sheep: 0 },
          devCards: Array(p.devCards.length).fill("unknown") as never,
          devCardsBoughtThisTurn: Array(p.devCardsBoughtThisTurn.length).fill("unknown") as never,
        };
      }),
    };
  }
}
