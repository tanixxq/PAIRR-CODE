import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import User from "../Models/User.js";
import { AppError } from "../utils/AppError.js";

export const registerUser = async ({ username, email, password }) => {
    const existingUser = await User.findOne({ $or: [{ email }, { username }] });
    if (existingUser) {
        throw new AppError("User with this email or username already exists", 409, {
            errorType: "conflict",
            expose: true
        });
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    try {
        const newUser = await User.create({
            username,
            email,
            password: hashedPassword
        });

        return {
            id: newUser._id,
            username: newUser.username,
            email: newUser.email
        };
    } catch (error) {
        if (error?.code === 11000) {
            throw new AppError("User with this email or username already exists", 409, {
                errorType: "conflict",
                expose: true
            });
        }
        throw error;
    }
};

export const loginUser = async ({ email, password }) => {
    const user = await User.findOne({ email });
    if (!user) {
        throw new AppError("Invalid email or password", 401, {
            errorType: "auth_error",
            expose: true
        });
    }

    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) {
        throw new AppError("Invalid email or password", 401, {
            errorType: "auth_error",
            expose: true
        });
    }

    const token = jwt.sign(
        { id: user._id.toString() },
        process.env.JWT_SECRET,
        { expiresIn: "7d" }
    );

    return {
        token,
        user: {
            id: user._id,
            username: user.username,
            email: user.email
        }
    };
};

export const getUserProfile = async (userId) => {
    const user = await User.findById(userId).select("_id username email");
    if (!user) {
        throw new AppError("User not found", 401, {
            errorType: "auth_error",
            expose: true
        });
    }
    return {
        id: user._id,
        username: user.username,
        email: user.email
    };
};

export const updateUsername = async ({ userId, username }) => {
    const user = await User.findById(userId);
    if (!user) {
        throw new AppError("User not found", 404, {
            errorType: "not_found",
            expose: true
        });
    }

    user.username = username;

    try {
        await user.save();
    } catch (error) {
        if (error?.code === 11000) {
            throw new AppError("Username is already taken", 409, {
                errorType: "conflict",
                expose: true
            });
        }
        throw error;
    }

    return user;
};
