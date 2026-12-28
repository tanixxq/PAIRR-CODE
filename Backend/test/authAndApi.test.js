import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import app from "../src/App.js";
import { AppError } from "../src/utils/AppError.js";
import { errorHandler } from "../src/Middleware/errorMiddleware.js";
import {
    validateLoginInput,
    validateRegisterInput,
    validateRoomCodeInput,
    validateRoomName,
    validateUsernameInput
} from "../src/utils/validators.js";
import { createRoom, generateRoomCode, joinRoom } from "../src/Services/roomServices.js";

test("validators reject non-string operator objects, weak passwords, bad emails and malformed room codes", () => {
    assert.throws(
        () => validateRegisterInput({ username: { $ne: "" }, email: "a@b.com", password: "Password123!" }),
        (err) => err instanceof AppError && err.statusCode === 400
    );
    assert.throws(
        () => validateRegisterInput({ username: "alice", email: "not-an-email", password: "Password123!" }),
        (err) => err instanceof AppError && err.statusCode === 400
    );
    assert.throws(
        () => validateRegisterInput({ username: "alice", email: "a@b.com", password: "short" }),
        (err) => err instanceof AppError && err.statusCode === 400
    );
    assert.deepEqual(
        validateRegisterInput({ username: " alice_1 ", email: " Alice@Example.COM ", password: "Password123!" }),
        { username: "alice_1", email: "alice@example.com", password: "Password123!" }
    );

    // Login preserves legacy short passwords while rejecting operator objects
    assert.deepEqual(validateLoginInput({ email: " Old@Ex.com ", password: "abc" }), {
        email: "old@ex.com",
        password: "abc"
    });
    assert.throws(
        () => validateLoginInput({ email: { $gt: "" }, password: "abc" }),
        (err) => err instanceof AppError && err.statusCode === 400
    );

    assert.throws(() => validateUsernameInput({ username: "ab" }), /3–20/);
    assert.throws(() => validateUsernameInput({ username: "a".repeat(21) }), /3–20/);
    assert.equal(validateUsernameInput({ username: " valid.user-1 " }), "valid.user-1");

    assert.equal(validateRoomName(undefined), "");
    assert.throws(() => validateRoomName("x".repeat(61)), /60 characters/);

    // Accepts existing 5-char codes and new 6-char codes
    assert.equal(validateRoomCodeInput(" abc12 "), "ABC12");
    assert.equal(validateRoomCodeInput("abc123"), "ABC123");
    assert.throws(() => validateRoomCodeInput("ab"), /Invalid room code/);
});

test("generateRoomCode creates 6-char codes and createRoom retries on E11000 collision", async () => {
    const code = generateRoomCode();
    assert.match(code, /^[A-Z2-9]{6}$/);

    const sequence = ["DUP111", "DUP111", "UNQ222"];
    let idx = 0;
    const created = await createRoom({
        name: "My Room",
        userId: "user-1",
        codeGenerator: () => sequence[idx++],
        RoomModel: {
            async create(doc) {
                if (doc.roomCode === "DUP111") {
                    const err = new Error("duplicate");
                    err.code = 11000;
                    throw err;
                }
                return doc;
            }
        }
    });

    assert.equal(created.roomCode, "UNQ222");
    assert.equal(created.code, "");
    assert.equal(created.language, "javascript");
    assert.deepEqual(created.removedUsers, []);
});

test("joinRoom requires owner re-approval for removed users (no direct reentry)", async () => {
    const room = {
        roomCode: "ROOM99",
        visibility: "public",
        createdBy: "owner-1",
        members: ["owner-1"],
        removedUsers: ["kicked-1"],
        pendingRequests: [],
        async save() {
            return this;
        }
    };
    const RoomModel = { async findOne() { return room; } };
    const UserModel = { async findById(id) { return { _id: id, username: "kicked_user" }; } };

    const res = await joinRoom({ roomCode: "room99", userId: "kicked-1", RoomModel, UserModel });
    assert.equal(res.status, "pending");
    assert.equal(res.isReentry, true);
    assert.equal("room" in res, false);
    assert.equal(room.members.includes("kicked-1"), false);
    assert.equal(room.removedUsers.includes("kicked-1"), true);

    await assert.rejects(
        () => joinRoom({ roomCode: "MISSING", userId: "owner-1", RoomModel: { async findOne() { return null; } } }),
        (err) => err instanceof AppError && err.statusCode === 404
    );
});

test("errorHandler formats duplicate key, validation, malformed JSON, and hides internal errors", () => {
    const makeRes = () => ({
        statusCode: 200,
        body: null,
        status(code) { this.statusCode = code; return this; },
        json(payload) { this.body = payload; return this; }
    });

    const dupRes = makeRes();
    errorHandler({ code: 11000, message: "E11000 index users.$email_1" }, {}, dupRes, () => {});
    assert.equal(dupRes.statusCode, 409);
    assert.ok(!dupRes.body.message.includes("E11000"));

    const jsonErr = new SyntaxError("Unexpected token");
    jsonErr.status = 400;
    jsonErr.body = "{bad";
    const jsonRes = makeRes();
    errorHandler(jsonErr, {}, jsonRes, () => {});
    assert.equal(jsonRes.statusCode, 400);

    const internalRes = makeRes();
    const origError = console.error;
    console.error = () => {};
    try {
        errorHandler(new Error("database password leaked"), {}, internalRes, () => {});
    } finally {
        console.error = origError;
    }
    assert.equal(internalRes.statusCode, 500);
    assert.equal(internalRes.body.message, "Internal server error");
});

test("Express app sets Helmet headers, returns JSON 404, 400 on malformed JSON, and 503 on disconnected /health", async () => {
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;

    try {
        const health = await fetch(`${base}/health`);
        assert.equal(health.status, 503);
        assert.equal(health.headers.get("x-powered-by"), null);
        assert.ok(health.headers.get("x-content-type-options"));
        const healthBody = await health.json();
        assert.equal(healthBody.database, "disconnected");

        const missing = await fetch(`${base}/api/does-not-exist`);
        assert.equal(missing.status, 404);
        const missingBody = await missing.json();
        assert.equal(missingBody.errorType, "not_found");

        const badJson = await fetch(`${base}/api/auth/login`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: "{not-json"
        });
        assert.equal(badJson.status, 400);
        const badJsonBody = await badJson.json();
        assert.equal(badJsonBody.message, "Invalid JSON payload");
    } finally {
        await new Promise((r) => server.close(r));
    }
});
