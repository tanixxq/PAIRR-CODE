# PairCode

[Open PairCode](https://pairr-code.vercel.app/) · [Socket handlers](Backend/src/socket.js) · [Execution service](Backend/src/Services/executeServices.js)

PairCode is a full-stack real-time collaborative code editor built with React, Node.js, Express, MongoDB, Socket.IO, Monaco Editor, and Judge0. Join the same room code in two browser sessions to edit shared code, switch languages, pass custom standard input, see live presence and typing indicators, and run programs together.

## Features & Architecture

| Layer | Responsibility |
| --- | --- |
| **Auth & API** (`Backend/src/App.js`) | Express 5 REST API with Helmet security headers, normalized CORS allowlist, explicit `TRUST_PROXY` support, centralized JSON error handling, strict input validation, and rate limits on sensitive routes. |
| **Real-time Collaboration** (`Backend/src/socket.js`) | Socket.IO server with JWT handshake verification, server-authoritative room authorization, payload validation, multi-tab member removal with persistent rejoin blocking (`removedUsers`), room-switch cleanup, and debounced/ordered MongoDB persistence (`code`, `language`). |
| **Code Execution** (`Backend/src/Services/executeServices.js`) | Supports JavaScript, TypeScript, Python, Java, C++, C, and Go with 1-hour deduplicated language caching, configurable `JUDGE0_BASE_URL` (plus optional API key/host headers), bounded timeouts/deadlines, input/payload limits, and structured status/time/memory reporting. |
| **Health & Shutdown** | `GET /health` reports live MongoDB readiness (`200` / `503`). `SIGTERM`/`SIGINT` flushes pending room edits before closing Socket.IO and MongoDB. |
| **Frontend** (`Frontend/src/`) | React 19 + Vite 8 + React Router 7 + Monaco Editor. Verifies JWT session on startup via `GET /api/auth/me` (distinguishing `401` expiry from transient network errors), applies minimal prefix/suffix remote diffs via `executeEdits`, buffers `init-state` until Monaco mounts, and includes a mobile participant drawer and accessible form/toolbar labels. |

## Run Locally

Requires **Node.js 22.12+** and a running **MongoDB** instance.

```sh
git clone https://github.com/tanixxq/PAIRR-CODE.git
cd PAIRR-CODE
cp Backend/.env.example Backend/.env
cp Frontend/.env.example Frontend/.env
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

Paste the generated value into `JWT_SECRET` in `Backend/.env`.

### Environment Variables

**Backend (`Backend/.env`):**
- `PORT` — HTTP & Socket.IO port (default `3000`)
- `MONGO_URI` — MongoDB connection string (required)
- `JWT_SECRET` — Signing secret, 32+ random chars recommended (required)
- `FRONTEND_URL` — Allowed origin(s), comma-separated, trailing slashes normalized (default `http://localhost:5173`)
- `JUDGE0_BASE_URL` — Judge0 runner base URL (default `https://ce.judge0.com`)
- `JUDGE0_API_KEY`, `JUDGE0_API_HOST` — Optional RapidAPI/gateway auth headers
- `TRUST_PROXY` — Set to `1` behind a single reverse proxy (e.g. Render)

**Frontend (`Frontend/.env`):**
- `VITE_API_URL` — Backend API base including `/api` (e.g. `http://localhost:3000/api`)
- `VITE_SOCKET_URL` — Backend origin (e.g. `http://localhost:3000`)

### Start Dev Servers

```sh
# Terminal 1 — Backend
cd Backend
npm ci
npm run dev   # or: npm start

# Terminal 2 — Frontend
cd Frontend
npm ci
npm run dev
```

Open `http://localhost:5173` and check `http://localhost:3000/health`.

## Tests, Lint & Build

```sh
# Backend unit & Socket.IO integration tests (Node built-in test runner)
npm --prefix Backend test

# Frontend lint & production bundle
npm --prefix Frontend run lint
npm --prefix Frontend run build
```

GitHub Actions (`.github/workflows/ci.yml`) runs backend tests, frontend lint, and frontend build on pull requests and pushes to `main`.

## Known Limitations

- **Concurrency model:** Remote edits use minimal prefix/suffix diffs with `editor.executeEdits` to reduce cursor/undo resets, but concurrent editing is still last-write-wins (no CRDT/OT or live remote cursors).
- **Single-file room editor:** Each room edits one shared program buffer (`main`), not a multi-file workspace.
- **Public Judge0 availability:** The default public `https://ce.judge0.com` runner can experience rate limits or downtime (`502`/`530`). For reliable demos, configure a self-hosted or hosted Judge0 endpoint via `JUDGE0_BASE_URL` (and optional API key/host). Do not submit sensitive data to public runners.
- **Upstream Monaco/DOMPurify advisory:** `monaco-editor@0.58.0` currently bundles `dompurify@3.4.17` (2 `<3.5.0` `SAFE_FOR_TEMPLATES` advisories). Monitor future `monaco-editor` releases for an upgrade shipping `dompurify >= 3.5.0`.
- **Owner unban / room list UI:** Removed users are blocked from rejoining (`403` / `room-access-denied`), but there is no UI yet to re-allow a removed user or list previously joined rooms on the dashboard.
