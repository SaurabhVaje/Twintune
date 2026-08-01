/* ===== State ===== */
let socket = null;
let player = null;
let playerReady = false;
let roomCode = '';
let myName = '';
let pendingVideoId = null; // if user picks a track before the YT API has finished loading
let suppressEvents = false; // true while we're applying a remote sync, to avoid echo loops
let heartbeatTimer = null;

/* ===== DOM ===== */
const joinScreen = document.getElementById('join-screen');
const roomScreen = document.getElementById('room-screen');
const joinForm = document.getElementById('join-form');
const nameInput = document.getElementById('name-input');
const roomInput = document.getElementById('room-input');

const roomNameLabel = document.getElementById('room-name-label');
const presenceLabel = document.getElementById('presence-label');
const npTitle = document.getElementById('np-title');
const playerPlaceholder = document.getElementById('player-placeholder');

const searchForm = document.getElementById('search-form');
const searchInput = document.getElementById('search-input');
const searchResults = document.getElementById('search-results');

const playPauseBtn = document.getElementById('play-pause-btn');
const seekBar = document.getElementById('seek-bar');

const chatLog = document.getElementById('chat-log');
const chatForm = document.getElementById('chat-form');
const chatInput = document.getElementById('chat-input');
const typingIndicator = document.getElementById('typing-indicator');

/* ===== Join flow ===== */
joinForm.addEventListener('submit', (e) => {
  e.preventDefault();
  myName = nameInput.value.trim();
  roomCode = roomInput.value.trim().toUpperCase().replace(/\s+/g, '-');
  if (!myName || !roomCode) return;

  joinScreen.classList.add('hidden');
  roomScreen.classList.remove('hidden');
  roomNameLabel.textContent = roomCode;

  connectSocket();
});

function connectSocket() {
  socket = io();

  socket.on('connect', () => {
    socket.emit('join-room', { roomCode, name: myName });
  });

  socket.on('presence', ({ count, names }) => {
    presenceLabel.textContent = `${count} listening — ${names.join(', ')}`;
  });

  socket.on('system-message', (text) => addChatLine({ system: true, text }));

  socket.on('sync-state', ({ current, queue }) => {
    if (current && current.videoId) {
      loadTrack(current.videoId, current.title, current);
    }
  });

  socket.on('playback-control', ({ action, seekTime, updatedAt }) => {
    if (!player || !playerReady) return;
    suppressEvents = true;
    if (typeof seekTime === 'number') player.seekTo(seekTime, true);
    if (action === 'play') player.playVideo();
    if (action === 'pause') player.pauseVideo();
    setTimeout(() => (suppressEvents = false), 400);
  });

  socket.on('heartbeat-sync', ({ seekTime }) => {
    if (!player || !playerReady) return;
    const drift = Math.abs(player.getCurrentTime() - seekTime);
    if (drift > 1.2) {
      suppressEvents = true;
      player.seekTo(seekTime, true);
      setTimeout(() => (suppressEvents = false), 400);
    }
  });

  socket.on('queue-update', () => {
    // Reserved for a future queue UI — current build plays tracks instantly.
  });

  socket.on('chat-message', ({ name, text }) => {
    addChatLine({ name, text, me: name === myName });
  });

  let typingTimeout;
  socket.on('typing', ({ name, isTyping }) => {
    typingIndicator.textContent = isTyping ? `${name} is typing…` : '';
    clearTimeout(typingTimeout);
    if (isTyping) typingTimeout = setTimeout(() => (typingIndicator.textContent = ''), 3000);
  });
}

/* ===== YouTube player ===== */
function onYouTubeIframeAPIReady() {
  player = new YT.Player('yt-player', {
    height: '100%',
    width: '100%',
    playerVars: { playsinline: 1, rel: 0 },
    events: {
      onReady: () => {
        playerReady = true;
        if (pendingVideoId) {
          player.cueVideoById(pendingVideoId);
          pendingVideoId = null;
        }
      },
      onStateChange: onPlayerStateChange,
    },
  });
}
// YT API calls this global by name once the iframe script loads.
window.onYouTubeIframeAPIReady = onYouTubeIframeAPIReady;

function onPlayerStateChange(e) {
  if (suppressEvents) return;
  playPauseBtn.disabled = false;
  seekBar.disabled = false;

  if (e.data === YT.PlayerState.PLAYING) {
    playPauseBtn.textContent = '⏸';
    socket.emit('playback-control', { roomCode, action: 'play', seekTime: player.getCurrentTime() });
    startHeartbeat();
  } else if (e.data === YT.PlayerState.PAUSED) {
    playPauseBtn.textContent = '▶';
    socket.emit('playback-control', { roomCode, action: 'pause', seekTime: player.getCurrentTime() });
    stopHeartbeat();
  }
}

