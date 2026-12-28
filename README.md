# PairCode

[Open PairCode](https://pairr-code.vercel.app/) · [Socket server](Backend/src/socket.js) · [Execution coordinator](Backend/src/Services/roomExecutionCoordinator.js) · [Judge0 service](Backend/src/Services/executeServices.js)

PairCode is a full-stack real-time collaborative code editor built with React, Node.js, Express, MongoDB, Socket.IO, Monaco Editor, and Judge0. Create a **public** or **private** room, share its 6-character code, edit together in the same buffer, track per-user typing presence, and run programs together with shared results.

## Features & Architecture

| Layer | Responsibility |
| --- | --- |
| **Auth & Security** (`Backend/src/App.js`, `src/Middleware/`) | Express 5 REST API with Helmet headers, normalized CORS allowlist, explicit `TRUST_PROXY` support, centralized JSON error handling, strict type/format input validation, `bcryptjs` hashing, `7d` JWT auth, and per-IP/per-user rate limiting on auth, room, request-management, and execution endpoints. |
| **Public & Private Rooms** (`Backend/src/Services/roomServices.js`) | `crypto.randomInt` 6-character room codes (backward-compatible with existing 5-character rooms). Creators choose `public` or `private` visibility (legacy rooms default to `public`). Private rooms use persistent MongoDB `pendingRequests` with atomic owner-only `Accept`/`Reject` endpoints and real-time Dashboard notifications that auto-navigate approved requesters (reconciled via `GET /api/rooms/:roomCode/request-status` after refreshes or missed events). |
| **Immutable Ownership & Membership** (`Backend/src/Models/Room.js`, `src/socket.js`) | `createdBy` is `immutable: true` and ownership is strictly derived server-side. Multi-tab connections are grouped by unique `userId` with active session counts. Voluntary departure (`POST /api/rooms/:roomCode/leave`) revokes membership without banning; owner removal (`remove-member`) revokes all tabs and records a ban in `removedUsers`. Removed users (public or private) may request re-entry, which requires explicit owner approval before access is restored. |
| **Real-time Collaboration** (`Backend/src/socket.js`, `Frontend/src/Pages/RoomEditor.jsx`) | JWT-verified Socket.IO handshake, reactive `useSocket` (`autoConnect: false`) lifecycle safe under React StrictMode, server-authoritative room authorization on every event, payload validation, room-switch cleanup, debounced/ordered MongoDB persistence (`code`, `language`), minimal prefix/suffix remote edits via `executeEdits`, per-user sidebar `typing…` indicators (deduplicated server- and client-side), and per-language Monaco models (`key` + `path`) to prevent stale JS/TS worker markers on Java/Python/C/C++/Go buffers. |
| **Shared Room Execution** (`Backend/src/Services/roomExecutionCoordinator.js`, `executeServices.js`) | Supports JavaScript, TypeScript, Python, Java, C++, C, and Go. Server validates room membership before executing, enforces one active run per room (`409` on concurrent attempts), broadcasts `execution-started` and server-authoritative `execution-result` (clamped to 64 KB per stream), keeps predefined `stdin` private by default (opt-in `Share input with room`), labels cached results on refresh as `Previous result` (never auto-executing), guards against stale out-of-order results, and distinguishes compiler, runtime, timeout, rate-limit, and provider errors. |
| **Terminal-style I/O Console** (`Frontend/src/Pages/RoomEditor.jsx`) | Explicit `Run code`, `Run with input` (opens and focuses multiline `stdin` without submitting), and `Console` toggle; `Clear input`, `Copy output`, `Clear output`; `Ctrl/Cmd+Enter` submit shortcut; `stdout` and `stderr` shown together when both exist; clear note that shared output reveals anything printed by a program (including echoed input). |
| **Health, Shutdown & CI** | `GET /health` reports live MongoDB readiness (`200` / `503`). `SIGTERM`/`SIGINT` flushes pending room edits before closing Socket.IO and MongoDB. GitHub Actions (`.github/workflows/ci.yml`) runs backend tests, frontend lint, and production build on PRs and pushes to `main`. |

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

## Testing, Lint & Build

```sh
# Backend automated test suite (Node built-in test runner)
npm --prefix Backend test

# Frontend ESLint & production bundle
npm --prefix Frontend run lint
npm --prefix Frontend run build

# Production dependency audits
npm --prefix Backend audit --omit=dev
npm --prefix Frontend audit --omit=dev
```

## Known Limitations

- **Concurrency model:** Remote edits use minimal prefix/suffix diffs with `editor.executeEdits` to reduce cursor and undo disruption, but concurrent editing is still last-write-wins (no CRDT/OT or live remote cursors).
- **Single-file room editor:** Each room edits one shared program buffer (`main.<ext>`), not a multi-file workspace.
- **Public Judge0 availability:** The default public `https://ce.judge0.com` runner can experience transient rate limits or downtime (`502`/`530`). For reliable recruiter demos, point `JUDGE0_BASE_URL` (and optional `JUDGE0_API_KEY` / `JUDGE0_API_HOST`) to a self-hosted or hosted Judge0 instance. Never submit sensitive data to public runners.
- **Predefined stdin (not interactive):** Judge0 executes with predefined `stdin` sent before execution begins — interactive prompts waiting for live mid-run keystrokes are not supported.
- **Shared output visibility:** Execution output is broadcast to everyone in the room; even when `Share input with room` is unchecked, anything the program prints (including echoed input) will be visible to all participants.
- **Upstream Monaco/DOMPurify advisory:** `monaco-editor@0.58.0` (latest on npm) currently bundles `dompurify@3.4.17` with two `<3.5.0` `SAFE_FOR_TEMPLATES` advisories. Monitor upstream `monaco-editor` releases for an upgrade bundling `dompurify >= 3.5.0`.
- **Dashboard room history:** There is no dashboard list yet for previously joined rooms; rejoin rooms using their room code.
