# Last Card - multiplayer Uno-style game

A small Node.js server (one dependency: `ws`) that runs the game rules and
rooms, plus a single-page browser client. Players join with a 4-letter code or
an invite link. Computer players can fill empty seats. Hands are private: the
server only sends you your own cards.

## Run it on your computer

    npm install
    npm start

Open http://localhost:3000 in two browser windows to try it.

## Put it on the internet

You need a host that runs Node and supports WebSockets. All of these work.

### Option A: Render (easiest, has a free tier)
1. Create a free account at https://github.com and make a new repository.
   Upload all files in this folder (not `node_modules`).
2. Create a free account at https://render.com and click New > Web Service.
3. Connect the GitHub repository.
4. Settings: Runtime = Node, Build Command = `npm install`, Start Command = `npm start`.
5. Click Create. After a minute you get a URL like https://last-card.onrender.com.
   Send it to your friends.

(A `render.yaml` is included, so "New > Blueprint" also works.)
Free Render services go to sleep after about 15 minutes without visitors, so the
first visit may take about 30 seconds to wake. Rooms live in memory, so a
restart clears them. Paid plans stay awake.

### Option B: Railway or Fly.io
- Railway: New Project > Deploy from GitHub repo. It detects Node automatically.
- Fly.io: install `flyctl`, run `fly launch` in this folder (the included
  Dockerfile is used), then `fly deploy`.

### Option C: Any VPS
    npm install --omit=dev
    PORT=8080 node server.js
Put it behind HTTPS with a reverse proxy (Caddy or nginx) and make sure
WebSocket upgrade is enabled for the `/ws` path.

## Good to know
- Uses `wss://` automatically when your site is on HTTPS.
- If a player's connection drops, they can reload and rejoin the same seat.
  After 5 seconds of absence, a computer plays their turn. After 90 seconds
  the seat becomes a computer player for good.
- Everything is in memory: no database, no accounts, no scores saved.
- Single server only. To run several servers, players in a room must all reach
  the same one.
- Health check URL: `/healthz`.
- Limits (edit at the top of `server.js`): 6 players per room, 500 rooms.

## Files
- `server.js` - rules, rooms, WebSocket server, static file serving
- `public/index.html` - the whole game screen and the rules guide
