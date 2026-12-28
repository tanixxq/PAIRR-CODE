import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import jwt from "jsonwebtoken";
import { io as ioClient } from "socket.io-client";
import { attachSocketServer } from "../src/socket.js";
import { computeMinimalTextDiff } from "../../Frontend/src/utils/textDiff.js";

const TEST_SECRET = "test-secret-key-that-is-at-least-32-chars";
const silentLogger = { log() {}, warn() {}, error() {} };

function createDbFixture() {
    const users = new Map([
        ["owner-1", { _id: "owner-1", username: "owner" }],
        ["member-1", { _id: "member-1", username: "alice" }]
    ]);

    const rooms = new Map([
        [
            "PERSIST1",
            {
                roomCode: "PERSIST1",
                createdBy: "owner-1",
                members: ["owner-1", "member-1"],
                removedUsers: [],
                code: "print('saved')",
                language: "python",
                async save() {
                    return this;
                }
            }
        ]
    ]);

    const writes = [];
    let updateOneImpl = async ({ roomCode }, { $set }) => {
        const doc = rooms.get(roomCode);
        if (doc) {
            if (typeof $set.code === "string") doc.code = $set.code;
            if (typeof $set.language === "string") doc.language = $set.language;
        }
        writes.push({ roomCode, ...$set });
        return { modifiedCount: doc ? 1 : 0 };
    };

    const RoomModel = {
        async findOne({ roomCode }) {
            return rooms.get(roomCode) || null;
        },
        updateOne(filter, update) {
            return updateOneImpl(filter, update);
        }
    };

    const UserModel = {
        async findById(id) {
            return users.get(id) || null;
        }
    };

    return {
        users,
        rooms,
        writes,
        setUpdateOne(fn) {
            updateOneImpl = fn;
        },
        RoomModel,
        UserModel
    };
}

function waitEvt(client, event, timeoutMs = 1500) {
    return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`Timeout waiting for ${event}`)), timeoutMs);
        client.once(event, (payload) => {
            clearTimeout(t);
            resolve(payload);
        });
    });
}

test("hydrates persisted code/language on join and survives simulated server restart", async () => {
    const db = createDbFixture();

    const startInstance = async () => {
        const server = http.createServer();
        const result = attachSocketServer(server, {
            jwtSecret: TEST_SECRET,
            RoomModel: db.RoomModel,
            UserModel: db.UserModel,
            getAllowedOrigins: () => ["http://localhost:5173"],
            persistDebounceMs: 30,
            logger: silentLogger
        });
        await new Promise((r) => server.listen(0, "127.0.0.1", r));
        return { ...result, url: `http://127.0.0.1:${server.address().port}` };
    };

    const sign = (id) => jwt.sign({ id }, TEST_SECRET, { expiresIn: "1h" });

    // Instance 1: hydrate saved DB state, edit code + language, leave (flushes), shutdown
    const s1 = await startInstance();
    let s2, c1, c2;
    try {
        c1 = ioClient(s1.url, { auth: { token: sign("owner-1") }, transports: ["websocket"], reconnection: false });
        await waitEvt(c1, "connect");

        const init1Promise = waitEvt(c1, "init-state");
        c1.emit("join-room", "PERSIST1");
        const init1 = await init1Promise;
        assert.deepEqual(init1, { code: "print('saved')", language: "python", visibility: "public" });

        c1.emit("code-change", { roomCode: "PERSIST1", code: "console.log('v2')" });
        c1.emit("language-change", { roomCode: "PERSIST1", language: "javascript" });
        await new Promise((r) => setTimeout(r, 40));
        await s1.flushAll();

        c1.disconnect();
        await new Promise((r) => s1.io.close(r));
        c1 = null;

        // Instance 2 (fresh in-memory Maps): must hydrate v2 from MongoDB
        s2 = await startInstance();
        c2 = ioClient(s2.url, { auth: { token: sign("owner-1") }, transports: ["websocket"], reconnection: false });
        await waitEvt(c2, "connect");

        const init2Promise = waitEvt(c2, "init-state");
        c2.emit("join-room", "PERSIST1");
        const init2 = await init2Promise;
        assert.deepEqual(init2, { code: "console.log('v2')", language: "javascript", visibility: "public" });

        // Legitimately empty code is also persisted and hydrated via init-state
        c2.emit("code-change", { roomCode: "PERSIST1", code: "" });
        await new Promise((r) => setTimeout(r, 40));
        await s2.flushAll();
        assert.equal(db.rooms.get("PERSIST1").code, "");
    } finally {
        c1?.disconnect();
        c2?.disconnect();
        if (s1?.io?.httpServer?.listening) {
            await new Promise((r) => s1.io.close(r));
        }
        if (s2?.io?.httpServer?.listening) {
            await new Promise((r) => s2.io.close(r));
        }
    }
});

