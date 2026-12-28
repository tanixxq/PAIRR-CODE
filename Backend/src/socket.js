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
        logger = console
    } = {}
) {
    const resolveSecret = () => jwtSecret ?? process.env.JWT_SECRET;

    const io = new Server(server, {
        cors: {
            origin: createCorsOriginHandler(getAllowedOrigins)
        }
    });

    const roomMembers = new Map(); // roomCode -> Set<socketId>
    const roomState = new Map(); // roomCode -> { code, language }

    const getRoomList = (roomCode) => {
        const members = roomMembers.get(roomCode);
        if (!members) return [];

        const users = [];

        for (const socketId of members) {
            const memberSocket = io.sockets.sockets.get(socketId);

            if (!memberSocket || !memberSocket.data.username) {
                members.delete(socketId);
                continue;
            }

            users.push({
                socketId,
                userId: memberSocket.data.userId,
                username: memberSocket.data.username,
                isOwner: Boolean(memberSocket.data.isOwner)
            });
        }

        return users;
    };

    const getAuthorizedRoom = (socket) => {
        const roomCode = socket.data.roomCode;
        if (!roomCode || typeof roomCode !== "string") return null;
        if (!socket.rooms.has(roomCode)) return null;
        const members = roomMembers.get(roomCode);
        if (!members || !members.has(socket.id)) return null;
        return roomCode;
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
            roomState.delete(roomCode);
            return;
        }

        io.to(roomCode).emit("room-users", getRoomList(roomCode));
        io.to(roomCode).emit("typing-stop", socket.id);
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

                const isMember = room.members.some(
                    (memberId) => memberId.toString() === socket.data.userId
                );

                if (!isMember) {
                    socket.emit("room-access-denied", {
                        reason: "You are not a member of this room"
                    });
                    return;
                }

                if (socket.data.roomCode && socket.data.roomCode !== roomCode) {
                    leaveCurrentRoom(socket);
                }

                socket.data.isOwner =
                    room.createdBy.toString() === socket.data.userId;
                socket.data.roomCode = roomCode;
                socket.join(roomCode);

                if (!roomMembers.has(roomCode)) {
                    roomMembers.set(roomCode, new Set());
                }

                roomMembers.get(roomCode).add(socket.id);

                io.to(roomCode).emit("room-users", getRoomList(roomCode));

                const state = roomState.get(roomCode);
                if (state) {
                    socket.emit("init-state", state);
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

                const { targetSocketId } = payload;
                if (typeof targetSocketId !== "string" || !targetSocketId.trim()) {
                    socket.emit("socket-error", {
                        event: "remove-member",
                        message: "Invalid target socket"
                    });
                    return;
                }

                const room = await RoomModel.findOne({ roomCode });
                if (!room) return;

                // Only the room owner can remove members
                if (room.createdBy.toString() !== socket.data.userId) {
                    socket.emit("socket-error", {
                        event: "remove-member",
                        message: "Only the room owner can remove members"
                    });
                    return;
                }

                const targetSocket = io.sockets.sockets.get(targetSocketId);
                if (
                    !targetSocket ||
                    targetSocket.data.roomCode !== roomCode ||
                    !targetSocket.rooms.has(roomCode)
                ) {
                    return;
                }

                const targetUserId = targetSocket.data.userId;

                // Prevent owner from removing themselves across any tab
                if (targetUserId === socket.data.userId) {
                    socket.emit("socket-error", {
                        event: "remove-member",
                        message: "Room owner cannot remove themselves"
                    });
                    return;
                }

                // Remove target user from the database
                room.members = room.members.filter(
                    (memberId) => memberId.toString() !== targetUserId
                );
                await room.save();

                // Revoke access across ALL of the target user's tabs in this room immediately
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
                            memberSocket.data.joinSeq = (memberSocket.data.joinSeq || 0) + 1;
                            memberSocket.data.roomCode = null;
                            memberSocket.data.isOwner = false;
                            io.to(roomCode).emit("typing-stop", socketId);
                        }
                    }

                    if (members.size === 0) {
                        roomMembers.delete(roomCode);
                        roomState.delete(roomCode);
                    }
                }

                for (const kickedSocket of socketsToKick) {
                    kickedSocket.emit("member-removed", { roomCode });
                    // Authorization is already revoked synchronously above;
                    // disconnect on next tick so the event flushes cleanly.
                    setTimeout(() => {
                        if (kickedSocket.connected) {
                            kickedSocket.disconnect(true);
                        }
                    }, 50).unref?.();
                }

                io.to(roomCode).emit("room-users", getRoomList(roomCode));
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

                socket.data.username = user.username;

                const roomCode = getAuthorizedRoom(socket);
                if (roomCode) {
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

                socket.to(roomCode).emit("typing-stop", socket.id);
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

    // Expose read-only inspection helpers for tests
    return {
        io,
        _state: { roomMembers, roomState }
    };
}
