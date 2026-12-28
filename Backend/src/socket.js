import { Server } from "socket.io";
import jwt from "jsonwebtoken";
import Room from "./Models/Room.js";
import User from "./Models/User.js";
import {
    ALLOWED_LANGUAGES,
    MAX_CODE_BYTES,
    createCorsOriginHandler,
    parseAllowedOrigins
} from "./config/env.js";

function isPlainObject(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function normalizeRoomCode(value) {
    if (typeof value !== "string") return null;
    const normalized = value.trim().toUpperCase();
    if (!normalized || normalized.length > 32) return null;
    return normalized;
}

export function attachSocketServer(
    server,
    {
        jwtSecret,
        RoomModel = Room,
        UserModel = User,
        getAllowedOrigins = parseAllowedOrigins,
        persistDebounceMs = 500,
        executionCoordinator = null,
        logger = console
    } = {}
) {
    const resolveSecret = () => jwtSecret ?? process.env.JWT_SECRET;

    const io = new Server(server, {
        cors: {
            origin: createCorsOriginHandler(getAllowedOrigins)
        }
    });

    executionCoordinator?.attachIO(io);

    const roomMembers = new Map(); // roomCode -> Set<socketId>
    const roomState = new Map(); // roomCode -> { code, language }
    const roomOwnerIds = new Map(); // roomCode -> immutable creator userId string
    const roomVisibility = new Map(); // roomCode -> "public" | "private"
    const typingSocketsByRoom = new Map(); // roomCode -> Set<socketId>
    const persistenceState = new Map(); // roomCode -> { timer, dirty, version, persistedVersion, inFlight }
    const inFlightRemovals = new Map(); // roomCode -> Set<userId>

    const clearTypingSocket = (roomCode, socketId, { emit = true } = {}) => {
        const typingSet = typingSocketsByRoom.get(roomCode);
        if (!typingSet || !typingSet.delete(socketId)) return;
        if (typingSet.size === 0) {
            typingSocketsByRoom.delete(roomCode);
        }
        if (emit) {
            io.to(roomCode).emit("typing-stop", socketId);
        }
    };

    const getOrCreatePersistenceEntry = (roomCode) => {
        let entry = persistenceState.get(roomCode);
        if (!entry) {
            entry = {
                timer: null,
                dirty: false,
                version: 0,
                persistedVersion: 0,
                inFlight: null
            };
            persistenceState.set(roomCode, entry);
        }
        return entry;
    };

    const persistRoom = async (roomCode, { dropIfClean = false } = {}) => {
        const entry = persistenceState.get(roomCode);
        if (!entry) return;

        if (entry.timer) {
            clearTimeout(entry.timer);
            entry.timer = null;
        }

        if (entry.inFlight) {
            await entry.inFlight;
            if (!entry.dirty) {
                if (dropIfClean && !roomMembers.has(roomCode)) {
                    persistenceState.delete(roomCode);
                }
                return;
            }
        }

        const runFlush = async () => {
            while (entry.dirty) {
                const state = roomState.get(roomCode);
                if (!state) {
                    entry.dirty = false;
                    break;
                }

                const snapshot = {
                    code: typeof state.code === "string" ? state.code : "",
                    language: ALLOWED_LANGUAGES.has(state.language)
                        ? state.language
                        : "javascript",
                    version: entry.version
                };

                try {
                    if (typeof RoomModel.updateOne === "function") {
                        await RoomModel.updateOne(
                            { roomCode },
                            { $set: { code: snapshot.code, language: snapshot.language } }
                        );
                    } else {
                        const doc = await RoomModel.findOne({ roomCode });
                        if (doc) {
                            doc.code = snapshot.code;
                            doc.language = snapshot.language;
                            await doc.save();
                        }
                    }

                    entry.persistedVersion = Math.max(entry.persistedVersion, snapshot.version);
                    entry.dirty = entry.version > entry.persistedVersion;
                } catch (error) {
                    logger.error(
                        `Room persistence error [${roomCode}]:`,
                        error?.message || error
                    );
                    // Keep entry dirty for next scheduled/explicit flush without spinning tightly.
                    break;
                }
            }
        };

        entry.inFlight = runFlush().finally(() => {
            entry.inFlight = null;
            if (dropIfClean && !entry.dirty && !roomMembers.has(roomCode)) {
                persistenceState.delete(roomCode);
            }
        });

        await entry.inFlight;
    };

    const schedulePersist = (roomCode) => {
        const entry = getOrCreatePersistenceEntry(roomCode);
        entry.version += 1;
        entry.dirty = true;

        if (entry.timer) {
            clearTimeout(entry.timer);
        }

        entry.timer = setTimeout(() => {
            entry.timer = null;
            persistRoom(roomCode).catch(() => {});
        }, persistDebounceMs);
        entry.timer.unref?.();
    };

    const flushAll = async () => {
        const codes = new Set([...persistenceState.keys(), ...roomState.keys()]);
        await Promise.all([...codes].map((code) => persistRoom(code)));
    };

    const getRoomList = (roomCode) => {
        const members = roomMembers.get(roomCode);
        if (!members) return [];

        const ownerId = roomOwnerIds.get(roomCode) || null;
        const grouped = new Map(); // userId -> aggregated presence entry

        for (const socketId of members) {
            const memberSocket = io.sockets.sockets.get(socketId);

            if (!memberSocket || !memberSocket.data.username || !memberSocket.data.userId) {
                members.delete(socketId);
                continue;
            }

            const userId = memberSocket.data.userId;
            const existing = grouped.get(userId);
            if (existing) {
                existing.socketIds.push(socketId);
                existing.sessionCount += 1;
                existing.username = memberSocket.data.username;
                continue;
            }

            grouped.set(userId, {
                socketId,
                socketIds: [socketId],
                userId,
                username: memberSocket.data.username,
                isOwner: ownerId ? userId === ownerId : Boolean(memberSocket.data.isOwner),
                sessionCount: 1
            });
        }

        return [...grouped.values()];
    };

    const getAuthorizedRoom = (socket) => {
        const roomCode = socket.data.roomCode;
        if (!roomCode || typeof roomCode !== "string") return null;
        if (!socket.rooms.has(roomCode)) return null;
        const members = roomMembers.get(roomCode);
        if (!members || !members.has(socket.id)) return null;
        return roomCode;
    };

    const cleanupEmptyRoom = (roomCode) => {
        const entry = persistenceState.get(roomCode);
        if (entry && (entry.dirty || entry.inFlight)) {
            persistRoom(roomCode, { dropIfClean: true })
                .finally(() => {
                    if (!roomMembers.has(roomCode) && !persistenceState.get(roomCode)?.dirty) {
                        roomState.delete(roomCode);
                        roomOwnerIds.delete(roomCode);
                        roomVisibility.delete(roomCode);
                        typingSocketsByRoom.delete(roomCode);
                        persistenceState.delete(roomCode);
                        executionCoordinator?.clearRoom(roomCode);
                    }
                })
                .catch(() => {});
            return;
        }

        roomState.delete(roomCode);
        roomOwnerIds.delete(roomCode);
        roomVisibility.delete(roomCode);
        typingSocketsByRoom.delete(roomCode);
        persistenceState.delete(roomCode);
        executionCoordinator?.clearRoom(roomCode);
    };

    const leaveCurrentRoom = (socket) => {
        socket.data.joinSeq = (socket.data.joinSeq || 0) + 1;
        const roomCode = socket.data.roomCode;
        socket.data.roomCode = null;
        socket.data.isOwner = false;

        if (!roomCode) return;

        socket.leave(roomCode);

        const members = roomMembers.get(roomCode);
        if (!members) return;

        members.delete(socket.id);

        if (members.size === 0) {
            roomMembers.delete(roomCode);
            cleanupEmptyRoom(roomCode);
            return;
        }

        io.to(roomCode).emit("room-users", getRoomList(roomCode));
        clearTypingSocket(roomCode, socket.id, { emit: true });
    };

    const safeHandler = (socket, eventName, handler) => async (...args) => {
        try {
            await handler(...args);
        } catch (error) {
            logger.error(`Socket handler error [${eventName}]:`, error?.message || error);
            socket.emit("socket-error", {
                event: eventName,
                message: "Unable to process request"
            });
        }
    };

    // =========================
    // SOCKET AUTHENTICATION
    // =========================

    io.use(async (socket, next) => {
        const token = socket.handshake.auth?.token;

        if (typeof token !== "string" || !token.trim()) {
            return next(new Error("Not authorized, no token"));
        }

        try {
            const decoded = jwt.verify(token, resolveSecret());
            if (!decoded || typeof decoded.id !== "string") {
                return next(new Error("Not authorized, invalid token"));
            }

            const user = await UserModel.findById(decoded.id);
            if (!user) {
                return next(new Error("Not authorized, user not found"));
            }

            socket.data.userId = user._id.toString();
            socket.data.username = user.username;
            socket.data.roomCode = null;
            socket.data.isOwner = false;
            socket.data.joinSeq = 0;

            next();
        } catch {
            next(new Error("Not authorized, invalid token"));
        }
    });

    io.on("connection", (socket) => {
        logger.log(`Client connected: ${socket.id}`);

        // =========================
        // JOIN ROOM
        // =========================

        socket.on(
            "join-room",
            safeHandler(socket, "join-room", async (rawRoomCode) => {
                const roomCode = normalizeRoomCode(rawRoomCode);
                if (!roomCode) {
                    socket.emit("room-access-denied", {
                        reason: "Invalid room code"
                    });
                    return;
                }

                const seq = (socket.data.joinSeq || 0) + 1;
                socket.data.joinSeq = seq;

                const room = await RoomModel.findOne({ roomCode });
                if (!socket.connected || socket.data.joinSeq !== seq) {
                    return;
                }

                if (!room) {
                    socket.emit("room-access-denied", {
                        reason: "Room not found"
                    });
                    return;
                }

                const visibility = room.visibility === "private" ? "private" : "public";
                const isOwner = room.createdBy.toString() === socket.data.userId;
                const isMember = room.members.some(
                    (memberId) => memberId.toString() === socket.data.userId
                );
                const isRemovedInDb =
                    Array.isArray(room.removedUsers) &&
                    room.removedUsers.some((id) => id.toString() === socket.data.userId);
                const isRemovalInFlight = Boolean(
                    inFlightRemovals.get(roomCode)?.has(socket.data.userId)
                );

                if ((!isMember || isRemovedInDb || isRemovalInFlight) && !isOwner) {
                    const isPending =
                        Array.isArray(room.pendingRequests) &&
                        room.pendingRequests.some((r) => r.user?.toString?.() === socket.data.userId);

                    socket.emit("room-access-denied", {
                        roomCode,
                        visibility,
                        canRequest: (visibility === "private" || isRemovedInDb) && !isRemovalInFlight,
                        pending: isPending,
                        reason: isPending
                            ? isRemovedInDb
                                ? "Your re-entry request is pending owner approval."
                                : "Your join request is pending owner approval."
                            : isRemovedInDb || isRemovalInFlight
                              ? "You were removed from this room. Request access from the Dashboard to rejoin."
                              : visibility === "private"
                                ? "This is a private room. Request access from the Dashboard to join."
                                : "You are not a member of this room"
                    });
                    return;
                }

                if (socket.data.roomCode && socket.data.roomCode !== roomCode) {
                    leaveCurrentRoom(socket);
                }

                const ownerId = room.createdBy.toString();
                roomOwnerIds.set(roomCode, ownerId);
                roomVisibility.set(roomCode, visibility);

                socket.data.isOwner = isOwner;
                socket.data.roomCode = roomCode;
                socket.join(roomCode);

                if (!roomMembers.has(roomCode)) {
                    roomMembers.set(roomCode, new Set());
                }

                roomMembers.get(roomCode).add(socket.id);

                // Hydrate room state from MongoDB when not cached in memory.
                if (!roomState.has(roomCode)) {
                    roomState.set(roomCode, {
                        code: typeof room.code === "string" ? room.code : "",
                        language:
                            typeof room.language === "string" &&
                            ALLOWED_LANGUAGES.has(room.language)
                                ? room.language
                                : "javascript"
                    });
                }

                io.to(roomCode).emit("room-users", getRoomList(roomCode));
                socket.emit("init-state", {
                    ...roomState.get(roomCode),
                    visibility
                });

                const activeRun = executionCoordinator?.getActiveExecution(roomCode);
                if (activeRun) {
                    socket.emit("execution-started", activeRun);
                } else {
                    const lastRun = executionCoordinator?.getLastResult(roomCode);
                    if (lastRun) {
                        // Explicitly mark cached results so refresh never looks like a new auto-run.
                        socket.emit("execution-result", {
                            ...lastRun,
                            isRestored: true
                        });
                    }
                }
            })
        );

        // =========================
        // LEAVE ROOM
        // =========================

        socket.on(
            "leave-room",
            safeHandler(socket, "leave-room", () => {
                leaveCurrentRoom(socket);
            })
        );

        // =========================
        // REMOVE MEMBER
        // =========================

        socket.on(
            "remove-member",
            safeHandler(socket, "remove-member", async (payload) => {
                if (!isPlainObject(payload)) {
                    socket.emit("socket-error", {
                        event: "remove-member",
                        message: "Invalid payload"
                    });
                    return;
                }

                const roomCode = getAuthorizedRoom(socket);
                if (!roomCode) {
                    socket.emit("socket-error", {
                        event: "remove-member",
                        message: "Join a room first"
                    });
                    return;
                }

                if (
                    payload.roomCode !== undefined &&
                    normalizeRoomCode(payload.roomCode) !== roomCode
                ) {
                    socket.emit("socket-error", {
                        event: "remove-member",
                        message: "Room mismatch"
                    });
                    return;
                }

                const { targetSocketId, targetUserId: rawTargetUserId } = payload;
                const hasSocketId = typeof targetSocketId === "string" && targetSocketId.trim().length > 0;
                const hasUserId = typeof rawTargetUserId === "string" && rawTargetUserId.trim().length > 0;
                if (!hasSocketId && !hasUserId) {
                    socket.emit("socket-error", {
                        event: "remove-member",
                        message: "Invalid target user"
                    });
                    return;
                }

                const room = await RoomModel.findOne({ roomCode });
                if (!room) return;

                const ownerId = room.createdBy.toString();
                roomOwnerIds.set(roomCode, ownerId);

                if (ownerId !== socket.data.userId) {
                    socket.emit("socket-error", {
                        event: "remove-member",
                        message: "Only the room owner can remove members"
                    });
                    return;
                }

                let targetUserId = hasUserId ? rawTargetUserId.trim() : null;
                if (!targetUserId && hasSocketId) {
                    const targetSocket = io.sockets.sockets.get(targetSocketId);
                    if (
                        !targetSocket ||
                        targetSocket.data.roomCode !== roomCode ||
                        !targetSocket.rooms.has(roomCode)
                    ) {
                        return;
                    }
                    targetUserId = targetSocket.data.userId;
                }

                if (!targetUserId) {
                    return;
                }

                if (targetUserId === ownerId) {
                    socket.emit("socket-error", {
                        event: "remove-member",
                        message: "Room owner cannot remove themselves"
                    });
                    return;
                }

                // Mark removal in flight synchronously to block concurrent join-room races.
                if (!inFlightRemovals.has(roomCode)) {
                    inFlightRemovals.set(roomCode, new Set());
                }
                inFlightRemovals.get(roomCode).add(targetUserId);

                try {
                    room.members = room.members.filter(
                        (memberId) => memberId.toString() !== targetUserId
                    );
                    if (!Array.isArray(room.removedUsers)) {
                        room.removedUsers = [];
                    }
                    if (!room.removedUsers.some((id) => id.toString() === targetUserId)) {
                        room.removedUsers.push(targetUserId);
                    }
                    await room.save();

                    // Revoke access across ALL of the target user's tabs in this room immediately.
                    const members = roomMembers.get(roomCode);
                    const socketsToKick = [];

                    if (members) {
                        for (const socketId of [...members]) {
                            const memberSocket = io.sockets.sockets.get(socketId);
                            if (
                                memberSocket &&
                                memberSocket.data.userId === targetUserId
                            ) {
                                socketsToKick.push(memberSocket);
                                members.delete(socketId);
                                memberSocket.leave(roomCode);
                                memberSocket.data.joinSeq =
                                    (memberSocket.data.joinSeq || 0) + 1;
                                memberSocket.data.roomCode = null;
                                memberSocket.data.isOwner = false;
                                io.to(roomCode).emit("typing-stop", socketId);
                                clearTypingSocket(roomCode, socketId, { emit: false });
                            }
                        }

                        if (members.size === 0) {
                            roomMembers.delete(roomCode);
                            cleanupEmptyRoom(roomCode);
                        }
                    }

                    for (const kickedSocket of socketsToKick) {
                        kickedSocket.emit("member-removed", { roomCode });
                        setTimeout(() => {
                            if (kickedSocket.connected) {
                                kickedSocket.disconnect(true);
                            }
                        }, 50).unref?.();
                    }

                    io.to(roomCode).emit("room-users", getRoomList(roomCode));
                } finally {
                    const set = inFlightRemovals.get(roomCode);
                    if (set) {
                        set.delete(targetUserId);
                        if (set.size === 0) {
                            inFlightRemovals.delete(roomCode);
                        }
                    }
                }
            })
        );

        // =========================
        // USERNAME UPDATE
        // =========================

        socket.on(
            "username-updated",
            safeHandler(socket, "username-updated", async () => {
                const user = await UserModel.findById(socket.data.userId);
                if (!user || !socket.connected) return;

                const affectedRooms = new Set();
                for (const s of io.sockets.sockets.values()) {
                    if (s.data.userId === socket.data.userId) {
                        s.data.username = user.username;
                        const roomCode = getAuthorizedRoom(s);
                        if (roomCode) affectedRooms.add(roomCode);
                    }
                }

                for (const roomCode of affectedRooms) {
                    io.to(roomCode).emit("room-users", getRoomList(roomCode));
                }
            })
        );

        // =========================
        // CODE CHANGE
        // =========================

        socket.on(
            "code-change",
            safeHandler(socket, "code-change", (payload) => {
                if (!isPlainObject(payload)) {
                    socket.emit("socket-error", {
                        event: "code-change",
                        message: "Invalid payload"
                    });
                    return;
                }

                const roomCode = getAuthorizedRoom(socket);
                if (!roomCode) {
                    socket.emit("socket-error", {
                        event: "code-change",
                        message: "Not authorized for this room"
                    });
                    return;
                }

                if (
                    payload.roomCode !== undefined &&
                    normalizeRoomCode(payload.roomCode) !== roomCode
                ) {
                    socket.emit("socket-error", {
                        event: "code-change",
                        message: "Room mismatch"
                    });
                    return;
                }

                const { code } = payload;
                if (
                    typeof code !== "string" ||
                    Buffer.byteLength(code, "utf8") > MAX_CODE_BYTES
                ) {
                    socket.emit("socket-error", {
                        event: "code-change",
                        message: "Invalid or oversized code payload"
                    });
                    return;
                }

                const state = roomState.get(roomCode) || {
                    code: "",
                    language: "javascript"
                };

                state.code = code;
                roomState.set(roomCode, state);
                schedulePersist(roomCode);

                socket.to(roomCode).emit("code-change", code);
            })
        );

        // =========================
        // LANGUAGE CHANGE
        // =========================

        socket.on(
            "language-change",
            safeHandler(socket, "language-change", (payload) => {
                if (!isPlainObject(payload)) {
                    socket.emit("socket-error", {
                        event: "language-change",
                        message: "Invalid payload"
                    });
                    return;
                }

                const roomCode = getAuthorizedRoom(socket);
                if (!roomCode) {
                    socket.emit("socket-error", {
                        event: "language-change",
                        message: "Not authorized for this room"
                    });
                    return;
                }

                if (
                    payload.roomCode !== undefined &&
                    normalizeRoomCode(payload.roomCode) !== roomCode
                ) {
                    socket.emit("socket-error", {
                        event: "language-change",
                        message: "Room mismatch"
                    });
                    return;
                }

                const { language } = payload;
                if (typeof language !== "string" || !ALLOWED_LANGUAGES.has(language)) {
                    socket.emit("socket-error", {
                        event: "language-change",
                        message: "Unsupported language"
                    });
                    return;
                }

                const state = roomState.get(roomCode) || {
                    code: "",
                    language: "javascript"
                };

                state.language = language;
                roomState.set(roomCode, state);
                schedulePersist(roomCode);

                socket.to(roomCode).emit("language-change", language);
            })
        );

        // =========================
        // TYPING PRESENCE
        // =========================

        socket.on(
            "typing-start",
            safeHandler(socket, "typing-start", (rawRoomCode) => {
                const roomCode = getAuthorizedRoom(socket);
                if (!roomCode) return;

                if (
                    rawRoomCode !== undefined &&
                    normalizeRoomCode(rawRoomCode) !== roomCode
                ) {
                    return;
                }

                let typingSet = typingSocketsByRoom.get(roomCode);
                if (!typingSet) {
                    typingSet = new Set();
                    typingSocketsByRoom.set(roomCode, typingSet);
                }

                if (typingSet.has(socket.id)) {
                    return;
                }

                typingSet.add(socket.id);
                socket.to(roomCode).emit("typing-start", socket.id);
            })
        );

        socket.on(
            "typing-stop",
            safeHandler(socket, "typing-stop", (rawRoomCode) => {
                const roomCode = getAuthorizedRoom(socket);
                if (!roomCode) return;

                if (
                    rawRoomCode !== undefined &&
                    normalizeRoomCode(rawRoomCode) !== roomCode
                ) {
                    return;
                }

                clearTypingSocket(roomCode, socket.id, { emit: true });
            })
        );

        // =========================
        // DISCONNECT
        // =========================

        socket.on("disconnecting", () => {
            leaveCurrentRoom(socket);
        });

        socket.on("disconnect", () => {
            logger.log(`Client disconnected: ${socket.id}`);
        });
    });

    const revokeUserFromRoom = (roomCode, targetUserId, { reason = "removed" } = {}) => {
        const members = roomMembers.get(roomCode);
        const socketsToRevoke = [];

        if (members) {
            for (const socketId of [...members]) {
                const memberSocket = io.sockets.sockets.get(socketId);
                if (memberSocket && memberSocket.data.userId === targetUserId) {
                    socketsToRevoke.push(memberSocket);
                    members.delete(socketId);
                    memberSocket.leave(roomCode);
                    memberSocket.data.joinSeq = (memberSocket.data.joinSeq || 0) + 1;
                    memberSocket.data.roomCode = null;
                    memberSocket.data.isOwner = false;
                    io.to(roomCode).emit("typing-stop", socketId);
                    clearTypingSocket(roomCode, socketId, { emit: false });
                }
            }

            if (members.size === 0) {
                roomMembers.delete(roomCode);
                cleanupEmptyRoom(roomCode);
            }
        }

        for (const revokedSocket of socketsToRevoke) {
            if (reason === "removed") {
                revokedSocket.emit("member-removed", { roomCode });
            } else {
                revokedSocket.emit("member-left", { roomCode });
            }
            setTimeout(() => {
                if (revokedSocket.connected) {
                    revokedSocket.disconnect(true);
                }
            }, 50).unref?.();
        }

        io.to(roomCode).emit("room-users", getRoomList(roomCode));
    };

    const notifyOwnerJoinRequest = ({ roomCode, ownerId, request }) => {
        for (const s of io.sockets.sockets.values()) {
            if (s.data.userId === ownerId && s.data.roomCode === roomCode) {
                s.emit("join-request-received", { roomCode, request });
            }
        }
    };

    const notifyRequestDecided = ({ roomCode, ownerId, requesterUserId, status, requests }) => {
        for (const s of io.sockets.sockets.values()) {
            if (s.data.userId === ownerId && s.data.roomCode === roomCode) {
                s.emit("join-requests-updated", { roomCode, requests });
            }
            if (s.data.userId === requesterUserId) {
                s.emit("join-request-updated", { roomCode, status });
            }
        }
    };

    return {
        io,
        flushAll,
        revokeUserFromRoom,
        notifyOwnerJoinRequest,
        notifyRequestDecided,
        _state: { roomMembers, roomState, roomOwnerIds, roomVisibility, persistenceState, inFlightRemovals }
    };
}
