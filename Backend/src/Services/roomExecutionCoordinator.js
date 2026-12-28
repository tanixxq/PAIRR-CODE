import crypto from "node:crypto";
import Room from "../Models/Room.js";
import User from "../Models/User.js";
import { executeCode, validateExecutionInput } from "./executeServices.js";
import { validateRoomCodeInput } from "../utils/validators.js";
import { AppError } from "../utils/AppError.js";

export const MAX_OUTPUT_STREAM_BYTES = 64 * 1024; // 64 KB per stream
const MAX_ACTIVE_RUN_LOCK_MS = 25000;

function truncateUtf8(str, maxBytes = MAX_OUTPUT_STREAM_BYTES) {
    if (typeof str !== "string") return { text: "", truncated: false };
    const buf = Buffer.from(str, "utf8");
    if (buf.length <= maxBytes) {
        return { text: str, truncated: false };
    }
    const suffix = "\n… [output truncated]";
    return {
        text: buf.subarray(0, maxBytes).toString("utf8") + suffix,
        truncated: true
    };
}

function sanitizeExecutionResult(rawResult) {
    const stdout = truncateUtf8(rawResult?.stdout || "");
    const stderr = truncateUtf8(rawResult?.stderr || "");
    const compileOutput = truncateUtf8(rawResult?.compileOutput || "");
    const runtimeError = truncateUtf8(rawResult?.runtimeError || "");
    const message = truncateUtf8(rawResult?.message || "");

    return {
        stdout: stdout.text,
        stderr: stderr.text,
        compileOutput: compileOutput.text,
        runtimeError: runtimeError.text,
        message: message.text,
        status: rawResult?.status || (rawResult?.exitCode === 0 ? "Accepted" : "Execution failed"),
        statusId: rawResult?.statusId ?? null,
        errorType: rawResult?.errorType || (rawResult?.exitCode === 0 ? "none" : "runtime_error"),
        exitCode: rawResult?.exitCode === 0 ? 0 : 1,
        time: rawResult?.time ?? null,
        memory: rawResult?.memory ?? null,
        outputTruncated:
            stdout.truncated ||
            stderr.truncated ||
            compileOutput.truncated ||
            runtimeError.truncated ||
            message.truncated
    };
}

