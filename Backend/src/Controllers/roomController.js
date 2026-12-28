import {
    createRoom,
    decideJoinRequest,
    getJoinRequestStatus,
    joinRoom,
    leaveRoomVoluntarily,
    listJoinRequests
} from "../Services/roomServices.js";
import {
    validateRoomCodeInput,
    validateRoomName,
    validateUserIdParam,
    validateVisibility
} from "../utils/validators.js";

export const create = async (req, res, next) => {
    try {
        const name = validateRoomName(req.body?.name);
        const visibility = validateVisibility(req.body?.visibility);
        const room = await createRoom({ name, visibility, userId: req.userId });
        return res.status(201).json({ message: "Room created", room });
    } catch (error) {
        return next(error);
    }
};

export const join = async (req, res, next) => {
    try {
        const roomCode = validateRoomCodeInput(req.body?.roomCode);
        const socketControls = req.app.locals.socketControls;
        const result = await joinRoom({
            roomCode,
            userId: req.userId,
            onJoinRequestCreated: socketControls
                ? (payload) => socketControls.notifyOwnerJoinRequest(payload)
                : null
        });

        if (result.status === "pending") {
            return res.status(202).json({
                message: result.alreadyPending
                    ? result.isReentry
                        ? "Your re-entry request is already pending owner approval."
                        : "Your join request is already pending owner approval."
                    : result.isReentry
                      ? "Re-entry request sent. Waiting for owner approval."
                      : "Join request sent. Waiting for owner approval.",
                ...result
            });
        }

        return res.status(200).json({ message: "Joined room", ...result });
    } catch (error) {
        return next(error);
    }
};

export const getRequests = async (req, res, next) => {
    try {
        const roomCode = validateRoomCodeInput(req.params.roomCode);
        const result = await listJoinRequests({ roomCode, ownerId: req.userId });
        return res.status(200).json(result);
    } catch (error) {
        return next(error);
    }
};

export const getRequestStatus = async (req, res, next) => {
    try {
        const roomCode = validateRoomCodeInput(req.params.roomCode);
        const result = await getJoinRequestStatus({ roomCode, userId: req.userId });
        return res.status(200).json(result);
    } catch (error) {
        return next(error);
    }
};

export const approveRequest = async (req, res, next) => {
    try {
        const roomCode = validateRoomCodeInput(req.params.roomCode);
        const requesterUserId = validateUserIdParam(req.params.userId);
        const socketControls = req.app.locals.socketControls;
        const result = await decideJoinRequest({
            roomCode,
            ownerId: req.userId,
            requesterUserId,
            decision: "approve",
            onRequestDecided: socketControls
                ? (payload) => socketControls.notifyRequestDecided(payload)
                : null
        });
        return res.status(200).json({ message: "Join request approved", ...result });
    } catch (error) {
        return next(error);
    }
};

export const rejectRequest = async (req, res, next) => {
    try {
        const roomCode = validateRoomCodeInput(req.params.roomCode);
        const requesterUserId = validateUserIdParam(req.params.userId);
        const socketControls = req.app.locals.socketControls;
        const result = await decideJoinRequest({
            roomCode,
            ownerId: req.userId,
            requesterUserId,
            decision: "reject",
            onRequestDecided: socketControls
                ? (payload) => socketControls.notifyRequestDecided(payload)
                : null
        });
        return res.status(200).json({ message: "Join request rejected", ...result });
    } catch (error) {
        return next(error);
    }
};

export const leave = async (req, res, next) => {
    try {
        const roomCode = validateRoomCodeInput(req.params.roomCode);
        const socketControls = req.app.locals.socketControls;
        const result = await leaveRoomVoluntarily({
            roomCode,
            userId: req.userId,
            onMemberLeft: socketControls
                ? ({ roomCode: code, userId }) =>
                      socketControls.revokeUserFromRoom(code, userId, { reason: "left" })
                : null
        });
        return res.status(200).json(result);
    } catch (error) {
        return next(error);
    }
};
