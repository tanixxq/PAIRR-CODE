import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import jwt from "jsonwebtoken";
import { io as ioClient } from "socket.io-client";
import { attachSocketServer } from "../src/socket.js";
import { MAX_CODE_BYTES } from "../src/config/env.js";

const TEST_SECRET = "test-secret-key-that-is-at-least-32-chars";

const silentLogger = {
    log() {},
    warn() {},
    error() {}
};

function createTestHarness({ rooms = [], users = [], roomOverrides = {} } = {}) {
    const userMap = new Map(users.map((u) => [u._id, u]));
    const roomMap = new Map(
        rooms.map((r) => [
            r.roomCode,
            {
                ...r,
                members: [...r.members],
                saveCalled: 0,
                async save() {
                    this.saveCalled += 1;
                    return this;
                }
            }
        ])
    );

    const RoomModel = {
        async findOne({ roomCode }) {
            return roomMap.get(roomCode) || null;
        },
        ...roomOverrides
    };

    const UserModel = {
        async findById(id) {
            return userMap.get(id) || null;
        }
    };

    const server = http.createServer();
    const { io, _state } = attachSocketServer(server, {
        jwtSecret: TEST_SECRET,
        RoomModel,
        UserModel,
        getAllowedOrigins: () => ["http://localhost:5173"],
        logger: silentLogger
    });

    const openClients = [];

    const signToken = (userId) => jwt.sign({ id: userId }, TEST_SECRET, { expiresIn: "1h" });

    async function listen() {
        await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
        const { port } = server.address();
        return `http://127.0.0.1:${port}`;
    }

    function connect(url, token) {
        const client = ioClient(url, {
            auth: token === undefined ? {} : { token },
            reconnection: false,
            forceNew: true,
            transports: ["websocket"]
        });
        openClients.push(client);
        return client;
    }

    function waitForConnect(client) {
        return new Promise((resolve, reject) => {
            client.once("connect", () => resolve(client));
            client.once("connect_error", reject);
        });
    }

    function waitForEvent(client, event, timeoutMs = 1500) {
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                reject(new Error(`Timed out waiting for event "${event}"`));
            }, timeoutMs);
            client.once(event, (payload) => {
                clearTimeout(timer);
                resolve(payload);
            });
        });
    }

    function expectNoEvent(client, event, waitMs = 150) {
        return new Promise((resolve, reject) => {
            const handler = (payload) => {
                clearTimeout(timer);
                reject(new Error(`Unexpected event "${event}" received: ${JSON.stringify(payload)}`));
            };
            const timer = setTimeout(() => {
                client.off(event, handler);
                resolve();
            }, waitMs);
            client.once(event, handler);
        });
    }

    async function close() {
        for (const client of openClients) {
            client.disconnect();
        }
        await new Promise((resolve) => io.close(resolve));
    }

    return {
        io,
        _state,
        roomMap,
        userMap,
        signToken,
        listen,
        connect,
        waitForConnect,
        waitForEvent,
        expectNoEvent,
        close
    };
}

function defaultFixtures() {
    return {
        users: [
            { _id: "owner-1", username: "owner" },
            { _id: "member-1", username: "alice" },
            { _id: "outsider-1", username: "mallory" }
        ],
        rooms: [
            {
                roomCode: "ROOM1",
                createdBy: "owner-1",
                members: ["owner-1", "member-1"]
            },
            {
                roomCode: "ROOM2",
                createdBy: "owner-1",
                members: ["owner-1", "member-1"]
            }
        ]
    };
}

test("Socket handshake rejects missing, malformed, and unknown-user tokens", async () => {
    const h = createTestHarness(defaultFixtures());
    const url = await h.listen();

    try {
        await assert.rejects(
            h.waitForConnect(h.connect(url, undefined)),
            /no token/i
        );
        await assert.rejects(
            h.waitForConnect(h.connect(url, { bad: "object" })),
            /no token/i
        );
        await assert.rejects(
            h.waitForConnect(h.connect(url, "not-a-jwt")),
            /invalid token/i
        );
        await assert.rejects(
            h.waitForConnect(h.connect(url, h.signToken("ghost-user"))),
            /user not found/i
        );
    } finally {
        await h.close();
    }
});

