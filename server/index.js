const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const cors = require("cors");
const crypto = require("crypto");

const app = express();
app.use(cors());
app.use(express.json());
app.get("/", (req, res) => res.send("Mafia server is running"));

const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: "*", methods: ["GET", "POST"] },
});

const rooms = {}; // roomId -> room state

const NIGHT_TIMEOUT_MS = 45000;
const DISCUSSION_MS = 5 * 60 * 1000;
const RESULT_SCREEN_MS = 6000;
const ROLE_REVEAL_MS = 5000;
const DEAD_ROLE_DELAY_MS = 8000; // fake "thinking" time when the Doctor is dead
const LOBBY_GRACE_MS = 30000; // time to reconnect before being removed from lobby
const EMPTY_ROOM_TTL_MS = 10 * 60 * 1000;
const MIN_PLAYERS = 5;
const MAX_PLAYERS = 10;
const ROOM_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

// ─── Helpers ────────────────────────────────────────────────────────

function generateRoomId() {
  let id;
  do {
    id = Array.from(
      { length: 5 },
      () => ROOM_CHARS[crypto.randomInt(ROOM_CHARS.length)]
    ).join("");
  } while (rooms[id]);
  return id;
}

const makeToken = () => crypto.randomBytes(16).toString("hex");
const makePid = () => crypto.randomBytes(6).toString("hex");

function cleanName(name) {
  if (typeof name !== "string") return "";
  return name.trim().slice(0, 20);
}

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// Roles are keyed by the player's stable pid (NOT the socket id).
function assignRoles(players) {
  const s = shuffle(players);
  const roles = {};
  roles[s[0].pid] = "mafia";
  roles[s[1].pid] = "doctor";
  for (let i = 2; i < s.length; i++) roles[s[i].pid] = "crew";
  return roles;
}

function clearTimers(room) {
  clearTimeout(room.nightTimeout);
  clearTimeout(room.discussionTimeout);
  clearTimeout(room.transitionTimeout);
  room.nightTimeout = room.discussionTimeout = room.transitionTimeout = null;
}

function schedule(room, ms, fn) {
  clearTimeout(room.transitionTimeout);
  room.transitionTimeout = setTimeout(fn, ms);
}

function destroyRoom(room) {
  clearTimers(room);
  clearTimeout(room.cleanupTimeout);
  room.players.forEach((p) => clearTimeout(p.removeTimer));
  delete rooms[room.id];
}

function scheduleRoomCleanup(room) {
  clearTimeout(room.cleanupTimeout);
  if (room.players.some((p) => p.connected)) return;
  room.cleanupTimeout = setTimeout(() => {
    if (!room.players.some((p) => p.connected)) destroyRoom(room);
  }, EMPTY_ROOM_TTL_MS);
}

function removePlayer(room, player) {
  clearTimeout(player.removeTimer);
  room.players = room.players.filter((p) => p !== player);
  if (room.players.length === 0) return destroyRoom(room);
  if (!room.players.some((p) => p.isHost)) {
    (room.players.find((p) => p.connected) || room.players[0]).isHost = true;
  }
  broadcastRoomState(room.id);
}

// Finds the room + player for a socket. Stale sockets (replaced by a rejoin) get nothing.
function ctx(socket) {
  const room = rooms[socket.data.roomId];
  if (!room) return {};
  const player = room.players.find(
    (p) => p.pid === socket.data.pid && p.socketId === socket.id
  );
  return player ? { room, player } : {};
}

function checkWin(room) {
  const alive = room.players.filter((p) => p.isAlive);
  const aliveMafia = alive.filter((p) => room.roles[p.pid] === "mafia");
  const aliveCrew = alive.filter((p) => room.roles[p.pid] !== "mafia");

  if (aliveMafia.length === 0) {
    room.winner = "crew";
    room.phase = "gameover";
  } else if (aliveMafia.length >= aliveCrew.length) {
    room.winner = "mafia";
    room.phase = "gameover";
  }
  if (room.phase === "gameover") clearTimers(room);
}

// ─── Game flow ──────────────────────────────────────────────────────

function resetRoomState(room) {
  clearTimers(room);
  room.players.forEach((p) => (p.isAlive = true));
  room.round = 0;
  room.log = [];
  room.winner = null;
  room.nightResult = null;
  room.dayResult = null;
  room.mafiaTarget = null;
  room.doctorTarget = null;
  room.discussionEndTime = null;
  room.dayVotes = {};
  room.chat = [];
}

