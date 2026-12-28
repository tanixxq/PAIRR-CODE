import { createRoom, joinRoom } from "../Services/roomServices.js";
import { validateRoomCodeInput, validateRoomName } from "../utils/validators.js";

export const create = async (req, res, next) => {
    try {
        const name = validateRoomName(req.body?.name);
        const room = await createRoom({ name, userId: req.userId });
        return res.status(201).json({ message: "Room created", room });
    } catch (error) {
        return next(error);
    }
};

export const join = async (req, res, next) => {
    try {
        const roomCode = validateRoomCodeInput(req.body?.roomCode);
        const room = await joinRoom({ roomCode, userId: req.userId });
        return res.status(200).json({ message: "Joined room", room });
    } catch (error) {
        return next(error);
    }
};
