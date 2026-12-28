import express from "express";
import { rateLimit } from "express-rate-limit";
import { run } from "../Controllers/executeController.js";
import { protect } from "../Middleware/authMiddleware.js";

const router = express.Router();

const executeLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 10,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => req.userId || "anonymous",
    message: {
        message: "Too many execution requests. Please wait a minute before running again.",
        errorType: "rate_limit"
    }
});

router.post("/", protect, executeLimiter, run);

export default router;
