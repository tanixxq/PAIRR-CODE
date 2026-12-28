import "dotenv/config";

import http from "http";
import mongoose from "mongoose";
import app from "./src/App.js";
import { connectDB } from "./src/config/db.js";
import { validateEnv } from "./src/config/env.js";
import { attachSocketServer } from "./src/socket.js";

const PORT = process.env.PORT || 3000;

async function startServer() {
    validateEnv();
    await connectDB();

    const server = http.createServer(app);
    const socketHandle = attachSocketServer(server, {
        executionCoordinator: app.locals.executionCoordinator
    });
    const { io, flushAll } = socketHandle;
    app.locals.socketControls = {
        revokeUserFromRoom: socketHandle.revokeUserFromRoom,
        notifyOwnerJoinRequest: socketHandle.notifyOwnerJoinRequest,
        notifyRequestDecided: socketHandle.notifyRequestDecided
    };

    let shuttingDown = false;
    const shutdown = (signal) => {
        if (shuttingDown) return;
        shuttingDown = true;
        console.log(`${signal} received, shutting down gracefully...`);

        // Flush pending room state writes before closing Socket.IO and MongoDB.
        Promise.resolve(flushAll())
            .catch((error) => {
                console.error("Error flushing room state:", error.message);
            })
            .finally(() => {
                io.close(async () => {
                    try {
                        await mongoose.connection.close();
                        process.exit(0);
                    } catch (error) {
                        console.error("Error closing database connection:", error.message);
                        process.exit(1);
                    }
                });
            });

        setTimeout(() => {
            process.exit(1);
        }, 10000).unref();
    };

    process.on("SIGTERM", () => shutdown("SIGTERM"));
    process.on("SIGINT", () => shutdown("SIGINT"));

    server.listen(PORT, () => {
        console.log(`PAIRCODE server running on port ${PORT}`);
    });
}

startServer().catch((error) => {
    console.error("Failed to start server:", error.message);
    process.exit(1);
});
