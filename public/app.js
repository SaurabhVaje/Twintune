/* ===== State ===== */
let socket = null;
let player = null;
let playerReady = false;
let roomCode = '';
let myName = '';
let pendingVideoId = null; // if user picks a track before the YT API has finished loading
let suppressEvents = false; // true while we're applying a remote sync, to avoid echo loops
let heartbeatTimer = null;
let otherMembers = []; // [{ id, name }] — everyone else currently in the room

/* ===== Screen share state ===== */
let localShareStream = null;
let isSharing = false;
const peerConnections = {}; // remoteSocketId -> RTCPeerConnection
const RTC_CONFIG = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    // Free TURN relay (Open Relay Project) — needed when devices are on
    // different networks (e.g. one on wifi, one on mobile data), since
    // STUN alone often can't get through carrier-grade NAT on cellular.
    {
      urls: 'turn:openrelay.metered.ca:80',
      username: 'openrelayproject',
      credential: 'openrelayproject',
    },
    {
      urls: 'turn:openrelay.metered.ca:443',
      username: 'openrelayproject',
      credential: 'openrelayproject',
    },
    {
      urls: 'turn:openrelay.metered.ca:443?transport=tcp',
      username: 'openrelayproject',
      credential: 'openrelayproject',
    },
  ],
};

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
const queueList = document.getElementById('queue-list');
const reactionLayer = document.getElementById('reaction-layer');

const playPauseBtn = document.getElementById('play-pause-btn');
const seekBar = document.getElementById('seek-bar');

const chatLog = document.getElementById('chat-log');
const chatForm = document.getElementById('chat-form');
const chatInput = document.getElementById('chat-input');
const typingIndicator = document.getElementById('typing-indicator');

