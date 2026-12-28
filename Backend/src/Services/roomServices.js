import crypto from "node:crypto";
import Room from "../Models/Room.js";
import User from "../Models/User.js";
import { AppError } from "../utils/AppError.js";

const ROOM_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no confusing O/0, I/1
const ROOM_CODE_LENGTH = 6;
const MAX_CODE_ATTEMPTS = 10;

export function getRoomVisibility(room) {
    return room?.visibility === "private" ? "private" : "public";
}

export function generateRoomCode(length = ROOM_CODE_LENGTH) {
    let code = "";
    for (let i = 0; i < length; i++) {
        code += ROOM_CODE_ALPHABET[crypto.randomInt(0, ROOM_CODE_ALPHABET.length)];
    }
    return code;
}

function serializeRoomSummary(room) {
    return {
        _id: room._id,
        roomCode: room.roomCode,
        name: room.name || "",
        visibility: getRoomVisibility(room),
        createdBy: room.createdBy,
        members: room.members
    };
}

function serializeRequest(req) {
    return {
        userId: req.user?.toString?.() ?? String(req.user),
        username: req.username,
        requestedAt: req.requestedAt,
        isReentry: Boolean(req.isReentry)
    };
}

export const createRoom = async ({
    name,
    visibility = "public",
    userId,
    RoomModel = Room,
    codeGenerator = generateRoomCode
}) => {
    const cleanVisibility = visibility === "private" ? "private" : "public";

    for (let attempt = 0; attempt < MAX_CODE_ATTEMPTS; attempt++) {
        const roomCode = codeGenerator();

        try {
            const room = await RoomModel.create({
                roomCode,
                name,
                visibility: cleanVisibility,
                createdBy: userId,
                members: [userId],
                removedUsers: [],
                pendingRequests: [],
                code: "",
                language: "javascript"
            });
            return room;
        } catch (error) {
            if (error?.code === 11000 && attempt < MAX_CODE_ATTEMPTS - 1) {
                continue;
            }
            if (error?.code === 11000) {
                throw new AppError("Could not generate a unique room code. Please try again.", 503, {
                    errorType: "conflict",
                    expose: true
                });
            }
            throw error;
        }
    }

    throw new AppError("Could not generate a unique room code. Please try again.", 503, {
        errorType: "conflict",
        expose: true
    });
};

