# TwinTune — listen together, for free

A tiny two-person "listen together" app: type the same room name on both devices, search or paste a YouTube link, and playback + a live chat panel stay in sync between you and your partner.

- No sign-up, no database, no accounts.
- Audio comes from YouTube's own player (via their embeddable IFrame API), so there's no copyright or licensing issue — you're not hosting or redistributing any audio yourself.
- Real-time sync and chat run over Socket.io.

## Run it locally

```bash
npm install
npm start
```

Then open `http://localhost:3000` in two browser tabs (or two devices on the same network, using your computer's local IP) to test.

## Put it online for free (so you and your partner can use it from anywhere)

The simplest free path is **Render**:

1. Push this folder to a new GitHub repo.
2. Go to [render.com](https://render.com) → New → Web Service → connect your repo.
3. Build command: `npm install`. Start command: `npm start`.
4. Choose the **Free** instance type. Deploy.
5. Render gives you a URL like `https://twintune.onrender.com` — share that with your partner.

Note: Render's free tier sleeps after 15 minutes of no traffic and takes ~30–50 seconds to wake back up on the next visit. That's the trade-off for $0 — Railway and Fly.io have similar free-tier behavior. If that annoys you, a $5–7/month "always on" tier removes the sleep, but it's not required.

Alternatives that also work the same way: **Railway**, **Fly.io**, **Cyclic**, or a small **Oracle Cloud Free Tier** VM if you want it always-on for genuinely $0.

## Optional: enable text search

Right now, without any setup, you add songs by pasting a YouTube link (right-click a video → Copy link). That always works.

If you'd rather type "search a song by name," you can enable it for free:

1. Create a Google Cloud project → enable the **YouTube Data API v3**.
2. Create an API key (free tier: 10,000 units/day — a search costs 100 units, so ~100 searches/day free).
3. Set it as an environment variable on your host: `YOUTUBE_API_KEY=your_key_here`.
4. Redeploy. The search box will now return results instead of asking for a pasted link.

## How the sync works

- Whoever picks a track broadcasts it to the room; both players load the same video ID.
- Play/pause/seek actions broadcast instantly to the other person.
- Every 3 seconds while playing, the "driving" client sends its exact timestamp, and if the other client has drifted more than ~1.2 seconds, it silently re-syncs. This handles the normal drift from network lag or ad delays without needing anything fancier.

## Project structure

```
server.js          Express + Socket.io backend (rooms, sync, chat, search proxy)
public/index.html  App shell — join screen + room screen
public/style.css   Visual design
public/app.js       Frontend logic — YouTube player, socket events, UI
```
