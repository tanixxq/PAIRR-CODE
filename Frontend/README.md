# PairCode web client

See the [local setup guide](../README.md#run-locally) for API and database configuration.

Copy [.env.example](.env.example) to `.env` before starting the client. Vite exposes `VITE_*` values to the browser, so use public endpoints only.

| Command | Purpose |
| --- | --- |
| `npm ci` | Install locked dependencies |
| `npm run dev` | Start the development server |
| `npm run lint` | Run ESLint |
| `npm run build` | Build the production bundle |
| `npm run preview` | Preview the build locally |

[Client configuration](src/config.js) keeps the HTTP API base and Socket.IO origin separate. [RoomEditor](src/Pages/RoomEditor.jsx) handles the collaborative editing interface.
