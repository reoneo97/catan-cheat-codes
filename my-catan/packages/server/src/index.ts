import { createHash } from "crypto";
import express from "express";
import { createServer } from "http";
import { Server } from "socket.io";
import type { ClientToServerEvents, ServerToClientEvents } from "@hexlands/shared";
import { GameRoom } from "./GameRoom.js";

const app = express();
const httpServer = createServer(app);

// In production, set ALLOWED_ORIGIN to your Cloudflare Pages URL:
//   fly secrets set ALLOWED_ORIGIN=https://your-app.pages.dev
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN ?? "http://localhost:5173";

const io = new Server<ClientToServerEvents, ServerToClientEvents>(httpServer, {
  cors: { origin: ALLOWED_ORIGIN },
  pingInterval: 10_000,
  pingTimeout: 10_000,
});

app.get("/health", (_req, res) => res.json({ ok: true }));

// ── Room registry ─────────────────────────────────────────────────────────────

// Holds promises so that two players joining at once share a single Redis load.
const loading = new Map<string, Promise<GameRoom>>();
const rooms = new Map<string, GameRoom>();

async function getOrCreateRoom(roomId: string): Promise<GameRoom> {
  const existing = rooms.get(roomId);
  if (existing) return existing;

  let pending = loading.get(roomId);
  if (!pending) {
    pending = GameRoom.load(roomId, io)
      .then((restored) => {
        const room = restored ?? new GameRoom(roomId, io);
        rooms.set(roomId, room);
        return room;
      })
      .finally(() => loading.delete(roomId));
    loading.set(roomId, pending);
  }
  return pending;
}

// Drop rooms nobody is using. Started games stay in Redis (if configured) for a day.
const ROOM_IDLE_MS = 60 * 60 * 1000;
setInterval(() => {
  for (const [id, room] of rooms) {
    if (!room.isIdle(ROOM_IDLE_MS)) continue;
    room.dispose();
    rooms.delete(id);
  }
}, 10 * 60 * 1000).unref();

/**
 * The ID a browser sends proves who it is when reconnecting, so other players
 * must never see it. They get this hash instead.
 */
function publicPlayerId(secretId: string): string {
  return createHash("sha256").update(secretId).digest("hex").slice(0, 16);
}

const isText = (value: unknown, maxLength: number): value is string =>
  typeof value === "string" && value.trim().length > 0 && value.length <= maxLength;

// ── Socket handlers ───────────────────────────────────────────────────────────

io.on("connection", (socket) => {
  console.log(`[+] ${socket.id} connected`);

  let currentRoomId: string | null = null;

  socket.on("joinRoom", async (roomId, playerName, playerId) => {
    if (!isText(roomId, 64) || !isText(playerName, 32) || !isText(playerId, 128)) {
      socket.emit("error", "A room ID (up to 64 characters) and name (up to 32) are required");
      return;
    }

    const room = await getOrCreateRoom(roomId);
    if (!socket.connected) return; // left while the room was loading

    if (currentRoomId && currentRoomId !== roomId) {
      rooms.get(currentRoomId)?.removePlayer(socket.id, true);
      socket.leave(currentRoomId);
      currentRoomId = null;
    }

    const result = room.addPlayer(socket, playerName, publicPlayerId(playerId));
    if (typeof result === "string") {
      socket.emit("error", result);
      return;
    }

    currentRoomId = roomId;
    socket.join(roomId);
    socket.emit("roomJoined", {
      players: room.getRoomPlayers(),
      layoutId: room.currentLayoutId,
      started: room.hasStarted,
    });
    const { id, name, color } = result.player;
    if (!result.reconnected) socket.to(roomId).emit("playerJoined", { id, name, color });
    console.log(`  ${playerName} ${result.reconnected ? "reconnected to" : "joined"} room ${roomId}`);
  });

  socket.on("setLayout", (layoutId) => {
    if (!currentRoomId) { socket.emit("error", "Not in a room"); return; }
    const room = rooms.get(currentRoomId);
    if (!room) return;
    const err = room.setLayout(layoutId);
    if (err) { socket.emit("error", err); return; }
    io.to(currentRoomId).emit("layoutChanged", layoutId);
  });

  socket.on("startGame", () => {
    if (!currentRoomId) {
      socket.emit("error", "Not in a room");
      return;
    }
    const room = rooms.get(currentRoomId);
    if (!room) return;

    const err = room.startGame(socket.id);
    if (err) {
      socket.emit("error", err);
      return;
    }

    io.to(currentRoomId).emit("gameStarted");
    console.log(`  Room ${currentRoomId} game started`);
  });

  socket.on("restartGame", () => {
    if (!currentRoomId) { socket.emit("error", "Not in a room"); return; }
    const room = rooms.get(currentRoomId);
    if (!room) return;
    const err = room.restartGame(socket.id);
    if (err) socket.emit("error", err);
    else console.log(`  Room ${currentRoomId} restarted`);
  });

  socket.on("action", (action) => {
    if (!currentRoomId) {
      socket.emit("error", "Not in a room");
      return;
    }
    const room = rooms.get(currentRoomId);
    if (!room) return;

    const err = room.handleAction(socket.id, action);
    if (err) {
      console.error(`[action error] ${socket.id} → ${JSON.stringify(action)} — ${err}`);
      socket.emit("error", err);
    }
  });

  socket.on("sendChat", (message) => {
    if (!currentRoomId) return;
    const room = rooms.get(currentRoomId);
    if (!room) return;
    const chatPlayer = room.getPlayerBySocket(socket.id);
    if (!chatPlayer) return;
    io.to(currentRoomId).emit("chatMessage", {
      playerId: chatPlayer.id,
      name: chatPlayer.name,
      color: chatPlayer.color,
      message: String(message).slice(0, 200),
      timestamp: Date.now(),
    });
  });

  socket.on("disconnect", (reason) => {
    console.log(`[-] ${socket.id} disconnected (${reason})`);
    if (currentRoomId) {
      rooms.get(currentRoomId)?.removePlayer(socket.id, reason === "client namespace disconnect");
    }
  });
});

// ── Start ─────────────────────────────────────────────────────────────────────

const PORT = process.env.PORT ?? 3001;
httpServer.listen(PORT, () => {
  console.log(`Hexlands server listening on http://localhost:${PORT}`);
});