test("ordered persistence ensures stale in-flight write never overwrites newer code", async () => {
    const db = createDbFixture();
    let releaseFirstWrite;
    let firstWriteStarted = false;
    const savedCodes = [];

    db.setUpdateOne(async ({ roomCode }, { $set }) => {
        if (!firstWriteStarted) {
            firstWriteStarted = true;
            await new Promise((resolve) => {
                releaseFirstWrite = resolve;
            });
        }
        const doc = db.rooms.get(roomCode);
        doc.code = $set.code;
        doc.language = $set.language;
        savedCodes.push($set.code);
        return { modifiedCount: 1 };
    });

    const server = http.createServer();
    const { io, flushAll } = attachSocketServer(server, {
        jwtSecret: TEST_SECRET,
        RoomModel: db.RoomModel,
        UserModel: db.UserModel,
        getAllowedOrigins: () => ["http://localhost:5173"],
        persistDebounceMs: 1000,
        logger: silentLogger
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${server.address().port}`;
    const c = ioClient(url, {
        auth: { token: jwt.sign({ id: "owner-1" }, TEST_SECRET, { expiresIn: "1h" }) },
        transports: ["websocket"],
        reconnection: false
    });

    try {
        await waitEvt(c, "connect");
        const initP = waitEvt(c, "init-state");
        c.emit("join-room", "PERSIST1");
        await initP;

        c.emit("code-change", { roomCode: "PERSIST1", code: "v1" });
        await new Promise((r) => setTimeout(r, 30));
        const flushPromise = flushAll();
        await new Promise((r) => setTimeout(r, 30));

        // Newer edit arrives while v1 write is still in flight
        c.emit("code-change", { roomCode: "PERSIST1", code: "v2-newest" });
        await new Promise((r) => setTimeout(r, 30));

        releaseFirstWrite();
        await flushPromise;

        assert.equal(db.rooms.get("PERSIST1").code, "v2-newest");
        assert.equal(savedCodes.at(-1), "v2-newest");
    } finally {
        c.disconnect();
        await new Promise((r) => io.close(r));
    }
});

test("removed member cannot rejoin during in-flight removal race or after removal", async () => {
    const db = createDbFixture();
    let releaseSave;
    const room = db.rooms.get("PERSIST1");
    let holdSave = true;
    room.save = async function () {
        if (holdSave) {
            holdSave = false;
            await new Promise((resolve) => {
                releaseSave = resolve;
            });
        }
        return this;
    };

    const server = http.createServer();
    const { io } = attachSocketServer(server, {
        jwtSecret: TEST_SECRET,
        RoomModel: db.RoomModel,
        UserModel: db.UserModel,
        getAllowedOrigins: () => ["http://localhost:5173"],
        logger: silentLogger
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${server.address().port}`;
    const sign = (id) => jwt.sign({ id }, TEST_SECRET, { expiresIn: "1h" });

    const owner = ioClient(url, { auth: { token: sign("owner-1") }, transports: ["websocket"], reconnection: false });
    const alice1 = ioClient(url, { auth: { token: sign("member-1") }, transports: ["websocket"], reconnection: false });
    const alice2 = ioClient(url, { auth: { token: sign("member-1") }, transports: ["websocket"], reconnection: false });

    try {
        await Promise.all([waitEvt(owner, "connect"), waitEvt(alice1, "connect"), waitEvt(alice2, "connect")]);
        const oJoin = waitEvt(owner, "room-users");
        owner.emit("join-room", "PERSIST1");
        await oJoin;
        const aJoin = waitEvt(alice1, "room-users");
        alice1.emit("join-room", "PERSIST1");
        await aJoin;

        // Owner kicks Alice; room.save() is paused mid-flight
        owner.emit("remove-member", { roomCode: "PERSIST1", targetSocketId: alice1.id });
        await new Promise((r) => setTimeout(r, 30));

        // While removal is in flight, alice2 tries to join -> must be denied!
        const deniedInFlight = waitEvt(alice2, "room-access-denied");
        alice2.emit("join-room", "PERSIST1");
        const inFlightReason = await deniedInFlight;
        assert.match(inFlightReason.reason, /removed/i);

        // Complete removal save -> alice1 kicked and alice2 still denied via DB removedUsers
        const kicked1 = waitEvt(alice1, "member-removed");
        releaseSave();
        await kicked1;
        assert.equal(room.removedUsers.includes("member-1"), true);

        const deniedAfter = waitEvt(alice2, "room-access-denied");
        alice2.emit("join-room", "PERSIST1");
        const afterReason = await deniedAfter;
        assert.match(afterReason.reason, /removed/i);
    } finally {
        owner.disconnect();
        alice1.disconnect();
        alice2.disconnect();
        await new Promise((r) => io.close(r));
    }
});

test("computeMinimalTextDiff computes minimal prefix/suffix edits accurately", () => {
    assert.equal(computeMinimalTextDiff("hello", "hello"), null);
    assert.deepEqual(computeMinimalTextDiff("hello world", "hello JS world"), {
        startOffset: 6,
        endOffset: 6,
        text: "JS "
    });
    assert.deepEqual(computeMinimalTextDiff("abcde", "abXde"), {
        startOffset: 2,
        endOffset: 3,
        text: "X"
    });
    assert.deepEqual(computeMinimalTextDiff("hello", ""), {
        startOffset: 0,
        endOffset: 5,
        text: ""
    });
    assert.deepEqual(computeMinimalTextDiff("", "new"), {
        startOffset: 0,
        endOffset: 0,
        text: "new"
    });
});

test("username-updated propagates across multiple tabs for the same user", async () => {
    const db = createDbFixture();
    const server = http.createServer();
    const { io } = attachSocketServer(server, {
        jwtSecret: TEST_SECRET,
        RoomModel: db.RoomModel,
        UserModel: db.UserModel,
        getAllowedOrigins: () => ["http://localhost:5173"],
        logger: silentLogger
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${server.address().port}`;
    const token = jwt.sign({ id: "owner-1" }, TEST_SECRET, { expiresIn: "1h" });

    const tab1 = ioClient(url, { auth: { token }, transports: ["websocket"], reconnection: false });
    const tab2 = ioClient(url, { auth: { token }, transports: ["websocket"], reconnection: false });

    try {
        await Promise.all([waitEvt(tab1, "connect"), waitEvt(tab2, "connect")]);
        const j1 = waitEvt(tab1, "room-users"); tab1.emit("join-room", "PERSIST1"); await j1;
        const j2 = waitEvt(tab2, "room-users"); tab2.emit("join-room", "PERSIST1"); await j2;

        db.users.get("owner-1").username = "owner_renamed";
        const updatedP = waitEvt(tab2, "room-users");
        tab1.emit("username-updated");
        const list = await updatedP;
        // Grouped by unique userId -> 1 entry with 2 active sessions
        assert.equal(list.length, 1);
        assert.equal(list[0].username, "owner_renamed");
        assert.equal(list[0].sessionCount, 2);
        assert.equal(list[0].isOwner, true);
    } finally {
        tab1.disconnect();
        tab2.disconnect();
        await new Promise((r) => io.close(r));
    }
});

test("typing-start is deduplicated per socket and cleared cleanly on stop or disconnect", async () => {
    const db = createDbFixture();
    const server = http.createServer();
    const { io } = attachSocketServer(server, {
        jwtSecret: TEST_SECRET,
        RoomModel: db.RoomModel,
        UserModel: db.UserModel,
        getAllowedOrigins: () => ["http://localhost:5173"],
        logger: silentLogger
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${server.address().port}`;
    const sign = (id) => jwt.sign({ id }, TEST_SECRET, { expiresIn: "1h" });

    const owner = ioClient(url, { auth: { token: sign("owner-1") }, transports: ["websocket"], reconnection: false });
    const alice = ioClient(url, { auth: { token: sign("member-1") }, transports: ["websocket"], reconnection: false });

    try {
        await Promise.all([waitEvt(owner, "connect"), waitEvt(alice, "connect")]);
        const j1 = waitEvt(owner, "room-users"); owner.emit("join-room", "PERSIST1"); await j1;
        const j2 = waitEvt(alice, "room-users"); alice.emit("join-room", "PERSIST1"); await j2;

        const starts = [];
        const stops = [];
        owner.on("typing-start", (id) => starts.push(id));
        owner.on("typing-stop", (id) => stops.push(id));

        const aliceId = alice.id;
        // Repeated typing-start from same socket broadcasts only ONCE
        alice.emit("typing-start", "PERSIST1");
        alice.emit("typing-start", "PERSIST1");
        alice.emit("typing-start", "PERSIST1");
        await new Promise((r) => setTimeout(r, 60));
        assert.deepEqual(starts, [aliceId]);

        // Disconnect clears typing state and broadcasts typing-stop ONCE
        alice.disconnect();
        await new Promise((r) => setTimeout(r, 60));
        assert.deepEqual(stops, [aliceId]);
    } finally {
        owner.disconnect();
        alice.disconnect();
        await new Promise((r) => io.close(r));
    }
});
