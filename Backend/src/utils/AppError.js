export class AppError extends Error {
    constructor(message, statusCode = 500, { errorType = "internal_error", expose = statusCode < 500 } = {}) {
        super(message);
        this.name = "AppError";
        this.statusCode = statusCode;
        this.errorType = errorType;
        this.expose = expose;
    }
}
