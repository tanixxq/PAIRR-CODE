import { AppError } from "../utils/AppError.js";

export function createExecuteController(getCoordinator) {
    return async (req, res) => {
        try {
            const { roomCode, language, code, input, shareInput } = req.body || {};
            const coordinator =
                typeof getCoordinator === "function"
                    ? getCoordinator(req)
                    : getCoordinator;

            const payload = await coordinator.executeInRoom({
                roomCode,
                userId: req.userId,
                language,
                code,
                input: input === undefined ? "" : input,
                shareInput
            });

            return res.status(200).json(payload);
        } catch (error) {
            if (error instanceof AppError) {
                return res.status(error.statusCode).json({
                    message: error.expose ? error.message : "Execution failed",
                    errorType: error.errorType,
                    ...(error.activeRun ? { activeRun: error.activeRun } : {})
                });
            }

            console.error("EXECUTE ERROR:", error?.message || error);
            return res.status(500).json({
                message: "Execution failed",
                errorType: "infrastructure"
            });
        }
    };
}

export const run = createExecuteController((req) => req.app.locals.executionCoordinator);
