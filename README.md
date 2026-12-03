# Pocket Doodle

A multiplayer draw-and-guess game built phone-first.

**Play now: https://pocket-doodle.onrender.com**: open it on your phone, create a room and share the invite.

## Put it online permanently

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/KwinBee-Admin/pocket-doodle)

Render's free plan runs the server (WebSockets included) using [`render.yaml`](render.yaml). Every push to `main` redeploys it. The site's own address becomes the invite link automatically.

Free-plan notes: after ~15 minutes with nobody connected the server sleeps, and the first visit then takes about a minute to wake it. Waking up or redeploying ends any games in progress.

## Run it on your computer

```
npm install
npm run online
```

`npm run online` starts the game and opens a free Cloudflare link (`https://….trycloudflare.com`) that **works from anywhere**, including mobile data and other Wi-Fi networks. It's printed in the window with a QR code. Create a room and the lobby's invite link and QR code use that online link automatically.

- The link works only while that window stays open, so keep this computer on and awake.
- You get a **new link each time** you start it, so share the room's invite again after a restart.
- It needs [`cloudflared`](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/) installed.

Use `npm start` for same-Wi-Fi only (no online link). It prints `http://192.168.x.x:3000` for phones on your network.

For a permanent link that doesn't need your computer on, deploy this folder to any Node host (Render, Railway, Fly.io…). It reads `PORT` from the environment; set `PUBLIC_URL` to the site's address so invites use it.

Over https you also get the native share sheet and the "keep screen awake" feature.

## What's made for phones

- **The board stays visible when the keyboard opens.** The layout follows the visible screen area, and the score strip hides on short screens.
- **No accidental zoom, scroll or pull-to-refresh while drawing.** One finger draws; a second finger is ignored.
- **Big tap targets.** 18-colour palette, brush / eraser / fill / size / undo / clear, and word choices as large buttons.
- **The keyboard stays open after sending a guess**, with no autocorrect or auto-capitals messing up guesses.
- **Survives lock screen and app switching.** It reconnects automatically and you keep your seat, score and turn for 2 minutes. A host who reloads stays host.
- **The drawing is the same on every screen size** because all phones share one 800×600 coordinate space.
- **Portrait and landscape layouts.** Landscape puts the board on the left and tools/chat on the right.
- **Feedback:** vibration on your turn and on a correct guess (Android), small sound effects (mute in the ⋮ menu), "so close!" hints for near-misses, and emoji reactions instead of typing.
- **Installable:** "Add to Home Screen" opens it full-screen like an app.

## Game rules

- Each round, everyone draws once. The drawer picks one of several words (auto-picks after 15s).
- Guessers type in the chat. Faster guesses score more, and the drawer earns points for each correct guess.
- Letters are revealed as hints over time. Players who already guessed can only chat among themselves, and the drawer can't type the word.
- The host can set rounds, draw time, word choices, hints, and custom words (optionally only custom words). The host can also remove players in the lobby.