function beginGame(room) {
  resetRoomState(room);
  room.roles = assignRoles(room.players);
  room.round = 1;
  room.phase = "role_reveal";
  broadcastRoomState(room.id);
  schedule(room, ROLE_REVEAL_MS, () => {
    if (room.phase === "role_reveal") startNight(room);
  });
}

function startNight(room) {
  clearTimers(room);
  room.phase = "night_mafia";
  room.mafiaTarget = null;
  room.doctorTarget = null;
  room.nightResult = null;
  room.dayResult = null;
  room.discussionEndTime = null;
  room.dayVotes = {};
  broadcastRoomState(room.id);
  startNightTimer(room, "night_mafia", NIGHT_TIMEOUT_MS);
}

function startNightTimer(room, phase, ms) {
  clearTimeout(room.nightTimeout);
  room.nightTimeout = setTimeout(() => {
    if (room.phase !== phase) return;
    if (phase === "night_mafia") {
      const targets = room.players.filter(
        (p) => p.isAlive && room.roles[p.pid] !== "mafia"
      );
      room.mafiaTarget = targets.length
        ? targets[Math.floor(Math.random() * targets.length)].pid
        : null;
      advanceToDoctor(room);
    } else {
      room.doctorTarget = null;
      resolveNight(room);
    }
  }, ms);
}

function advanceToDoctor(room) {
  room.phase = "night_doctor";
  const doctor = room.players.find((p) => room.roles[p.pid] === "doctor");
  // If the Doctor is dead, wait a short fake delay so nobody can tell from timing.
  const ms = doctor && doctor.isAlive ? NIGHT_TIMEOUT_MS : DEAD_ROLE_DELAY_MS;
  broadcastRoomState(room.id);
  startNightTimer(room, "night_doctor", ms);
}

function resolveNight(room) {
  clearTimeout(room.nightTimeout);
  room.nightTimeout = null;

  const attacked = room.players.find((p) => p.pid === room.mafiaTarget);
  const healed = room.players.find((p) => p.pid === room.doctorTarget);
  const saved = !!room.mafiaTarget && room.mafiaTarget === room.doctorTarget;

  let nightMsg = "";
  let savedMsg = "";

  if (saved) {
    nightMsg = `🩸 The Mafia attacked ${attacked?.name}, but they were SAVED by the Doctor!`;
    savedMsg = `💊 ${healed?.name} was healed and survived the night.`;
  } else {
    if (attacked && attacked.isAlive) {
      attacked.isAlive = false;
      nightMsg = `💀 ${attacked.name} was killed by the Mafia!`;
    } else {
      nightMsg = `🌙 The Mafia's attack missed.`;
    }
    savedMsg = healed
      ? `💊 ${healed.name} was protected by the Doctor (but the Mafia struck elsewhere).`
      : `💊 The Doctor did not act.`;
  }

  room.log.push(`Round ${room.round}: ${nightMsg}`);
  room.nightResult = {
    nightMsg,
    savedMsg,
    saved,
    attackedName: attacked?.name || null,
    healedName: healed?.name || null,
  };
  room.phase = "result";

  checkWin(room);
  broadcastRoomState(room.id);

  if (room.phase === "result") {
    schedule(room, RESULT_SCREEN_MS, () => {
      if (room.phase === "result") startDiscussion(room);
    });
  }
}

function startDiscussion(room) {
  room.phase = "discussion";
  room.discussionEndTime = Date.now() + DISCUSSION_MS;
  room.dayVotes = {};
  broadcastRoomState(room.id);
  clearTimeout(room.discussionTimeout);
  room.discussionTimeout = setTimeout(() => {
    if (room.phase === "discussion") resolveDay(room);
  }, DISCUSSION_MS);
}

function resolveDay(room) {
  clearTimeout(room.discussionTimeout);
  room.discussionTimeout = null;

  const counts = {};
  let maxVotes = 0;
  let top = [];
  Object.values(room.dayVotes || {}).forEach((vote) => {
    counts[vote] = (counts[vote] || 0) + 1;
    if (counts[vote] > maxVotes) {
      maxVotes = counts[vote];
      top = [vote];
    } else if (counts[vote] === maxVotes) {
      top.push(vote);
    }
  });

  let executed = null;
  if (top.length === 1 && top[0] !== "skip") {
    executed = room.players.find((p) => p.pid === top[0] && p.isAlive);
  }

  if (executed) {
    executed.isAlive = false;
    const roleStr =
      room.roles[executed.pid] === "mafia"
        ? "Mafia"
        : room.roles[executed.pid] === "doctor"
        ? "Doctor"
        : "Crew Member";
    room.log.push(
      `Day ${room.round}: The town executed ${executed.name}. They were a ${roleStr}.`
    );
  } else {
    room.log.push(
      `Day ${room.round}: The town could not reach a decision, or voted to skip. Nobody was executed.`
    );
  }

  room.dayResult = {
    executedId: executed ? executed.pid : null,
    executedName: executed ? executed.name : null,
    executedRole: executed ? room.roles[executed.pid] : null,
  };
  room.phase = "day_result";

  checkWin(room);
  broadcastRoomState(room.id);

  if (room.phase === "day_result") {
    schedule(room, RESULT_SCREEN_MS, () => {
      if (room.phase === "day_result") {
        room.round += 1;
        startNight(room);
      }
    });
  }
}

