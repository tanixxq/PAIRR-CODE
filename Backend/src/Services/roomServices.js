import crypto from "node:crypto";
import Room from "../Models/Room.js";
import { AppError } from "../utils/AppError.js";

const ROOM_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no confusing O/0, I/1
const ROOM_CODE_LENGTH = 6;
const MAX_CODE_ATTEMPTS = 10;

export function generateRoomCode(length = ROOM_CODE_LENGTH) {
    let code = "";
    for (let i = 0; i < length; i++) {
        code += ROOM_CODE_ALPHABET[crypto.randomInt(0, ROOM_CODE_ALPHABET.length)];
    }
    return code;
}

export const createRoom = async ({ name, userId, RoomModel = Room, codeGenerator = generateRoomCode }) => {
    for (let attempt = 0; attempt < MAX_CODE_ATTEMPTS; attempt++) {
        const roomCode = codeGenerator();

        try {
            const room = await RoomModel.create({
                roomCode,
                name,
                createdBy: userId,
                members: [userId],
                removedUsers: [],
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

export const joinRoom = async ({ roomCode, userId, RoomModel = Room }) => {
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

    const isRemoved = Array.isArray(room.removedUsers) &&
        room.removedUsers.some((id) => id.toString() === userId);
    const isOwner = room.createdBy.toString() === userId;

    if (isRemoved && !isOwner) {
        throw new AppError(
            "You were removed from this room and need the owner's permission to rejoin.",
            403,
            { errorType: "forbidden", expose: true }
        );
    }

    const alreadyMember = room.members.some(
        (memberId) => memberId.toString() === userId
    );

    if (!alreadyMember) {
        room.members.push(userId);
        await room.save();
    }

    return room;
};