test("C-1: unjoined outsider cannot mutate, spoof, or pollute any room", async () => {
    const h = createTestHarness(defaultFixtures());
    const url = await h.listen();

    try {
        const owner = await h.waitForConnect(h.connect(url, h.signToken("owner-1")));
        const outsider = await h.waitForConnect(h.connect(url, h.signToken("outsider-1")));

        const joinedPromise = h.waitForEvent(owner, "room-users");
        owner.emit("join-room", "room1"); // also verifies lowercase normalization
        await joinedPromise;

        owner.emit("code-change", { roomCode: "ROOM1", code: "const x = 1;" });
        await new Promise((r) => setTimeout(r, 40));

        // Outsider tries to join ROOM1 directly -> denied
        const deniedPromise = h.waitForEvent(outsider, "room-access-denied");
        outsider.emit("join-room", "ROOM1");
        await deniedPromise;

        // Outsider tries to overwrite code, change language, spoof typing, and pollute state
        const noCode = h.expectNoEvent(owner, "code-change");
        const noLang = h.expectNoEvent(owner, "language-change");
        const noTyping = h.expectNoEvent(owner, "typing-start");
        const waitForErrors = (client, count, timeoutMs = 1500) =>
            new Promise((resolve, reject) => {
                const received = [];
                const timer = setTimeout(() => {
                    client.off("socket-error", onError);
                    reject(
                        new Error(
                            `Expected ${count} socket-error events, got ${received.length}: ${JSON.stringify(received)}`
                        )
                    );
                }, timeoutMs);
                const onError = (payload) => {
                    received.push(payload);
                    if (received.length >= count) {
                        clearTimeout(timer);
                        client.off("socket-error", onError);
                        resolve(received);
                    }
                };
                client.on("socket-error", onError);
            });
        const threeErrors = waitForErrors(outsider, 3);

        outsider.emit("code-change", { roomCode: "ROOM1", code: "PWNED" });
        outsider.emit("language-change", { roomCode: "ROOM1", language: "python" });
        outsider.emit("typing-start", "ROOM1");
        outsider.emit("typing-stop", "ROOM1");
        outsider.emit("code-change", { roomCode: "FAKE_LEAK_KEY", code: "junk" });

        const [, , , errors] = await Promise.all([noCode, noLang, noTyping, threeErrors]);
        assert.deepEqual(
            errors.map((e) => e.event),
            ["code-change", "language-change", "code-change"]
        );

        assert.deepEqual(h._state.roomState.get("ROOM1"), {
            code: "const x = 1;",
            language: "javascript"
        });
        assert.equal(h._state.roomState.has("FAKE_LEAK_KEY"), false);
    } finally {
        await h.close();
    }
});

test("C-1: joined user cannot target another room via spoofed roomCode or send invalid code/language", async () => {
    const h = createTestHarness(defaultFixtures());
    const url = await h.listen();

    try {
        const owner = await h.waitForConnect(h.connect(url, h.signToken("owner-1")));
        const alice = await h.waitForConnect(h.connect(url, h.signToken("member-1")));

        const ownerJoined = h.waitForEvent(owner, "room-users");
        owner.emit("join-room", "ROOM2");
        await ownerJoined;

        const aliceJoined = h.waitForEvent(alice, "room-users");
        alice.emit("join-room", "ROOM1");
        await aliceJoined;

        const noCrossRoomCode = h.expectNoEvent(owner, "code-change");
        const errMismatch = h.waitForEvent(alice, "socket-error");
        alice.emit("code-change", { roomCode: "ROOM2", code: "spoof" });
        await Promise.all([noCrossRoomCode, errMismatch]);
        assert.deepEqual(h._state.roomState.get("ROOM2"), {
            code: "",
            language: "javascript"
        });

        const errLang = h.waitForEvent(alice, "socket-error");
        alice.emit("language-change", { roomCode: "ROOM1", language: "brainfuck" });
        const langErr = await errLang;
        assert.equal(langErr.event, "language-change");

        const errSize = h.waitForEvent(alice, "socket-error");
        alice.emit("code-change", {
            roomCode: "ROOM1",
            code: "a".repeat(MAX_CODE_BYTES + 1)
        });
        const sizeErr = await errSize;
        assert.equal(sizeErr.event, "code-change");
    } finally {
        await h.close();
    }
});

test("C-2: malformed payloads and async DB errors never crash the server", async () => {
    let failDb = false;
    const h = createTestHarness({
        ...defaultFixtures(),
        roomOverrides: {
            async findOne({ roomCode }) {
                if (failDb) throw new Error("Simulated DB outage");
                return h.roomMap.get(roomCode) || null;
            }
        }
    });
    const url = await h.listen();

    try {
        const owner = await h.waitForConnect(h.connect(url, h.signToken("owner-1")));

        const errJoin = h.waitForEvent(owner, "room-access-denied");
        owner.emit("join-room", null);
        await errJoin;

        for (const badPayload of [null, undefined, "str", 123, []]) {
            const errEvt = h.waitForEvent(owner, "socket-error");
            owner.emit("code-change", badPayload);
            await errEvt;

            const errEvt2 = h.waitForEvent(owner, "socket-error");
            owner.emit("language-change", badPayload);
            await errEvt2;

            const errEvt3 = h.waitForEvent(owner, "socket-error");
            owner.emit("remove-member", badPayload);
            await errEvt3;
        }

        owner.emit("typing-start", { bad: true });
        owner.emit("typing-stop", 42);

        // Simulate DB failure inside async join-room handler
        failDb = true;
        const dbErr = h.waitForEvent(owner, "socket-error");
        owner.emit("join-room", "ROOM1");
        const errPayload = await dbErr;
        assert.equal(errPayload.event, "join-room");

        // Server remains healthy afterwards
        failDb = false;
        const usersPromise = h.waitForEvent(owner, "room-users");
        owner.emit("join-room", "ROOM1");
        const users = await usersPromise;
        assert.equal(users.length, 1);
    } finally {
        await h.close();
    }
});