function broadcastRoomState(roomId) {
  const room = rooms[roomId];
  if (!room) return;

  room.players.forEach((p) => {
    const sock = p.socketId && io.sockets.sockets.get(p.socketId);
    if (!sock) return;

    // Only the Doctor sees the heal details.
    let nightResultForMe = room.nightResult;
    if (nightResultForMe && room.roles?.[p.pid] !== "doctor") {
      nightResultForMe = { ...nightResultForMe, healedName: null, savedMsg: null };
    }

    sock.emit("room_update", {
      roomId: room.id,
      myId: p.pid,
      players: room.players.map((pl) => ({
        id: pl.pid,
        name: pl.name,
        isAlive: pl.isAlive,
        isHost: pl.isHost,
        connected: pl.connected,
      })),
      phase: room.phase,
      myRole: room.roles ? room.roles[p.pid] : null,
      revealedRoles: room.phase === "gameover" ? room.roles : null,
      round: room.round,
      log: room.log,
      winner: room.winner || null,
      nightResult: nightResultForMe || null,
      // Remaining ms instead of an absolute timestamp, so client clock skew doesn't matter.
      discussionRemainingMs: room.discussionEndTime
        ? Math.max(0, room.discussionEndTime - Date.now())
        : null,
      dayVotes: room.dayVotes || {},
      dayResult: room.dayResult || null,
      chat: room.chat || [],
    });
  });
}

// ─── Sockets ────────────────────────────────────────────────────────

