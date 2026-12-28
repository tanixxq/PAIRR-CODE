import { AppError } from "./AppError.js";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const USERNAME_RE = /^[a-zA-Z0-9._-]+$/;
const ROOM_CODE_RE = /^[A-Z0-9]{4,16}$/;

export function validateRegisterInput(body) {
    const { username, email, password } = body && typeof body === "object" ? body : {};

    if (typeof username !== "string" || typeof email !== "string" || typeof password !== "string") {
        throw new AppError("Username, email, and password must be strings", 400, {
            errorType: "validation_error",
            expose: true
        });
    }

    const cleanUsername = username.trim();
    const cleanEmail = email.trim().toLowerCase();

    if (cleanUsername.length < 3 || cleanUsername.length > 20 || !USERNAME_RE.test(cleanUsername)) {
        throw new AppError(
            "Username must be 3–20 characters and contain only letters, numbers, '.', '_', or '-'",
            400,
            { errorType: "validation_error", expose: true }
        );
    }

    if (!cleanEmail || cleanEmail.length > 254 || !EMAIL_RE.test(cleanEmail)) {
        throw new AppError("Please provide a valid email address", 400, {
            errorType: "validation_error",
            expose: true
        });
    }

    if (password.length < 8 || password.length > 128) {
        throw new AppError("Password must be between 8 and 128 characters", 400, {
            errorType: "validation_error",
            expose: true
        });
    }

    return { username: cleanUsername, email: cleanEmail, password };
}

export function validateLoginInput(body) {
    const { email, password } = body && typeof body === "object" ? body : {};

    if (typeof email !== "string" || typeof password !== "string") {
        throw new AppError("Email and password are required", 400, {
            errorType: "validation_error",
            expose: true
        });
    }

    const cleanEmail = email.trim().toLowerCase();
    if (!cleanEmail || !password) {
        throw new AppError("Email and password are required", 400, {
            errorType: "validation_error",
            expose: true
        });
    }

    if (cleanEmail.length > 254 || password.length > 128) {
        throw new AppError("Invalid email or password", 401, {
            errorType: "auth_error",
            expose: true
        });
    }

    return { email: cleanEmail, password };
}

export function validateUsernameInput(body) {
    const { username } = body && typeof body === "object" ? body : {};

    if (typeof username !== "string") {
        throw new AppError("Username is required", 400, {
            errorType: "validation_error",
            expose: true
        });
    }

    const cleanUsername = username.trim();
    if (cleanUsername.length < 3 || cleanUsername.length > 20 || !USERNAME_RE.test(cleanUsername)) {
        throw new AppError(
            "Username must be 3–20 characters and contain only letters, numbers, '.', '_', or '-'",
            400,
            { errorType: "validation_error", expose: true }
        );
    }

    return cleanUsername;
}

export function validateRoomName(name) {
    if (name === undefined || name === null) {
        return "";
    }
    if (typeof name !== "string") {
        throw new AppError("Room name must be a string", 400, {
            errorType: "validation_error",
            expose: true
        });
    }
    const clean = name.trim();
    if (clean.length > 60) {
        throw new AppError("Room name must be 60 characters or fewer", 400, {
            errorType: "validation_error",
            expose: true
        });
    }
    return clean;
}

export function validateRoomCodeInput(roomCode) {
    if (typeof roomCode !== "string") {
        throw new AppError("Room code is required", 400, {
            errorType: "validation_error",
            expose: true
        });
    }

    const clean = roomCode.trim().toUpperCase();
    if (!ROOM_CODE_RE.test(clean)) {
        throw new AppError("Invalid room code format", 400, {
            errorType: "validation_error",
            expose: true
        });
    }

    return clean;
}

export function validateVisibility(visibility) {
    if (visibility === undefined || visibility === null || visibility === "") {
        return "public";
    }
    if (visibility !== "public" && visibility !== "private") {
        throw new AppError("Visibility must be 'public' or 'private'", 400, {
            errorType: "validation_error",
            expose: true
        });
    }
    return visibility;
}

export function validateUserIdParam(userId) {
    if (typeof userId !== "string") {
        throw new AppError("Invalid user ID", 400, {
            errorType: "validation_error",
            expose: true
        });
    }
    const clean = userId.trim();
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(clean)) {
        throw new AppError("Invalid user ID", 400, {
            errorType: "validation_error",
            expose: true
        });
    }
    return clean;
}