const shareBtn = document.getElementById('share-screen-btn');
const shareOverlay = document.getElementById('screen-share-overlay');
const remoteVideo = document.getElementById('remote-screen-video');
const shareBanner = document.getElementById('share-banner');
const closeShareBtn = document.getElementById('close-share-btn');
const unmuteShareBtn = document.getElementById('unmute-share-btn');
const shareStatus = document.getElementById('share-status');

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

  socket.on('presence', ({ count, members }) => {
    otherMembers = members.filter((m) => m.id !== socket.id);
    const names = members.map((m) => m.name);
    presenceLabel.textContent = `${count} listening — ${names.join(', ')}`;
    // If we're already sharing, connect to anyone new who just joined.
    if (isSharing) {
      otherMembers.forEach((m) => {
        if (!peerConnections[m.id]) startShareToPeer(m.id);
      });
    }
  });

  socket.on('system-message', (text) => addChatLine({ system: true, text }));

  socket.on('sync-state', ({ current, queue }) => {
    if (current && current.videoId) {
      loadTrack(current.videoId, current.title, current);
    } else {
      npTitle.textContent = 'Nothing yet';
      playerPlaceholder.classList.remove('hidden');
    }
    renderQueue(queue || []);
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

  socket.on('queue-update', (queue) => renderQueue(queue));

  socket.on('reaction', ({ emoji }) => spawnFloatingEmoji(emoji));

  socket.on('chat-message', ({ name, text }) => {
    addChatLine({ name, text, me: name === myName });
  });

  let typingTimeout;
  socket.on('typing', ({ name, isTyping }) => {
    typingIndicator.textContent = isTyping ? `${name} is typing…` : '';
    clearTimeout(typingTimeout);
    if (isTyping) typingTimeout = setTimeout(() => (typingIndicator.textContent = ''), 3000);
  });

  socket.on('screen-share-signal', async ({ fromId, fromName, signal }) => {
    let pc = peerConnections[fromId];

    if (signal.type === 'offer') {
      // Someone is sharing their screen with us — set up a receive-only connection.
      pc = createPeerConnection(fromId);
      await pc.setRemoteDescription(new RTCSessionDescription(signal));
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      socket.emit('screen-share-signal', { targetId: fromId, signal: pc.localDescription });
      shareBanner.textContent = `${fromName} is sharing their screen`;
      shareOverlay.classList.remove('hidden');
      closeShareBtn.classList.remove('hidden');
    } else if (signal.type === 'answer' && pc) {
      await pc.setRemoteDescription(new RTCSessionDescription(signal));
    } else if (signal.candidate && pc) {
      try { await pc.addIceCandidate(signal.candidate); } catch (e) { /* benign if late */ }
    }
  });

  socket.on('screen-share-started', ({ fromName }) => {
    addChatLine({ system: true, text: `${fromName} started sharing their screen.` });
  });

  socket.on('screen-share-stopped', ({ fromId }) => {
    if (peerConnections[fromId]) {
      peerConnections[fromId].close();
      delete peerConnections[fromId];
    }
    shareOverlay.classList.add('hidden');
    closeShareBtn.classList.add('hidden');
    remoteVideo.srcObject = null;
    remoteVideo.muted = true;
    unmuteShareBtn.textContent = '🔇 Tap to unmute';
    shareStatus.textContent = '';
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
  } else if (e.data === YT.PlayerState.ENDED) {
    stopHeartbeat();
    socket.emit('track-ended', { roomCode });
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
      row.innerHTML = `
        <span class="row-text">▶ ${escapeHtml(r.title)} <span class="row-channel">${escapeHtml(r.channel || '')}</span></span>
        <button type="button" class="row-play" title="Play now">Play now</button>
        <button type="button" class="row-queue" title="Add to queue">+ Queue</button>
      `;
      row.querySelector('.row-play').addEventListener('click', (e) => {
        e.stopPropagation();
        playTrack(r.videoId, r.title);
        searchResults.innerHTML = '';
        searchInput.value = '';
      });
      row.querySelector('.row-queue').addEventListener('click', (e) => {
        e.stopPropagation();
        socket.emit('add-to-queue', { roomCode, videoId: r.videoId, title: r.title });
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

/* ===== Queue ===== */
function renderQueue(queue) {
  if (!queue || queue.length === 0) {
    queueList.innerHTML = '<p class="queue-empty">Nothing queued — search or paste a link above.</p>';
    return;
  }
  queueList.innerHTML = '';
  queue.forEach((item, i) => {
    const row = document.createElement('div');
    row.className = 'queue-row';
    row.innerHTML = `
      <span class="qnum">${i + 1}</span>
      <span class="qtitle">${escapeHtml(item.title || 'Untitled')}</span>
      <span class="qadded">${escapeHtml(item.addedBy || '')}</span>
      <button type="button" class="qremove" title="Remove">✕</button>
    `;
    row.querySelector('.qremove').addEventListener('click', () => {
      socket.emit('remove-from-queue', { roomCode, index: i });
    });
    queueList.appendChild(row);
  });
}

/* ===== Reactions ===== */
document.querySelectorAll('.reaction-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const emoji = btn.dataset.emoji;
    socket.emit('reaction', { roomCode, emoji });
    spawnFloatingEmoji(emoji);
  });
});

function spawnFloatingEmoji(emoji) {
  const el = document.createElement('span');
  el.className = 'floating-emoji';
  el.textContent = emoji;
  el.style.left = `${10 + Math.random() * 80}%`;
  reactionLayer.appendChild(el);
  setTimeout(() => el.remove(), 2700);
}

/* ===== Screen share ===== */
function createPeerConnection(remoteId) {
  const pc = new RTCPeerConnection(RTC_CONFIG);
  peerConnections[remoteId] = pc;

  pc.onicecandidate = (e) => {
    if (e.candidate) {
      socket.emit('screen-share-signal', { targetId: remoteId, signal: { candidate: e.candidate } });
    }
  };

  pc.ontrack = (e) => {
    remoteVideo.srcObject = e.streams[0];
    // Muted autoplay is allowed by browsers without a click; unmuted often isn't.
    // Force play explicitly so the frame actually renders even if the promise
    // needs a moment, and don't let a rejected play() leave the video blank.
    remoteVideo.play().catch((err) => console.warn('Video play() blocked, waiting for tap:', err));
  };

  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'connected') {
      shareStatus.textContent = '';
    } else if (['disconnected', 'failed'].includes(pc.connectionState)) {
      shareStatus.textContent = 'Connection dropped — this can happen on strict wifi/VPNs. Try reconnecting or switching networks.';
    }
    if (['disconnected', 'failed', 'closed'].includes(pc.connectionState)) {
      delete peerConnections[remoteId];
    }
  };

  // Safari (including iOS) is inconsistent about firing connectionState,
  // so track iceConnectionState too for reliable status feedback.
  pc.oniceconnectionstatechange = () => {
    if (pc.iceConnectionState === 'checking') {
      shareStatus.textContent = 'Connecting…';
    } else if (['connected', 'completed'].includes(pc.iceConnectionState)) {
      shareStatus.textContent = '';
    } else if (pc.iceConnectionState === 'failed') {
      shareStatus.textContent = "Couldn't connect — try again, or make sure you're not on a restricted network.";
    }
  };

async function startShareToPeer(remoteId) {
  const pc = createPeerConnection(remoteId);
  localShareStream.getTracks().forEach((track) => pc.addTrack(track, localShareStream));
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  socket.emit('screen-share-signal', { targetId: remoteId, signal: pc.localDescription });
}

async function startScreenShare() {
  try {
    localShareStream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
  } catch (err) {
    return; // user cancelled the share picker — nothing to do
  }

  isSharing = true;
  shareBtn.textContent = 'Stop sharing';
  shareBtn.classList.add('sharing');
  socket.emit('screen-share-started', { roomCode });

  otherMembers.forEach((m) => startShareToPeer(m.id));

  // If the user clicks the browser's own native "Stop sharing" control,
  // catch that the same way as clicking our button.
  localShareStream.getVideoTracks()[0].addEventListener('ended', stopScreenShare);
}

function stopScreenShare() {
  if (localShareStream) {
    localShareStream.getTracks().forEach((t) => t.stop());
    localShareStream = null;
  }
  Object.keys(peerConnections).forEach((id) => {
    peerConnections[id].close();
    delete peerConnections[id];
  });
  isSharing = false;
  shareBtn.textContent = 'Share screen';
  shareBtn.classList.remove('sharing');
  socket.emit('screen-share-stopped', { roomCode });
}

shareBtn.addEventListener('click', () => {
  if (isSharing) stopScreenShare();
  else startScreenShare();
});

closeShareBtn.addEventListener('click', () => {
  // Viewer-side: just hide the overlay locally, doesn't stop the sharer.
  shareOverlay.classList.add('hidden');
  closeShareBtn.classList.add('hidden');
});

unmuteShareBtn.addEventListener('click', () => {
  remoteVideo.muted = !remoteVideo.muted;
  unmuteShareBtn.textContent = remoteVideo.muted ? '🔇 Tap to unmute' : '🔊 Mute';
  if (!remoteVideo.muted) remoteVideo.play().catch(() => {});
});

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
