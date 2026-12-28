import express from "express";
import cors from "cors";
import helmet from "helmet";
import mongoose from "mongoose";
import authRoutes from "./Routes/authRoutes.js";
import roomRoutes from "./Routes/roomRoutes.js";
import executeRoutes from "./Routes/executeRoutes.js";
import { createCorsOriginHandler, parseAllowedOrigins } from "./config/env.js";
import { errorHandler, notFoundHandler } from "./Middleware/errorMiddleware.js";
import { createRoomExecutionCoordinator } from "./Services/roomExecutionCoordinator.js";

const app = express();

app.locals.executionCoordinator = createRoomExecutionCoordinator();

app.disable("x-powered-by");

// Configure reverse proxy trust explicitly via TRUST_PROXY (e.g. "1" on Render).
const trustProxyRaw = process.env.TRUST_PROXY;
if (trustProxyRaw === "true") {
    app.set("trust proxy", true);
} else if (trustProxyRaw && /^\d+$/.test(trustProxyRaw)) {
    app.set("trust proxy", Number(trustProxyRaw));
}

app.use(
    helmet({
        crossOriginResourcePolicy: { policy: "cross-origin" }
    })
);

app.use(
    cors({
        origin: createCorsOriginHandler(parseAllowedOrigins)
    })
);

app.use(express.json({ limit: "300kb" }));

app.get("/", (req, res) => {
    res.json({
        message: "PAIRCODE API is running 🚀"
    });
});

app.get("/health", (req, res) => {
    const dbReady = mongoose.connection.readyState === 1;
    res.status(dbReady ? 200 : 503).json({
        status: dbReady ? "ok" : "degraded",
        database: dbReady ? "connected" : "disconnected",
        uptimeSeconds: Math.floor(process.uptime())
    });
});

app.use("/api/auth", authRoutes);
app.use("/api/rooms", roomRoutes);
app.use("/api/execute", executeRoutes);

app.use(notFoundHandler);
app.use(errorHandler);

export default app;
