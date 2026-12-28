import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import jwt from "jsonwebtoken";
import { io as ioClient } from "socket.io-client";
import { attachSocketServer } from "../src/socket.js";
import {
    MAX_OUTPUT_STREAM_BYTES,
    createRoomExecutionCoordinator
} from "../src/Services/roomExecutionCoordinator.js";
import { AppError } from "../src/utils/AppError.js";
import Room from "../src/Models/Room.js";

const TEST_SECRET = "test-secret-key-that-is-at-least-32-chars";
const silentLogger = { log() {}, warn() {}, error() {} };

function waitEvt(client, event, timeoutMs = 2000) {
    return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`Timeout waiting for ${event}`)), timeoutMs);
        client.once(event, (d) => {
            clearTimeout(t);
            resolve(d);
        });
    });
}

function expectNoEvt(client, event, waitMs = 120) {
    return new Promise((resolve, reject) => {
        const handler = (d) => {
            clearTimeout(t);
            reject(new Error(`Unexpected ${event}: ${JSON.stringify(d)}`));
        };
        const t = setTimeout(() => {
            client.off(event, handler);
            resolve();
        }, waitMs);
        client.once(event, handler);
    });
}

function createHarness(runExecution, extra = {}) {
    const users = new Map([
        ["owner-1", { _id: "owner-1", username: "owner_user" }],
        ["member-1", { _id: "member-1", username: "guest_user" }],
        ["outsider-1", { _id: "outsider-1", username: "outsider" }]
    ]);

    const rooms = new Map([
        [
            "EXEC01",
            {
                roomCode: "EXEC01",
                createdBy: "owner-1",
                members: ["owner-1", "member-1"],
                removedUsers: [],
                code: "",
                language: "java",
                async save() {
                    return this;
                }
            }
        ]
    ]);

    const RoomModel = {
        async findOne({ roomCode }) {
            return rooms.get(roomCode) || null;
        },
        async updateOne() {
            return { modifiedCount: 1 };
        }
    };
    const UserModel = {
        async findById(id) {
            return users.get(id) || null;
        }
    };

    const coordinator = createRoomExecutionCoordinator({
        RoomModel,
        UserModel,
        runExecution,
        logger: silentLogger,
        ...extra
    });

    const server = http.createServer();
    const { io } = attachSocketServer(server, {
        jwtSecret: TEST_SECRET,
        RoomModel,
        UserModel,
        executionCoordinator: coordinator,
        getAllowedOrigins: () => ["http://localhost:5173"],
        logger: silentLogger
    });

    const sign = (id) => jwt.sign({ id }, TEST_SECRET, { expiresIn: "1h" });

    return {
        io,
        server,
        coordinator,
        sign,
        async listen() {
            await new Promise((r) => server.listen(0, "127.0.0.1", r));
            return `http://127.0.0.1:${server.address().port}`;
        },
        async close() {
            await new Promise((r) => io.close(r));
        }
    };
}