export const joinRoom = async ({
    roomCode,
    userId,
    RoomModel = Room,
    UserModel = User,
    onJoinRequestCreated = null
}) => {
    const normalizedCode =
        typeof roomCode === "string" ? roomCode.trim().toUpperCase() : "";

    if (!normalizedCode) {
        throw new AppError("Room code is required", 400, {
            errorType: "validation_error",
            expose: true
        });
    }

    const room = await RoomModel.findOne({ roomCode: normalizedCode });
    if (!room) {
        throw new AppError("Room not found", 404, {
            errorType: "not_found",
            expose: true
        });
    }

    const isOwner = room.createdBy.toString() === userId;
    const isRemoved =
        Array.isArray(room.removedUsers) &&
        room.removedUsers.some((id) => id.toString() === userId);
    const isMember =
        Array.isArray(room.members) &&
        room.members.some((memberId) => memberId.toString() === userId);

    const visibility = getRoomVisibility(room);

    // Removed users (public OR private) must submit a reentry request and wait
    // for explicit owner approval — removal restrictions remain enforced until approved.
    if (isRemoved && !isOwner) {
        const user = await UserModel.findById(userId);
        if (!user) {
            throw new AppError("User not found", 401, {
                errorType: "auth_error",
                expose: true
            });
        }

        const alreadyPending =
            Array.isArray(room.pendingRequests) &&
            room.pendingRequests.some((r) => r.user?.toString?.() === userId);

        if (alreadyPending) {
            return {
                status: "pending",
                alreadyPending: true,
                isReentry: true,
                roomCode: normalizedCode,
                visibility
            };
        }

        const requestDoc = {
            user: userId,
            username: user.username,
            requestedAt: new Date(),
            isReentry: true
        };

        let created = false;
        if (typeof RoomModel.updateOne === "function") {
            const res = await RoomModel.updateOne(
                {
                    roomCode: normalizedCode,
                    removedUsers: userId,
                    members: { $ne: userId },
                    "pendingRequests.user": { $ne: userId }
                },
                {
                    $push: { pendingRequests: requestDoc }
                }
            );
            created = Boolean(res?.modifiedCount > 0);
        } else {
            if (!Array.isArray(room.pendingRequests)) {
                room.pendingRequests = [];
            }
            room.pendingRequests.push(requestDoc);
            await room.save();
            created = true;
        }

        if (created && typeof onJoinRequestCreated === "function") {
            onJoinRequestCreated({
                roomCode: normalizedCode,
                ownerId: room.createdBy.toString(),
                request: serializeRequest(requestDoc)
            });
        }

        return {
            status: "pending",
            alreadyPending: !created,
            isReentry: true,
            roomCode: normalizedCode,
            visibility
        };
    }

    // Owner and existing authorized members always regain access.
    if (isOwner || isMember) {
        if (!isMember && isOwner) {
            if (typeof RoomModel.updateOne === "function") {
                await RoomModel.updateOne(
                    { roomCode: normalizedCode },
                    { $addToSet: { members: userId } }
                );
            } else {
                room.members.push(userId);
                await room.save();
            }
        }
        return {
            status: "joined",
            room: serializeRoomSummary(room)
        };
    }

    // Public rooms: add member atomically (still respecting removedUsers above).
    if (visibility === "public") {
        if (typeof RoomModel.updateOne === "function") {
            const updateResult = await RoomModel.updateOne(
                { roomCode: normalizedCode, removedUsers: { $ne: userId } },
                { $addToSet: { members: userId } }
            );
            if (updateResult?.matchedCount === 0) {
                throw new AppError(
                    "You were removed from this room and need the owner's permission to rejoin.",
                    403,
                    { errorType: "forbidden", expose: true }
                );
            }
        } else {
            room.members.push(userId);
            await room.save();
        }
        const updated = await RoomModel.findOne({ roomCode: normalizedCode });
        return {
            status: "joined",
            room: serializeRoomSummary(updated || room)
        };
    }

    // Private room: non-members submit a persistent join request without receiving room data.
    const user = await UserModel.findById(userId);
    if (!user) {
        throw new AppError("User not found", 401, {
            errorType: "auth_error",
            expose: true
        });
    }

    const alreadyPending =
        Array.isArray(room.pendingRequests) &&
        room.pendingRequests.some((r) => r.user?.toString?.() === userId);

    if (alreadyPending) {
        return {
            status: "pending",
            alreadyPending: true,
            roomCode: normalizedCode,
            visibility: "private"
        };
    }

    const requestDoc = {
        user: userId,
        username: user.username,
        requestedAt: new Date()
    };

    let created = false;
    if (typeof RoomModel.updateOne === "function") {
        const res = await RoomModel.updateOne(
            {
                roomCode: normalizedCode,
                visibility: "private",
                removedUsers: { $ne: userId },
                members: { $ne: userId },
                "pendingRequests.user": { $ne: userId }
            },
            {
                $push: { pendingRequests: requestDoc }
            }
        );
        created = Boolean(res?.modifiedCount > 0);
    } else {
        if (!Array.isArray(room.pendingRequests)) {
            room.pendingRequests = [];
        }
        room.pendingRequests.push(requestDoc);
        await room.save();
        created = true;
    }

    if (created && typeof onJoinRequestCreated === "function") {
        onJoinRequestCreated({
            roomCode: normalizedCode,
            ownerId: room.createdBy.toString(),
            request: serializeRequest(requestDoc)
        });
    }

    return {
        status: "pending",
        alreadyPending: !created,
        roomCode: normalizedCode,
        visibility: "private"
    };
};

export const listJoinRequests = async ({ roomCode, ownerId, RoomModel = Room }) => {
    const normalizedCode = roomCode.trim().toUpperCase();
    const room = await RoomModel.findOne({ roomCode: normalizedCode });
    if (!room) {
        throw new AppError("Room not found", 404, {
            errorType: "not_found",
            expose: true
        });
    }
    if (room.createdBy.toString() !== ownerId) {
        throw new AppError("Only the room owner can view join requests", 403, {
            errorType: "forbidden",
            expose: true
        });
    }

    const requests = Array.isArray(room.pendingRequests)
        ? room.pendingRequests.map(serializeRequest)
        : [];

    return {
        roomCode: normalizedCode,
        visibility: getRoomVisibility(room),
        requests
    };
};

export const getJoinRequestStatus = async ({ roomCode, userId, RoomModel = Room }) => {
    const normalizedCode = roomCode.trim().toUpperCase();
    const room = await RoomModel.findOne({ roomCode: normalizedCode });
    if (!room) {
        throw new AppError("Room not found", 404, {
            errorType: "not_found",
            expose: true
        });
    }

    const visibility = getRoomVisibility(room);
    const isOwner = room.createdBy.toString() === userId;
    const isRemoved =
        Array.isArray(room.removedUsers) &&
        room.removedUsers.some((id) => id.toString() === userId);
    const isMember =
        Array.isArray(room.members) &&
        room.members.some((id) => id.toString() === userId);

    if (isOwner || (isMember && !isRemoved)) {
        return { roomCode: normalizedCode, visibility, status: "approved" };
    }
    const isPending =
        Array.isArray(room.pendingRequests) &&
        room.pendingRequests.some((r) => r.user?.toString?.() === userId);
    // Check pending BEFORE removed so removed members awaiting re-approval stay in waiting state.
    if (isPending) {
        return { roomCode: normalizedCode, visibility, status: "pending" };
    }
    if (isRemoved) {
        return { roomCode: normalizedCode, visibility, status: "removed" };
    }

    return {
        roomCode: normalizedCode,
        visibility,
        status: "none"
    };
};

