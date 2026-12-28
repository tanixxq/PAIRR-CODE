import express from "express";
import { rateLimit } from "express-rate-limit";
import {
    approveRequest,
    create,
    getRequestStatus,
    getRequests,
    join,
    leave,
    rejectRequest
} from "../Controllers/roomController.js";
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

const manageRequestsLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 60,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => req.userId || "anonymous",
    message: {
        message: "Too many request management actions. Please try again later.",
        errorType: "rate_limit"
    }
});

router.post("/create", protect, createRoomLimiter, create);
router.post("/join", protect, joinRoomLimiter, join);
router.post("/:roomCode/leave", protect, leave);
router.get("/:roomCode/request-status", protect, manageRequestsLimiter, getRequestStatus);
router.get("/:roomCode/requests", protect, manageRequestsLimiter, getRequests);
router.post("/:roomCode/requests/:userId/approve", protect, manageRequestsLimiter, approveRequest);
router.post("/:roomCode/requests/:userId/reject", protect, manageRequestsLimiter, rejectRequest);

export default router;
