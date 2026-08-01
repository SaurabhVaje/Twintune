const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json());

// Optional: set YOUTUBE_API_KEY as an environment variable to enable text search.
// Free tier on Google Cloud (10,000 units/day) is more than enough for personal use.
// Without a key, the app still works fully — people just paste YouTube links instead.
app.get('/api/search', async (req, res) => {
  const q = req.query.q;
  const key = process.env.YOUTUBE_API_KEY;
  if (!q) return res.json({ results: [] });
  if (!key) return res.status(200).json({ results: [], noKey: true });

  try {
    const url = `https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&maxResults=8&q=${encodeURIComponent(q)}&key=${key}`;
    const r = await fetch(url);
    const data = await r.json();
    const results = (data.items || []).map((item) => ({
      videoId: item.id.videoId,
      title: item.snippet.title,
      channel: item.snippet.channelTitle,
    }));
    res.json({ results });
  } catch (err) {
    console.error('YouTube search failed:', err.message);
    res.status(500).json({ results: [], error: 'search-failed' });
  }
});

// In-memory room state. No database needed — rooms live as long as
// someone is connected to them, which is all a two-person session needs.
// rooms[code] = { members: Set<socketId>, nicknames: {}, queue: [], current: {...} }
const rooms = {};

function getRoom(code) {
  if (!rooms[code]) {
    rooms[code] = {
      members: new Set(),
      nicknames: {},
      queue: [],           // [{ videoId, title, addedBy }]
      current: null,       // { videoId, title, isPlaying, seekTime, updatedAt }
    };
  }
  return rooms[code];
}

function roomPresence(code) {
  const room = getRoom(code);
  return [...room.members].map((id) => ({ id, name: room.nicknames[id] || 'Listener' }));
}

io.on('connection', (socket) => {
  let joinedRoom = null;
  let nickname = 'Listener';

  socket.on('join-room', ({ roomCode, name }) => {
    roomCode = (roomCode || '').trim().toUpperCase();
    if (!roomCode) return;

    joinedRoom = roomCode;
    nickname = (name || 'Listener').slice(0, 20);

    socket.join(roomCode);
    const room = getRoom(roomCode);
    room.members.add(socket.id);
    room.nicknames[socket.id] = nickname;

    // Bring the new client up to speed on whatever's already playing.
    socket.emit('sync-state', {
      current: room.current,
      queue: room.queue,
    });

    io.to(roomCode).emit('presence', {
      count: room.members.size,
      members: roomPresence(roomCode),
    });

    socket.to(roomCode).emit('system-message', `${nickname} joined the room.`);
  });

  socket.on('play-track', ({ roomCode, videoId, title }) => {
    const room = getRoom(roomCode);
    room.current = { videoId, title, isPlaying: true, seekTime: 0, updatedAt: Date.now() };
    io.to(roomCode).emit('sync-state', { current: room.current, queue: room.queue });
  });

  socket.on('playback-control', ({ roomCode, action, seekTime }) => {
    const room = getRoom(roomCode);
    if (!room.current) return;
    if (action === 'play') room.current.isPlaying = true;
    if (action === 'pause') room.current.isPlaying = false;
    if (typeof seekTime === 'number') room.current.seekTime = seekTime;
    room.current.updatedAt = Date.now();
    // Broadcast to everyone else in the room — sender already applied it locally.
    socket.to(roomCode).emit('playback-control', { action, seekTime, updatedAt: room.current.updatedAt });
  });

  socket.on('heartbeat-sync', ({ roomCode, seekTime }) => {
    // Periodic drift correction ping from whoever is "driving" playback.
    const room = getRoom(roomCode);
    if (!room.current) return;
    room.current.seekTime = seekTime;
    room.current.updatedAt = Date.now();
    socket.to(roomCode).emit('heartbeat-sync', { seekTime, updatedAt: room.current.updatedAt });
  });

  socket.on('add-to-queue', ({ roomCode, videoId, title }) => {
    const room = getRoom(roomCode);
    room.queue.push({ videoId, title, addedBy: nickname });

    // Nothing playing? Don't make them wait — start it immediately.
    if (!room.current) {
      const next = room.queue.shift();
      room.current = { videoId: next.videoId, title: next.title, isPlaying: true, seekTime: 0, updatedAt: Date.now() };
      io.to(roomCode).emit('sync-state', { current: room.current, queue: room.queue });
    } else {
      io.to(roomCode).emit('queue-update', room.queue);
    }
  });

  socket.on('remove-from-queue', ({ roomCode, index }) => {
    const room = getRoom(roomCode);
    if (index >= 0 && index < room.queue.length) {
      room.queue.splice(index, 1);
      io.to(roomCode).emit('queue-update', room.queue);
    }
  });

  socket.on('track-ended', ({ roomCode }) => {
    const room = getRoom(roomCode);
    const now = Date.now();
    if (room._lastEndedAt && now - room._lastEndedAt < 3000) return; // debounce duplicate ENDED events from both clients
    room._lastEndedAt = now;

    if (room.queue.length > 0) {
      const next = room.queue.shift();
      room.current = { videoId: next.videoId, title: next.title, isPlaying: true, seekTime: 0, updatedAt: Date.now() };
    } else {
      room.current = null;
    }
    io.to(roomCode).emit('sync-state', { current: room.current, queue: room.queue });
  });

  socket.on('reaction', ({ roomCode, emoji }) => {
    io.to(roomCode).emit('reaction', { emoji, name: nickname });
  });

  socket.on('chat-message', ({ roomCode, text }) => {
    if (!text || !text.trim()) return;
    io.to(roomCode).emit('chat-message', {
      name: nickname,
      text: text.slice(0, 500),
      time: Date.now(),
    });
  });

  socket.on('typing', ({ roomCode, isTyping }) => {
    socket.to(roomCode).emit('typing', { name: nickname, isTyping });
  });

  // --- Screen share signaling ---
  // The server never sees the video itself — it just relays WebRTC
  // handshake messages (offer/answer/ICE candidates) between the two peers,
  // who then connect directly to each other.
  socket.on('screen-share-signal', ({ targetId, signal }) => {
    if (!targetId) return;
    io.to(targetId).emit('screen-share-signal', { fromId: socket.id, fromName: nickname, signal });
  });

  socket.on('screen-share-started', ({ roomCode }) => {
    socket.to(roomCode).emit('screen-share-started', { fromId: socket.id, fromName: nickname });
  });

  socket.on('screen-share-stopped', ({ roomCode }) => {
    socket.to(roomCode).emit('screen-share-stopped', { fromId: socket.id });
  });

  socket.on('disconnect', () => {
    if (!joinedRoom) return;
    const room = getRoom(joinedRoom);
    room.members.delete(socket.id);
    delete room.nicknames[socket.id];
    io.to(joinedRoom).emit('presence', {
      count: room.members.size,
      members: roomPresence(joinedRoom),
    });
    socket.to(joinedRoom).emit('system-message', `${nickname} left the room.`);
    if (room.members.size === 0) delete rooms[joinedRoom];
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`TwinTune listening on port ${PORT}`));
