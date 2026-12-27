# sse-socket.io

Global Socket.io hub for all SSE apps (Kanban, FocusFlow, Chatly, and future apps).

## How Auto-Sync Works
1. Every app repo keeps a single socket module at `socket-server/module.mjs` exporting `namespace` and `register(nsp, ctx)`.
2. `registry.json` lists each enabled app repo.
3. Each app repo includes `.github/workflows/sync-socket-hub.yml`, which calls Render's Deploy Hook whenever `socket-server/**` changes.
4. Render runs `npm run build` (`node sync.mjs && npm install`), pulls the latest `module.mjs` from every enabled repo, syntax-checks each file with `node --check`, and restarts cleanly with zero downtime.

## Setup (One-Time)
1. Push this repo to GitHub and deploy it on Render (using `render.yaml`).
2. In Render → **Settings → Deploy Hook**, copy the Deploy Hook URL.
3. In Render → **Environment**, set:
   - `CORS_ORIGINS` (comma-separated, e.g. `https://sse-kanban.vercel.app,https://chatly.vercel.app`)
   - `SOCKET_AUTH_SECRET` (shared secret, or per-app `SOCKET_AUTH_SECRET_KANBAN`, `SOCKET_AUTH_SECRET_FOCUSFLOW`)
   - `INTERNAL_EMIT_SECRET` (for server-to-socket `/internal/emit` calls)
   - `GITHUB_TOKEN` (only required if any registered app repo is private)
4. In each app repo (e.g. `sse-kanban`), add the GitHub Actions secret `RENDER_SOCKET_HUB_DEPLOY_HOOK`.
5. Point each app's client socket URL to its namespace:
   - Kanban: `https://<your-hub>.onrender.com/kanban`
   - FocusFlow: `https://<your-hub>.onrender.com/focusflow`
   - Chatly: `https://<your-hub>.onrender.com/chat`

## Adding a New App Later
1. Add `socket-server/module.mjs` and `.github/workflows/sync-socket-hub.yml` to the new app repo.
2. Set `"enabled": true` (or add a new entry) in `registry.json` and push once.
