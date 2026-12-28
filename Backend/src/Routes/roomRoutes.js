import express from "express";
import { rateLimit } from "express-rate-limit";
import { create, join } from "../Controllers/roomController.js";
import { protect } from "../Middleware/authMiddleware.js";

const router = express.Router();

const createRoomLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 20,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => req.userId || "anonymous",
    message: {
        message: "Too many rooms created. Please try again later.",
        errorType: "rate_limit"
    }
});

const joinRoomLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => req.userId || "anonymous",
    message: {
        message: "Too many room join attempts. Please try again later.",
        errorType: "rate_limit"
    }
});

router.post("/create", protect, createRoomLimiter, create);
router.post("/join", protect, joinRoomLimiter, join);

export default router;