function startHeartbeat() {
  stopHeartbeat();
  heartbeatTimer = setInterval(() => {
    if (player && playerReady) {
      socket.emit('heartbeat-sync', { roomCode, seekTime: player.getCurrentTime() });
      seekBar.value = (player.getCurrentTime() / (player.getDuration() || 1)) * 100;
    }
  }, 3000);
}
function stopHeartbeat() {
  if (heartbeatTimer) clearInterval(heartbeatTimer);
}

function loadTrack(videoId, title, syncState) {
  playerPlaceholder.classList.add('hidden');
  npTitle.textContent = title || 'Untitled track';

  suppressEvents = true;
  if (playerReady) {
    player.loadVideoById(videoId, syncState && syncState.seekTime || 0);
    if (syncState && !syncState.isPlaying) {
      setTimeout(() => player.pauseVideo(), 500);
    }
  } else {
    pendingVideoId = videoId;
  }
  setTimeout(() => (suppressEvents = false), 800);
}

/* ===== Controls ===== */
playPauseBtn.addEventListener('click', () => {
  if (!player || !playerReady) return;
  const state = player.getPlayerState();
  if (state === YT.PlayerState.PLAYING) player.pauseVideo();
  else player.playVideo();
});

seekBar.addEventListener('change', () => {
  if (!player || !playerReady) return;
  const target = (seekBar.value / 100) * (player.getDuration() || 0);
  player.seekTo(target, true);
  socket.emit('playback-control', { roomCode, action: player.getPlayerState() === YT.PlayerState.PLAYING ? 'play' : 'pause', seekTime: target });
});

/* ===== Search ===== */
function extractVideoId(input) {
  const trimmed = input.trim();
  if (/^[a-zA-Z0-9_-]{11}$/.test(trimmed)) return trimmed;
  const patterns = [
    /(?:youtube\.com\/watch\?v=|youtu\.be\/|youtube\.com\/embed\/)([a-zA-Z0-9_-]{11})/,
  ];
  for (const p of patterns) {
    const m = trimmed.match(p);
    if (m) return m[1];
  }
  return null;
}

searchForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const query = searchInput.value.trim();
  if (!query) return;

  const directId = extractVideoId(query);
  if (directId) {
    playTrack(directId, 'Pasted track');
    searchInput.value = '';
    searchResults.innerHTML = '';
    return;
  }

  searchResults.innerHTML = '<p style="color:var(--muted);font-size:13px;">Searching…</p>';
  try {
    const res = await fetch(`/api/search?q=${encodeURIComponent(query)}`);
    const data = await res.json();

    if (data.noKey) {
      searchResults.innerHTML = `<p style="color:var(--muted);font-size:13px;">Text search isn't configured on this server. Paste a YouTube link instead — that always works.</p>`;
      return;
    }
    if (!data.results || data.results.length === 0) {
      searchResults.innerHTML = '<p style="color:var(--muted);font-size:13px;">No results. Try a YouTube link instead.</p>';
      return;
    }
    searchResults.innerHTML = '';
    data.results.forEach((r) => {
      const row = document.createElement('div');
      row.className = 'result-row';
      row.innerHTML = `<span>▶</span> ${escapeHtml(r.title)} <span>${escapeHtml(r.channel || '')}</span>`;
      row.addEventListener('click', () => {
        playTrack(r.videoId, r.title);
        searchResults.innerHTML = '';
        searchInput.value = '';
      });
      searchResults.appendChild(row);
    });
  } catch (err) {
    searchResults.innerHTML = '<p style="color:var(--muted);font-size:13px;">Search failed. Try a YouTube link instead.</p>';
  }
});

function playTrack(videoId, title) {
  socket.emit('play-track', { roomCode, videoId, title });
}

/* ===== Chat ===== */
chatForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const text = chatInput.value.trim();
  if (!text) return;
  socket.emit('chat-message', { roomCode, text });
  chatInput.value = '';
  socket.emit('typing', { roomCode, isTyping: false });
});

let typingDebounce;
chatInput.addEventListener('input', () => {
  socket.emit('typing', { roomCode, isTyping: true });
  clearTimeout(typingDebounce);
  typingDebounce = setTimeout(() => socket.emit('typing', { roomCode, isTyping: false }), 1500);
});

function addChatLine({ name, text, me, system }) {
  const line = document.createElement('div');
  if (system) {
    line.className = 'chat-msg system';
    line.textContent = text;
  } else {
    line.className = `chat-msg${me ? ' me' : ''}`;
    line.innerHTML = `<div class="who">${escapeHtml(name)}</div><div class="bubble">${escapeHtml(text)}</div>`;
  }
  chatLog.appendChild(line);
  chatLog.scrollTop = chatLog.scrollHeight;
}

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}