test("Shared execution: distinct users have single owner, private stdin by default, single backend run, shared result", async () => {
    let providerCalls = 0;
    let releaseRun;
    const h = createHarness(async ({ language, code, input }) => {
        providerCalls += 1;
        assert.equal(language, "java");
        assert.equal(input, "secret-stdin-42");
        assert.ok(code.includes("Scanner"));
        await new Promise((resolve) => {
            releaseRun = resolve;
        });
        return {
            stdout: "Hello 42\n",
            stderr: "",
            compileOutput: "",
            runtimeError: "",
            message: "",
            status: "Accepted",
            statusId: 3,
            errorType: "none",
            exitCode: 0,
            time: "0.08",
            memory: 32000
        };
    });

    const url = await h.listen();
    const owner = ioClient(url, { auth: { token: h.sign("owner-1") }, transports: ["websocket"], reconnection: false });
    const guest = ioClient(url, { auth: { token: h.sign("member-1") }, transports: ["websocket"], reconnection: false });
    const outsider = ioClient(url, { auth: { token: h.sign("outsider-1") }, transports: ["websocket"], reconnection: false });

    try {
        await Promise.all([waitEvt(owner, "connect"), waitEvt(guest, "connect"), waitEvt(outsider, "connect")]);

        const u1 = waitEvt(owner, "room-users");
        owner.emit("join-room", "EXEC01");
        await u1;

        const u2 = waitEvt(guest, "room-users");
        guest.emit("join-room", "EXEC01");
        const list = await u2;

        // Verify distinct users -> ONLY room creator is owner
        assert.equal(list.length, 2);
        const owners = list.filter((u) => u.isOwner);
        assert.equal(owners.length, 1);
        assert.equal(owners[0].userId, "owner-1");
        assert.equal(owners[0].username, "owner_user");
        assert.equal(list.find((u) => u.userId === "member-1").username, "guest_user");

        // Unauthorized outsider cannot execute in room or receive broadcasts
        await assert.rejects(
            () =>
                h.coordinator.executeInRoom({
                    roomCode: "EXEC01",
                    userId: "outsider-1",
                    language: "java",
                    code: "class Main {}",
                    input: ""
                }),
            (err) => err instanceof AppError && err.statusCode === 403
        );
        assert.equal(providerCalls, 0);

        const outsiderNoStart = expectNoEvt(outsider, "execution-started");
        const outsiderNoResult = expectNoEvt(outsider, "execution-result");

        // Start execution from guest with private stdin (shareInput: false)
        const ownerStartedP = waitEvt(owner, "execution-started");
        const guestStartedP = waitEvt(guest, "execution-started");

        const execPromise = h.coordinator.executeInRoom({
            roomCode: "EXEC01",
            userId: "member-1",
            language: "java",
            code: "import java.util.Scanner; class Main {}",
            input: "secret-stdin-42",
            shareInput: false
        });

        const [ownerStarted, guestStarted] = await Promise.all([ownerStartedP, guestStartedP]);
        assert.equal(ownerStarted.runId, guestStarted.runId);
        assert.equal(ownerStarted.startedBy.username, "guest_user");
        assert.equal(ownerStarted.language, "java");
        assert.equal(ownerStarted.inputShared, false);
        assert.equal("sharedInput" in ownerStarted, false);

        // Concurrent duplicate run from owner is rejected with 409 -> provider called ONCE
        await assert.rejects(
            () =>
                h.coordinator.executeInRoom({
                    roomCode: "EXEC01",
                    userId: "owner-1",
                    language: "java",
                    code: "class Main {}",
                    input: ""
                }),
            (err) => err instanceof AppError && err.statusCode === 409 && err.activeRun?.runId === ownerStarted.runId
        );
        assert.equal(providerCalls, 1);

        // Client attempting to spoof execution-result is ignored
        const noSpoof = expectNoEvt(guest, "execution-result", 80);
        owner.emit("execution-result", { fake: true });
        await noSpoof;

        const ownerResultP = waitEvt(owner, "execution-result");
        const guestResultP = waitEvt(guest, "execution-result");
        releaseRun();

        const [execRes, ownerRes, guestRes] = await Promise.all([execPromise, ownerResultP, guestResultP]);
        assert.equal(execRes.result.stdout, "Hello 42\n");
        assert.deepEqual(ownerRes, guestRes);
        assert.equal(ownerRes.result.time, "0.08");
        assert.equal(ownerRes.result.memory, 32000);
        assert.equal("sharedInput" in ownerRes, false);

        await Promise.all([outsiderNoStart, outsiderNoResult]);
    } finally {
        owner.disconnect();
        guest.disconnect();
        outsider.disconnect();
        await h.close();
    }
});

