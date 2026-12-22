import { create } from "zustand";
import type { Action, ChatMessage, ClientGameState, LobbyPlayer } from "@hexlands/shared";
import { DEFAULT_LAYOUT_ID } from "@hexlands/shared";
import { socket } from "./socket.js";
import * as sounds from "./sounds.js";

function getOrCreatePlayerId(): string {
  const existing = localStorage.getItem("catan_player_id");
  if (existing) return existing;
  // Not crypto.randomUUID: it is missing on plain-http origins such as a LAN address.
  const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
    b.toString(16).padStart(2, "0")
  ).join("");
  localStorage.setItem("catan_player_id", id);
  return id;
}

interface GameStore {
  // Connection
  roomId: string;
  playerName: string;
  connected: boolean;
  error: string | null;

  // Lobby
  waitingPlayers: LobbyPlayer[];
  selectedLayoutId: string;

  // Game
  gameState: ClientGameState | null;

  // Chat
  chatMessages: ChatMessage[];

  // UI selection state
  selectedVertexId: string | null;
  selectedEdgeId: string | null;
  hoveredRoadPlayerId: string | null;

  // Actions
  join: (roomId: string, name: string) => void;
  leave: () => void;
  setLayout: (layoutId: string) => void;
  startGame: () => void;
  sendAction: (action: Action) => void;
  sendChat: (message: string) => void;
  restartGame: () => void;
  selectVertex: (id: string | null) => void;
  selectEdge: (id: string | null) => void;
  setHoveredRoadPlayer: (id: string | null) => void;
  clearError: () => void;
}

// Track previous game state for sound diffing
let prevState: ClientGameState | null = null;

function detectAndPlaySounds(next: ClientGameState): void {
  const prev = prevState;
  if (!prev) return;

  // Dice rolled
  if (next.dice && !prev.dice) sounds.playDiceRoll();

  // Building placed or upgraded
  for (const [vertexId, building] of Object.entries(next.board.buildings)) {
    const before = prev.board.buildings[vertexId];
    if (before?.type === building.type) continue;
    if (building.type === "city") sounds.playCity();
    else sounds.playSettle();
    break;
  }

  // New road placed
  if (Object.keys(next.board.roads).length > Object.keys(prev.board.roads).length) {
    sounds.playRoad();
  }

  // Robber moved
  const prevRobberKey = JSON.stringify(prev.board.tiles.find((t) => t.hasRobber)?.coord);
  const nextRobberKey = JSON.stringify(next.board.tiles.find((t) => t.hasRobber)?.coord);
  if (prevRobberKey !== nextRobberKey) sounds.playRobber();

  // Dev card played (current player's devCardsPlayed grew)
  const myId = next.myPlayerId;
  const prevMe = prev.players.find((p) => p.id === myId);
  const nextMe = next.players.find((p) => p.id === myId);
  if (prevMe && nextMe && nextMe.devCardsPlayed.length > prevMe.devCardsPlayed.length) {
    sounds.playDevCard();
  }

  // Game ended
  if (next.phase === "ended" && prev.phase !== "ended") sounds.playWin();
}

export const useGameStore = create<GameStore>((set, get) => {
  // Runs on the first connection and after every automatic reconnect. The server
  // sees a new socket each time, so we have to claim our seat again.
  socket.on("connect", () => {
    set({ connected: true });
    const { roomId, playerName } = get();
    if (roomId) socket.emit("joinRoom", roomId, playerName, getOrCreatePlayerId());
  });
  socket.on("roomJoined", ({ players, layoutId, started }) => {
    set({ waitingPlayers: players, selectedLayoutId: layoutId, error: null });
    if (!started) {
      // The server no longer has our game (it restarted without Redis).
      prevState = null;
      set({ gameState: null });
    }
  });
  socket.on("disconnect", () => set({ connected: false }));
  socket.on("gameState", (state) => {
    set({ gameState: state });
    detectAndPlaySounds(state);
    prevState = state;
  });
  socket.on("layoutChanged", (layoutId) => set({ selectedLayoutId: layoutId }));
  socket.on("error", (msg) => set({ error: msg }));
  socket.on("playerJoined", (player) =>
    set((s) => ({ waitingPlayers: [...s.waitingPlayers.filter((p) => p.id !== player.id), player] }))
  );
  socket.on("playerLeft", (playerId) =>
    set((s) => ({ waitingPlayers: s.waitingPlayers.filter((p) => p.id !== playerId) }))
  );
  socket.on("chatMessage", (msg) => {
    // Only play sound if it's not from us
    const myId = get().gameState?.myPlayerId;
    if (msg.playerId !== myId) sounds.playChatReceived();
    set((s) => ({ chatMessages: [...s.chatMessages, msg] }));
  });

  return {
    roomId: "",
    playerName: "",
    connected: false,
    error: null,
    waitingPlayers: [],
    selectedLayoutId: DEFAULT_LAYOUT_ID,
    gameState: null,
    chatMessages: [],
    selectedVertexId: null,
    selectedEdgeId: null,
    hoveredRoadPlayerId: null,

    join(roomId, playerName) {
      set({ roomId, playerName, error: null });
      if (socket.connected) socket.emit("joinRoom", roomId, playerName, getOrCreatePlayerId());
      else socket.connect(); // the connect handler joins the room
    },

    leave() {
      socket.disconnect();
      prevState = null;
      localStorage.removeItem("hexlands_room");
      set({
        roomId: "",
        playerName: "",
        connected: false,
        waitingPlayers: [],
        gameState: null,
        chatMessages: [],
        error: null,
      });
    },

    setLayout(layoutId) {
      socket.emit("setLayout", layoutId);
    },

    startGame() {
      socket.emit("startGame");
    },

    restartGame() {
      socket.emit("restartGame");
    },

    sendAction(action) {
      socket.emit("action", action);
      set({ selectedVertexId: null, selectedEdgeId: null, error: null });
    },

    sendChat(message) {
      socket.emit("sendChat", message);
    },

    selectVertex: (id) => set({ selectedVertexId: id, selectedEdgeId: null }),
    selectEdge: (id) => set({ selectedEdgeId: id, selectedVertexId: null }),
    setHoveredRoadPlayer: (id) => set({ hoveredRoadPlayerId: id }),
    clearError: () => set({ error: null }),
  };
});