test("H-4: owner cannot self-remove across tabs; removing a member kicks ALL their tabs immediately", async () => {
    const h = createTestHarness(defaultFixtures());
    const url = await h.listen();

    try {
        const ownerTab1 = await h.waitForConnect(h.connect(url, h.signToken("owner-1")));
        const ownerTab2 = await h.waitForConnect(h.connect(url, h.signToken("owner-1")));
        const aliceTab1 = await h.waitForConnect(h.connect(url, h.signToken("member-1")));
        const aliceTab2 = await h.waitForConnect(h.connect(url, h.signToken("member-1")));

        for (const c of [ownerTab1, ownerTab2, aliceTab1, aliceTab2]) {
            const p = h.waitForEvent(c, "room-users");
            c.emit("join-room", "ROOM1");
            await p;
        }

        // Owner tries to remove their own second tab -> blocked
        const selfKickErr = h.waitForEvent(ownerTab1, "socket-error");
        ownerTab1.emit("remove-member", {
            roomCode: "ROOM1",
            targetSocketId: ownerTab2.id
        });
        const err = await selfKickErr;
        assert.match(err.message, /owner cannot remove themselves/i);
        assert.equal(h.roomMap.get("ROOM1").members.includes("owner-1"), true);

        // Non-owner tries to remove owner -> blocked
        const nonOwnerErr = h.waitForEvent(aliceTab1, "socket-error");
        aliceTab1.emit("remove-member", {
            roomCode: "ROOM1",
            targetSocketId: ownerTab1.id
        });
        await nonOwnerErr;

        // Owner removes Alice -> BOTH of Alice's tabs are kicked immediately
        const kicked1 = h.waitForEvent(aliceTab1, "member-removed");
        const kicked2 = h.waitForEvent(aliceTab2, "member-removed");
        const updatedUsersPromise = h.waitForEvent(ownerTab1, "room-users");

        ownerTab1.emit("remove-member", {
            roomCode: "ROOM1",
            targetSocketId: aliceTab1.id
        });

        await Promise.all([kicked1, kicked2]);
        const updatedUsers = await updatedUsersPromise;
        assert.equal(updatedUsers.every((u) => u.userId === "owner-1"), true);
        assert.equal(h.roomMap.get("ROOM1").members.includes("member-1"), false);
        assert.equal(h.roomMap.get("ROOM1").saveCalled, 1);

        // Immediate post-kick code-change attempt from Alice's tab before disconnect timer completes is rejected
        const noPostKick = h.expectNoEvent(ownerTab1, "code-change");
        aliceTab2.emit("code-change", { roomCode: "ROOM1", code: "late-attack" });
        await noPostKick;
        assert.deepEqual(h._state.roomState.get("ROOM1"), {
            code: "",
            language: "javascript"
        });
    } finally {
        await h.close();
    }
});

test("H-5: switching rooms and leave-room cleanly remove old room membership and state", async () => {
    const h = createTestHarness(defaultFixtures());
    const url = await h.listen();

    try {
        const owner = await h.waitForConnect(h.connect(url, h.signToken("owner-1")));
        const alice = await h.waitForConnect(h.connect(url, h.signToken("member-1")));

        const p1 = h.waitForEvent(owner, "room-users");
        owner.emit("join-room", "ROOM1");
        await p1;

        const p2 = h.waitForEvent(owner, "room-users");
        alice.emit("join-room", "ROOM1");
        const usersInRoom1 = await p2;
        assert.equal(usersInRoom1.length, 2);

        owner.emit("code-change", { roomCode: "ROOM1", code: "room-1-secret" });
        await new Promise((r) => setTimeout(r, 40));

        // Alice switches to ROOM2 -> leaves ROOM1 cleanly
        const room1AfterSwitch = h.waitForEvent(owner, "room-users");
        const aliceRoom2 = h.waitForEvent(alice, "room-users");
        alice.emit("join-room", "ROOM2");

        const [leftList, newList] = await Promise.all([room1AfterSwitch, aliceRoom2]);
        assert.deepEqual(
            leftList.map((u) => u.userId),
            ["owner-1"]
        );
        assert.deepEqual(
            newList.map((u) => u.userId),
            ["member-1"]
        );

        // ROOM1 edits no longer reach Alice
        const noLeak = h.expectNoEvent(alice, "code-change");
        owner.emit("code-change", { roomCode: "ROOM1", code: "still-secret" });
        await noLeak;

        // Owner leaves ROOM1 explicitly -> ROOM1 state & membership cleaned up
        owner.emit("leave-room");
        await new Promise((r) => setTimeout(r, 40));
        assert.equal(h._state.roomMembers.has("ROOM1"), false);
        assert.equal(h._state.roomState.has("ROOM1"), false);
        assert.equal(h.roomMap.get("ROOM1").code, "still-secret");
    } finally {
        await h.close();
    }
});