test("Shared execution: compile error, provider failure, truncation, shareInput, and disconnect recovery", async () => {
    let mode = "compile";
    let releaseSlow;
    const h = createHarness(
        async () => {
            if (mode === "compile") {
                return {
                    stdout: "",
                    stderr: "Main.java:1: error: ';' expected",
                    compileOutput: "Main.java:1: error: ';' expected",
                    status: "Compilation Error",
                    statusId: 6,
                    errorType: "compile_error",
                    exitCode: 1
                };
            }
            if (mode === "infra") {
                throw new AppError("Execution service is temporarily unavailable.", 503, {
                    errorType: "infrastructure",
                    expose: true
                });
            }
            if (mode === "truncate") {
                return {
                    stdout: "A".repeat(MAX_OUTPUT_STREAM_BYTES + 100),
                    stderr: "",
                    status: "Accepted",
                    statusId: 3,
                    errorType: "none",
                    exitCode: 0
                };
            }
            await new Promise((r) => {
                releaseSlow = r;
            });
            return {
                stdout: "finished after disconnect",
                stderr: "",
                status: "Accepted",
                statusId: 3,
                errorType: "none",
                exitCode: 0
            };
        },
        { maxLockMs: 5000 }
    );

    const url = await h.listen();
    const owner = ioClient(url, { auth: { token: h.sign("owner-1") }, transports: ["websocket"], reconnection: false });
    const guest = ioClient(url, { auth: { token: h.sign("member-1") }, transports: ["websocket"], reconnection: false });

    try {
        await Promise.all([waitEvt(owner, "connect"), waitEvt(guest, "connect")]);
        const j1 = waitEvt(owner, "room-users"); owner.emit("join-room", "EXEC01"); await j1;
        const j2 = waitEvt(guest, "room-users"); guest.emit("join-room", "EXEC01"); await j2;

        // 1. Compilation error + explicitly shared stdin
        mode = "compile";
        const compEvtP = waitEvt(guest, "execution-result");
        await h.coordinator.executeInRoom({
            roomCode: "EXEC01",
            userId: "owner-1",
            language: "java",
            code: "class Main { bad }",
            input: "1\n2\n",
            shareInput: true
        });
        const compEvt = await compEvtP;
        assert.equal(compEvt.result.errorType, "compile_error");
        assert.equal(compEvt.inputShared, true);
        assert.equal(compEvt.sharedInput, "1\n2\n");
        assert.equal(h.coordinator.getActiveExecution("EXEC01"), null);

        // 2. Provider failure broadcasts error and releases lock
        mode = "infra";
        const infraEvtP = waitEvt(guest, "execution-result");
        await assert.rejects(
            () =>
                h.coordinator.executeInRoom({
                    roomCode: "EXEC01",
                    userId: "owner-1",
                    language: "java",
                    code: "class Main {}"
                }),
            (err) => err.statusCode === 503
        );
        const infraEvt = await infraEvtP;
        assert.equal(infraEvt.result.errorType, "infrastructure");
        assert.equal(h.coordinator.getActiveExecution("EXEC01"), null);

        // 3. Oversized output is truncated safely
        mode = "truncate";
        const truncEvtP = waitEvt(owner, "execution-result");
        await h.coordinator.executeInRoom({
            roomCode: "EXEC01",
            userId: "member-1",
            language: "java",
            code: "class Main {}"
        });
        const truncEvt = await truncEvtP;
        assert.equal(truncEvt.result.outputTruncated, true);
        assert.ok(truncEvt.result.stdout.includes("output truncated"));

        // 4. Submitter disconnects mid-run -> remaining user still gets result and lock clears
        mode = "slow";
        const startP = waitEvt(owner, "execution-started");
        const slowExecP = h.coordinator.executeInRoom({
            roomCode: "EXEC01",
            userId: "member-1",
            language: "java",
            code: "class Main {}"
        });
        await startP;
        guest.disconnect();
        await new Promise((r) => setTimeout(r, 30));

        const ownerFinishP = waitEvt(owner, "execution-result");
        releaseSlow();
        await slowExecP;
        const ownerFinish = await ownerFinishP;
        assert.equal(ownerFinish.result.stdout, "finished after disconnect");
        assert.equal(h.coordinator.getActiveExecution("EXEC01"), null);
    } finally {
        owner.disconnect();
        guest.disconnect();
        await h.close();
    }
});