export function createRoomExecutionCoordinator({
    RoomModel = Room,
    UserModel = User,
    runExecution = executeCode,
    maxLockMs = MAX_ACTIVE_RUN_LOCK_MS,
    now = () => Date.now(),
    logger = console
} = {}) {
    let ioInstance = null;
    const activeExecutions = new Map(); // roomCode -> activeRun
    const lastResults = new Map(); // roomCode -> resultPayload
    const lockTimers = new Map(); // roomCode -> Timeout

    const releaseLock = (roomCode, runId) => {
        const current = activeExecutions.get(roomCode);
        if (!current || current.runId !== runId) return;

        activeExecutions.delete(roomCode);
        const timer = lockTimers.get(roomCode);
        if (timer) {
            clearTimeout(timer);
            lockTimers.delete(roomCode);
        }
    };

    const emitToRoom = (roomCode, event, payload) => {
        if (ioInstance) {
            ioInstance.to(roomCode).emit(event, payload);
        }
    };

    return {
        attachIO(io) {
            ioInstance = io;
        },

        getActiveExecution(roomCode) {
            return activeExecutions.get(roomCode) || null;
        },

        getLastResult(roomCode) {
            return lastResults.get(roomCode) || null;
        },

        clearRoom(roomCode) {
            if (!activeExecutions.has(roomCode)) {
                lastResults.delete(roomCode);
            }
        },

        async executeInRoom({
            roomCode: rawRoomCode,
            userId,
            language,
            code,
            input = "",
            shareInput = false
        }) {
            const roomCode = validateRoomCodeInput(rawRoomCode);
            const validated = validateExecutionInput({ language, code, input });
            const inputShared = shareInput === true;

            if (shareInput !== undefined && typeof shareInput !== "boolean") {
                throw new AppError("shareInput must be a boolean", 400, {
                    errorType: "validation_error",
                    expose: true
                });
            }

            const room = await RoomModel.findOne({ roomCode });
            if (!room) {
                throw new AppError("Room not found", 404, {
                    errorType: "not_found",
                    expose: true
                });
            }

            const isOwner = room.createdBy.toString() === userId;
            const isMember = room.members.some((id) => id.toString() === userId);
            const isRemoved =
                Array.isArray(room.removedUsers) &&
                room.removedUsers.some((id) => id.toString() === userId);

            if ((!isMember || isRemoved) && !isOwner) {
                throw new AppError("You are not authorized to execute code in this room", 403, {
                    errorType: "forbidden",
                    expose: true
                });
            }

            const user = await UserModel.findById(userId);
            if (!user) {
                throw new AppError("User not found", 401, {
                    errorType: "auth_error",
                    expose: true
                });
            }

            // Synchronous atomic check-and-set guarantees only one active run per room.
            const existing = activeExecutions.get(roomCode);
            if (existing) {
                const err = new AppError(
                    `${existing.startedBy.username} is already running code in this room.`,
                    409,
                    { errorType: "execution_in_progress", expose: true }
                );
                err.activeRun = existing;
                throw err;
            }

            const runId = crypto.randomUUID();
            const startedAtMs = now();
            const startedAt = new Date(startedAtMs).toISOString();
            const startedBy = {
                userId: user._id.toString(),
                username: user.username
            };

            const sharedInputText = inputShared
                ? truncateUtf8(validated.input).text
                : undefined;

            const activeRun = {
                runId,
                roomCode,
                language: validated.language,
                startedBy,
                startedAt,
                inputShared,
                ...(inputShared ? { sharedInput: sharedInputText } : {})
            };

            activeExecutions.set(roomCode, activeRun);

            // Safety watchdog so a room can never stay stuck in running state.
            const watchdog = setTimeout(() => {
                if (activeExecutions.get(roomCode)?.runId === runId) {
                    logger.error(`Execution watchdog released stale lock [${roomCode}:${runId}]`);
                    releaseLock(roomCode, runId);
                    emitToRoom(roomCode, "execution-result", {
                        runId,
                        roomCode,
                        language: validated.language,
                        startedBy,
                        startedAt,
                        completedAt: new Date(now()).toISOString(),
                        durationMs: now() - startedAtMs,
                        inputShared,
                        ...(inputShared ? { sharedInput: sharedInputText } : {}),
                        result: sanitizeExecutionResult({
                            stdout: "",
                            stderr: "Execution timed out before a result was returned.",
                            status: "Execution timed out",
                            errorType: "infrastructure_timeout",
                            exitCode: 1
                        })
                    });
                }
            }, maxLockMs);
            watchdog.unref?.();
            lockTimers.set(roomCode, watchdog);

            emitToRoom(roomCode, "execution-started", activeRun);

            let resultPayload;
            let caughtError = null;

            try {
                const rawResult = await runExecution(validated);
                resultPayload = {
                    runId,
                    roomCode,
                    language: validated.language,
                    startedBy,
                    startedAt,
                    completedAt: new Date(now()).toISOString(),
                    durationMs: Math.max(0, now() - startedAtMs),
                    inputShared,
                    ...(inputShared ? { sharedInput: sharedInputText } : {}),
                    result: sanitizeExecutionResult(rawResult)
                };
            } catch (error) {
                caughtError = error;
                const isAppErr = error instanceof AppError;
                const errorType = isAppErr ? error.errorType : "infrastructure";
                const message = isAppErr && error.expose
                    ? error.message
                    : "Execution service is temporarily unavailable. Please try running again.";
                const statusLabel =
                    errorType === "rate_limit"
                        ? "Rate limit reached"
                        : errorType === "infrastructure_timeout"
                          ? "Request timed out"
                          : "Service unavailable";

                resultPayload = {
                    runId,
                    roomCode,
                    language: validated.language,
                    startedBy,
                    startedAt,
                    completedAt: new Date(now()).toISOString(),
                    durationMs: Math.max(0, now() - startedAtMs),
                    inputShared,
                    ...(inputShared ? { sharedInput: sharedInputText } : {}),
                    result: sanitizeExecutionResult({
                        stdout: "",
                        stderr: message,
                        status: statusLabel,
                        errorType,
                        exitCode: 1
                    })
                };
            } finally {
                releaseLock(roomCode, runId);
                if (resultPayload) {
                    const hasActiveSockets =
                        !ioInstance ||
                        (ioInstance.sockets?.adapter?.rooms?.get(roomCode)?.size || 0) > 0;
                    if (hasActiveSockets) {
                        lastResults.set(roomCode, resultPayload);
                    }
                    emitToRoom(roomCode, "execution-result", resultPayload);
                }
            }

            if (caughtError) {
                throw caughtError;
            }

            return resultPayload;
        }
    };
}
