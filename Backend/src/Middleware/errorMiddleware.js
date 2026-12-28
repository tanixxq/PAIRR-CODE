import { AppError } from "../utils/AppError.js";

export function notFoundHandler(req, res) {
    res.status(404).json({
        message: "Route not found",
        errorType: "not_found"
    });
}

// eslint-disable-next-line no-unused-vars
export function errorHandler(err, req, res, next) {
    if (err instanceof AppError) {
        return res.status(err.statusCode).json({
            message: err.expose ? err.message : "Internal server error",
            errorType: err.errorType
        });
    }

    // Express body-parser malformed JSON
    if (err instanceof SyntaxError && err.status === 400 && "body" in err) {
        return res.status(400).json({
            message: "Invalid JSON payload",
            errorType: "validation_error"
        });
    }

    // Express body-parser payload too large
    if (err?.type === "entity.too.large" || err?.status === 413) {
        return res.status(413).json({
            message: "Request payload too large",
            errorType: "validation_error"
        });
    }

    // MongoDB duplicate key error
    if (err?.code === 11000) {
        return res.status(409).json({
            message: "A record with that value already exists",
            errorType: "conflict"
        });
    }

    // Mongoose schema validation / cast errors
    if (err?.name === "ValidationError" || err?.name === "CastError") {
        return res.status(400).json({
            message: "Invalid request data",
            errorType: "validation_error"
        });
    }

    console.error("UNHANDLED SERVER ERROR:", err?.message || err);

    return res.status(500).json({
        message: "Internal server error",
        errorType: "internal_error"
    });
}