test("Immutable ownership, grouped multi-tab presence, and restored previous result without auto-execution", async () => {
    assert.equal(Room.schema.path("createdBy").options.immutable, true);

    let runCalls = 0;
    const h = createHarness(async () => {
        runCalls += 1;
        return {
            stdout: "",
            stderr: "Exception in thread main",
            status: "Runtime Error (NZEC)",
            statusId: 11,
            errorType: "runtime_error",
            exitCode: 1
        };
    });

    const url = await h.listen();
    const ownerTab1 = ioClient(url, { auth: { token: h.sign("owner-1") }, transports: ["websocket"], reconnection: false });
    const ownerTab2 = ioClient(url, { auth: { token: h.sign("owner-1") }, transports: ["websocket"], reconnection: false });
    const guestTab1 = ioClient(url, { auth: { token: h.sign("member-1") }, transports: ["websocket"], reconnection: false });
    const guestTab2 = ioClient(url, { auth: { token: h.sign("member-1") }, transports: ["websocket"], reconnection: false });

    try {
        await Promise.all([
            waitEvt(ownerTab1, "connect"),
            waitEvt(ownerTab2, "connect"),
            waitEvt(guestTab1, "connect"),
            waitEvt(guestTab2, "connect")
        ]);

        for (const c of [ownerTab1, ownerTab2, guestTab1, guestTab2]) {
            const p = waitEvt(c, "room-users");
            c.emit("join-room", "EXEC01");
            await p;
        }

        // Wait for grouped presence list reflecting 2 unique users with 2 sessions each
        const grouped = await new Promise((resolve) => {
            ownerTab1.emit("username-updated");
            ownerTab1.once("room-users", resolve);
        });
        assert.equal(grouped.length, 2);
        const ownerEntry = grouped.find((u) => u.userId === "owner-1");
        const guestEntry = grouped.find((u) => u.userId === "member-1");
        assert.equal(ownerEntry.isOwner, true);
        assert.equal(ownerEntry.sessionCount, 2);
        assert.equal(guestEntry.isOwner, false);
        assert.equal(guestEntry.sessionCount, 2);

        // Execute once (runtime error)
        const liveResultP = waitEvt(ownerTab1, "execution-result");
        await h.coordinator.executeInRoom({
            roomCode: "EXEC01",
            userId: "owner-1",
            language: "java",
            code: "class Main {}"
        });
        const liveResult = await liveResultP;
        assert.equal(liveResult.isRestored, undefined);
        assert.equal(runCalls, 1);

        // Simulate owner refreshing -> receives previous result marked isRestored: true, ZERO new executions
        ownerTab1.disconnect();
        await new Promise((r) => setTimeout(r, 30));
        const ownerRefreshed = ioClient(url, { auth: { token: h.sign("owner-1") }, transports: ["websocket"], reconnection: false });
        try {
            await waitEvt(ownerRefreshed, "connect");
            const restoredP = waitEvt(ownerRefreshed, "execution-result");
            ownerRefreshed.emit("join-room", "EXEC01");
            const restored = await restoredP;
            assert.equal(restored.isRestored, true);
            assert.equal(restored.result.errorType, "runtime_error");
            assert.equal(restored.startedBy.username, "owner_user");
            assert.equal(runCalls, 1);

            // Owner cannot remove self via targetUserId
            const selfErrP = waitEvt(ownerRefreshed, "socket-error");
            ownerRefreshed.emit("remove-member", { roomCode: "EXEC01", targetUserId: "owner-1" });
            await selfErrP;

            // Remove guest by targetUserId revokes ALL guest tabs
            const k1 = waitEvt(guestTab1, "member-removed");
            const k2 = waitEvt(guestTab2, "member-removed");
            ownerRefreshed.emit("remove-member", { roomCode: "EXEC01", targetUserId: "member-1" });
            await Promise.all([k1, k2]);
        } finally {
            ownerRefreshed.disconnect();
        }
    } finally {
        ownerTab1.disconnect();
        ownerTab2.disconnect();
        guestTab1.disconnect();
        guestTab2.disconnect();
        await h.close();
    }
});
