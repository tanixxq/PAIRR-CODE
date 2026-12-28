import { executeCode } from "../Services/executeServices.js";
import { AppError } from "../utils/AppError.js";

export function createExecuteController(runExecution = executeCode) {
    return async (req, res) => {
        try {
            const { language, code, input } = req.body || {};

            const result = await runExecution({
                language,
                code,
                input: input === undefined ? "" : input
            });

            return res.status(200).json(result);
        } catch (error) {
            if (error instanceof AppError) {
                return res.status(error.statusCode).json({
                    message: error.expose ? error.message : "Execution failed",
                    errorType: error.errorType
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

export const run = createExecuteController(executeCode);