export const decideJoinRequest = async ({
    roomCode,
    ownerId,
    requesterUserId,
    decision,
    RoomModel = Room,
    onRequestDecided = null
}) => {
    const normalizedCode = roomCode.trim().toUpperCase();
    const room = await RoomModel.findOne({ roomCode: normalizedCode });
    if (!room) {
        throw new AppError("Room not found", 404, {
            errorType: "not_found",
            expose: true
        });
    }
    if (room.createdBy.toString() !== ownerId) {
        throw new AppError("Only the room owner can manage join requests", 403, {
            errorType: "forbidden",
            expose: true
        });
    }

    const isApprove = decision === "approve";
    let updatedRoom = null;

    if (typeof RoomModel.findOneAndUpdate === "function") {
        const update = isApprove
            ? {
                  $pull: {
                      pendingRequests: { user: requesterUserId },
                      removedUsers: requesterUserId
                  },
                  $addToSet: { members: requesterUserId }
              }
            : {
                  $pull: {
                      pendingRequests: { user: requesterUserId }
                  }
              };

        updatedRoom = await RoomModel.findOneAndUpdate(
            {
                roomCode: normalizedCode,
                createdBy: ownerId,
                "pendingRequests.user": requesterUserId
            },
            update,
            { returnDocument: "after" }
        );
    } else {
        const idx = (room.pendingRequests || []).findIndex(
            (r) => r.user?.toString?.() === requesterUserId
        );
        if (idx !== -1) {
            room.pendingRequests.splice(idx, 1);
            if (isApprove) {
                if (!room.members.some((id) => id.toString() === requesterUserId)) {
                    room.members.push(requesterUserId);
                }
                room.removedUsers = (room.removedUsers || []).filter(
                    (id) => id.toString() !== requesterUserId
                );
            }
            await room.save();
            updatedRoom = room;
        }
    }

    if (!updatedRoom) {
        throw new AppError("Join request is no longer pending", 409, {
            errorType: "conflict",
            expose: true
        });
    }

    const requests = Array.isArray(updatedRoom.pendingRequests)
        ? updatedRoom.pendingRequests.map(serializeRequest)
        : [];

    if (typeof onRequestDecided === "function") {
        onRequestDecided({
            roomCode: normalizedCode,
            ownerId,
            requesterUserId,
            status: isApprove ? "approved" : "rejected",
            requests
        });
    }

    return {
        roomCode: normalizedCode,
        requesterUserId,
        status: isApprove ? "approved" : "rejected",
        requests
    };
};

export const leaveRoomVoluntarily = async ({
    roomCode,
    userId,
    RoomModel = Room,
    onMemberLeft = null
}) => {
    const normalizedCode = roomCode.trim().toUpperCase();
    const room = await RoomModel.findOne({ roomCode: normalizedCode });
    if (!room) {
        throw new AppError("Room not found", 404, {
            errorType: "not_found",
            expose: true
        });
    }

    const visibility = getRoomVisibility(room);
    const isOwner = room.createdBy.toString() === userId;

    // Owner keeps immutable ownership and membership so they can always return.
    if (isOwner) {
        return {
            roomCode: normalizedCode,
            visibility,
            isOwner: true,
            leftMembership: false,
            message: "Left the editor. As the owner, you can return anytime."
        };
    }

    // Voluntary departure removes membership WITHOUT adding to removedUsers (bans).
    if (typeof RoomModel.updateOne === "function") {
        await RoomModel.updateOne(
            { roomCode: normalizedCode },
            { $pull: { members: userId } }
        );
    } else {
        room.members = (room.members || []).filter((id) => id.toString() !== userId);
        await room.save();
    }

    if (typeof onMemberLeft === "function") {
        onMemberLeft({ roomCode: normalizedCode, userId });
    }

    return {
        roomCode: normalizedCode,
        visibility,
        isOwner: false,
        leftMembership: true,
        message:
            visibility === "private"
                ? "You left the private room. You'll need the owner's approval to join again."
                : "You left the room."
    };
};
