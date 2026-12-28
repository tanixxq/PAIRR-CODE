import {
    getUserProfile,
    loginUser,
    registerUser,
    updateUsername
} from "../Services/AuthServices.js";
import {
    validateLoginInput,
    validateRegisterInput,
    validateUsernameInput
} from "../utils/validators.js";

export const register = async (req, res, next) => {
    try {
        const input = validateRegisterInput(req.body);
        const user = await registerUser(input);
        return res.status(201).json({ message: "User registered successfully", user });
    } catch (error) {
        return next(error);
    }
};

export const login = async (req, res, next) => {
    try {
        const input = validateLoginInput(req.body);
        const result = await loginUser(input);
        return res.status(200).json({ message: "Login successful", ...result });
    } catch (error) {
        return next(error);
    }
};

export const me = async (req, res, next) => {
    try {
        const user = await getUserProfile(req.userId);
        return res.status(200).json({
            message: "You are authenticated",
            userId: req.userId,
            user
        });
    } catch (error) {
        return next(error);
    }
};

export const changeUsername = async (req, res, next) => {
    try {
        const cleanUsername = validateUsernameInput(req.body);
        const user = await updateUsername({
            userId: req.userId,
            username: cleanUsername
        });

        return res.status(200).json({
            message: "Username updated successfully",
            user: {
                id: user._id,
                username: user.username,
                email: user.email
            }
        });
    } catch (error) {
        return next(error);
    }
};