io.on("connection", (socket) => {
  const err = (message) => socket.emit("error", { message });

  function attach(room, player) {
    player.socketId = socket.id;
    player.connected = true;
    clearTimeout(player.removeTimer);
    clearTimeout(room.cleanupTimeout);
    socket.join(room.id);
    socket.data.roomId = room.id;
    socket.data.pid = player.pid;
  }

  function newPlayer(name, isHost) {
    return {
      pid: makePid(),
      token: makeToken(),
      socketId: null,
      name,
      isAlive: true,
      isHost,
      connected: true,
      removeTimer: null,
    };
  }

  socket.on("create_room", ({ playerName } = {}) => {
    if (ctx(socket).player) return err("You are already in a room.");
    const name = cleanName(playerName);
    if (!name) return err("Enter your name to continue.");

    const roomId = generateRoomId();
    const player = newPlayer(name, true);
    const room = {
      id: roomId,
      players: [player],
      phase: "lobby",
      roles: null,
      round: 0,
      log: [],
      mafiaTarget: null,
      doctorTarget: null,
      winner: null,
      nightResult: null,
      dayResult: null,
      chat: [],
      dayVotes: {},
      discussionEndTime: null,
      nightTimeout: null,
      discussionTimeout: null,
      transitionTimeout: null,
      cleanupTimeout: null,
    };
    rooms[roomId] = room;
    attach(room, player);
    socket.emit("room_created", { roomId, token: player.token });
    broadcastRoomState(roomId);
  });

  socket.on("join_room", ({ roomId, playerName } = {}) => {
    if (ctx(socket).player) return err("You are already in a room.");
    const room = rooms[String(roomId || "").trim().toUpperCase()];
    if (!room) return err("Room not found.");
    if (room.phase !== "lobby") return err("Game already started.");
    if (room.players.length >= MAX_PLAYERS) return err("Room is full.");
    const name = cleanName(playerName);
    if (!name) return err("Enter your name.");
    if (room.players.some((p) => p.name.toLowerCase() === name.toLowerCase()))
      return err("Name already taken in this room.");

    const player = newPlayer(name, false);
    room.players.push(player);
    attach(room, player);
    socket.emit("room_joined", { roomId: room.id, token: player.token });
    broadcastRoomState(room.id);
  });

  // Reconnect after refresh / tab close / phone lock. Player ids are stable,
  // so nothing in the game state needs re-mapping.
  socket.on("rejoin_room", ({ roomId, token } = {}) => {
    const room = rooms[roomId];
    const player = room && room.players.find((p) => p.token === token);
    if (!player) return socket.emit("rejoin_failed");
    attach(room, player);
    socket.emit("rejoined", { roomId: room.id });
    broadcastRoomState(room.id);
  });

  socket.on("start_game", () => {
    const { room, player } = ctx(socket);
    if (!room) return;
    if (!player.isHost) return err("Only the host can start.");
    if (room.phase !== "lobby") return;
    if (room.players.length < MIN_PLAYERS)
      return err(`Need at least ${MIN_PLAYERS} players.`);
    beginGame(room);
  });

  socket.on("mafia_pick", ({ targetId } = {}) => {
    const { room, player } = ctx(socket);
    if (!room || room.phase !== "night_mafia") return;
    if (room.roles[player.pid] !== "mafia" || !player.isAlive) return;
    const target = room.players.find((p) => p.pid === targetId);
    if (!target || !target.isAlive || target.pid === player.pid) return;

    room.mafiaTarget = target.pid;
    advanceToDoctor(room);
  });

  socket.on("doctor_pick", ({ targetId } = {}) => {
    const { room, player } = ctx(socket);
    if (!room || room.phase !== "night_doctor") return;
    if (room.roles[player.pid] !== "doctor" || !player.isAlive) return;
    const target = room.players.find((p) => p.pid === targetId);
    if (!target || !target.isAlive) return;

    room.doctorTarget = target.pid;
    resolveNight(room);
  });

  socket.on("chat_message", ({ text } = {}) => {
    const { room, player } = ctx(socket);
    if (!room || typeof text !== "string") return;
    text = text.trim().slice(0, 100);
    if (!text) return;

    // Living players talk during the day; everyone (ghosts too) after game over.
    const allowed =
      (room.phase === "discussion" && player.isAlive) || room.phase === "gameover";
    if (!allowed) return;

    room.chat.push({
      senderId: player.pid,
      name: player.name,
      text,
      time: Date.now(),
      isAlive: player.isAlive,
    });
    if (room.chat.length > 50) room.chat.shift();
    broadcastRoomState(room.id);
  });

  socket.on("day_vote", ({ targetId } = {}) => {
    const { room, player } = ctx(socket);
    if (!room || room.phase !== "discussion" || !player.isAlive) return;

    const validTarget =
      targetId === "skip" ||
      room.players.some((p) => p.pid === targetId && p.isAlive);
    if (!validTarget) return;

    if (room.dayVotes[player.pid] === targetId) delete room.dayVotes[player.pid];
    else room.dayVotes[player.pid] = targetId;

    const aliveCount = room.players.filter((p) => p.isAlive).length;
    if (Object.keys(room.dayVotes).length >= aliveCount) resolveDay(room);
    else broadcastRoomState(room.id);
  });

  socket.on("play_again", () => {
    const { room, player } = ctx(socket);
    if (!room || !player.isHost || room.phase !== "gameover") return;

    // Drop anyone who left while the game was over.
    room.players.filter((p) => !p.connected).forEach((p) => clearTimeout(p.removeTimer));
    room.players = room.players.filter((p) => p.connected);

    if (room.players.length < MIN_PLAYERS) {
      resetRoomState(room);
      room.roles = null;
      room.phase = "lobby";
      broadcastRoomState(room.id);
    } else {
      beginGame(room);
    }
  });

  socket.on("disconnect", () => {
    const { room, player } = ctx(socket);
    if (!room) return;

    player.connected = false;
    player.socketId = null;

    // In lobby / game over, free the seat after a grace period (not instantly,
    // so a phone lock or refresh doesn't kick you out).
    if (room.phase === "lobby" || room.phase === "gameover") {
      clearTimeout(player.removeTimer);
      player.removeTimer = setTimeout(() => {
        if (!player.connected && (room.phase === "lobby" || room.phase === "gameover")) {
          removePlayer(room, player);
        }
      }, LOBBY_GRACE_MS);
    }

    scheduleRoomCleanup(room);
    broadcastRoomState(room.id);
  });
});

const PORT = process.env.PORT || process.env.SERVER_PORT || 3001;

server.listen(PORT, "0.0.0.0", () => {
  console.log(`🎭 Mafia server running on port ${PORT}`);
});