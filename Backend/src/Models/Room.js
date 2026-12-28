import mongoose from "mongoose";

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

        createdBy: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
            required: true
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