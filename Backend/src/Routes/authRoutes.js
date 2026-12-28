import express from "express";
import { rateLimit } from "express-rate-limit";
import { register, login, me, changeUsername } from "../Controllers/authController.js";
import { protect } from "../Middleware/authMiddleware.js";

const router = express.Router();

const registerLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
        message: "Too many registration attempts. Please try again later.",
        errorType: "rate_limit"
    }
});

const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 15,
    skipSuccessfulRequests: true,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
        message: "Too many failed login attempts. Please try again later.",
        errorType: "rate_limit"
    }
});

const usernameLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 20,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => req.userId || "anonymous",
    message: {
        message: "Too many username updates. Please try again later.",
        errorType: "rate_limit"
    }
});

router.post("/register", registerLimiter, register);
router.post("/login", loginLimiter, login);
router.patch("/username", protect, usernameLimiter, changeUsername);
router.get("/me", protect, me);

export default router;
