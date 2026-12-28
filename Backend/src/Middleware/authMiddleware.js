import jwt from "jsonwebtoken";

export const protect = (req, res, next) => {
    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith("Bearer ")) {
        return res.status(401).json({
            message: "Not authorized, no token",
            errorType: "auth_error"
        });
    }

    const token = authHeader.split(" ")[1];
    if (!token) {
        return res.status(401).json({
            message: "Not authorized, no token",
            errorType: "auth_error"
        });
    }

    try {
        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        if (!decoded || typeof decoded.id !== "string") {
            return res.status(401).json({
                message: "Not authorized, invalid token",
                errorType: "auth_error"
            });
        }

        req.userId = decoded.id;
        next();
    } catch (error) {
        const message =
            error?.name === "TokenExpiredError"
                ? "Session expired, please log in again"
                : "Not authorized, invalid token";
        return res.status(401).json({
            message,
            errorType: "auth_error"
        });
    }
};