test("Concurrency: stale join-room cannot override a newer switch or resurrect a disconnected socket", async () => {
    let releaseRoom1;
    let room1Delayed = true;
    const h = createTestHarness({
        ...defaultFixtures(),
        roomOverrides: {
            async findOne({ roomCode }) {
                if (roomCode === "ROOM1" && room1Delayed) {
                    await new Promise((resolve) => {
                        releaseRoom1 = resolve;
                    });
                }
                return h.roomMap.get(roomCode) || null;
            }
        }
    });
    const url = await h.listen();

    try {
        // Case 1: fast switch ROOM1 (slow DB) -> ROOM2 (fast DB) -> ROOM1 resolves later
        const alice = await h.waitForConnect(h.connect(url, h.signToken("member-1")));
        alice.emit("join-room", "ROOM1");
        await new Promise((r) => setTimeout(r, 20));

        const joinedRoom2 = h.waitForEvent(alice, "room-users");
        alice.emit("join-room", "ROOM2");
        await joinedRoom2;

        // Now let the stale ROOM1 query finish -> must be ignored
        releaseRoom1();
        await new Promise((r) => setTimeout(r, 40));
        assert.equal(h._state.roomMembers.has("ROOM1"), false);
        assert.equal(h._state.roomMembers.get("ROOM2")?.has(alice.id), true);

        // Case 2: socket disconnects while join-room DB lookup is in flight
        const bob = await h.waitForConnect(h.connect(url, h.signToken("owner-1")));
        bob.emit("join-room", "ROOM1");
        await new Promise((r) => setTimeout(r, 20));
        bob.disconnect();
        await new Promise((r) => setTimeout(r, 20));

        releaseRoom1();
        await new Promise((r) => setTimeout(r, 40));
        assert.equal(h._state.roomMembers.has("ROOM1"), false);
    } finally {
        room1Delayed = false;
        releaseRoom1?.();
        await h.close();
    }
});

test("Reactive socket lifecycle: autoConnect:false joins both users, catches connect_error, and re-joins after reconnect", async () => {
    const h = createTestHarness(defaultFixtures());
    const url = await h.listen();

    const created = [];
    const makeDeferredClient = (token) => {
        const c = ioClient(url, {
            auth: { token },
            autoConnect: false,
            reconnection: false,
            forceNew: true,
            transports: ["websocket"]
        });
        created.push(c);
        return c;
    };

    try {
        // Attach connect_error BEFORE connect() so first auth failure is never missed
        const bad = makeDeferredClient("invalid-token");
        const badErrP = h.waitForEvent(bad, "connect_error");
        bad.connect();
        const badErr = await badErrP;
        assert.match(badErr.message, /invalid token/i);

        // Simulate reactive socket delivery: attach listeners first, then connect()
        const owner = makeDeferredClient(h.signToken("owner-1"));
        const alice = makeDeferredClient(h.signToken("member-1"));

        const ownerSawTwo = new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error("Owner never saw 2 room users")), 2000);
            owner.on("room-users", (list) => {
                if (list.length === 2) {
                    clearTimeout(timer);
                    resolve(list);
                }
            });
        });

        const ownerConnected = new Promise((resolve) => {
            owner.on("connect", () => {
                owner.emit("join-room", "ROOM1");
                resolve();
            });
        });
        const aliceConnected = new Promise((resolve) => {
            alice.on("connect", () => {
                alice.emit("join-room", "ROOM1");
                resolve();
            });
        });

        owner.connect();
        alice.connect();

        await Promise.all([ownerConnected, aliceConnected]);
        const users = await ownerSawTwo;
        assert.equal(users.length, 2);
        assert.deepEqual(
            users.map((u) => u.userId).sort(),
            ["member-1", "owner-1"]
        );

        // Simulate disconnect + reconnect -> connect listener re-emits join-room cleanly
        const aliceRejoined = h.waitForEvent(alice, "room-users");
        alice.disconnect();
        await new Promise((r) => setTimeout(r, 40));
        alice.connect();
        const afterReconnect = await aliceRejoined;
        assert.equal(afterReconnect.length, 2);
    } finally {
        for (const c of created) c.disconnect();
        await h.close();
    }
});
