import mongoose from "mongoose";

const pendingRequestSchema = new mongoose.Schema(
    {
        user: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
            required: true
        },
        username: {
            type: String,
            required: true,
            trim: true
        },
        requestedAt: {
            type: Date,
            default: Date.now
        },
        isReentry: {
            type: Boolean,
            default: false
        }
    },
    { _id: false }
);

const roomSchema = new mongoose.Schema(
    {
        roomCode: {
            type: String,
            required: true,
            unique: true
        },

        name: {
            type: String,
            trim: true
        },

        visibility: {
            type: String,
            enum: ["public", "private"],
            default: "public"
        },

        createdBy: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
            required: true,
            immutable: true
        },

        members: [
            {
                type: mongoose.Schema.Types.ObjectId,
                ref: "User"
            }
        ],

        removedUsers: [
            {
                type: mongoose.Schema.Types.ObjectId,
                ref: "User"
            }
        ],

        pendingRequests: {
            type: [pendingRequestSchema],
            default: []
        },

        code: {
            type: String,
            default: ""
        },

        language: {
            type: String,
            default: "javascript"
        }
    },

    { timestamps: true }
);

const Room = mongoose.model("Room", roomSchema);

export default Room;
