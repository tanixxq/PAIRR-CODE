export const DEFAULT_FRONTEND_ORIGIN = "http://localhost:5173";

export const ALLOWED_LANGUAGES = new Set([
    "javascript",
    "typescript",
    "python",
    "java",
    "cpp",
    "c",
    "go"
]);

export const MAX_CODE_BYTES = 200 * 1024; // 200 KB
export const MAX_STDIN_BYTES = 64 * 1024; // 64 KB
export const DEFAULT_JUDGE0_BASE_URL = "https://ce.judge0.com";

export function normalizeOrigin(origin) {
    if (typeof origin !== "string") return "";
    return origin.trim().replace(/\/+$/, "");
}

export function parseAllowedOrigins(raw = process.env.FRONTEND_URL) {
    if (typeof raw !== "string" || !raw.trim()) {
        return [DEFAULT_FRONTEND_ORIGIN];
    }

    const origins = raw
        .split(",")
        .map(normalizeOrigin)
        .filter(Boolean);

    return origins.length > 0 ? origins : [DEFAULT_FRONTEND_ORIGIN];
}

export function createCorsOriginHandler(getOrigins = parseAllowedOrigins) {
    return (origin, callback) => {
        // Allow non-browser / same-origin requests without an Origin header.
        if (!origin) {
            return callback(null, true);
        }

        const allowed = getOrigins();
        const normalized = normalizeOrigin(origin);

        if (allowed.includes(normalized)) {
            return callback(null, true);
        }

        return callback(null, false);
    };
}

export function validateEnv(env = process.env) {
    const missing = [];

    if (!env.MONGO_URI || !env.MONGO_URI.trim()) {
        missing.push("MONGO_URI");
    }

    if (!env.JWT_SECRET || !env.JWT_SECRET.trim()) {
        missing.push("JWT_SECRET");
    }

    if (missing.length > 0) {
        throw new Error(
            `Missing required environment variable(s): ${missing.join(", ")}`
        );
    }

    if (env.JWT_SECRET.trim().length < 32) {
        console.warn(
            "Warning: JWT_SECRET is shorter than 32 characters; use a stronger random secret in production."
        );
    }
}
