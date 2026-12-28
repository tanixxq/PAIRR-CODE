import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import jwt from "jsonwebtoken";
import { io as ioClient } from "socket.io-client";
import {
    createRoom,
    decideJoinRequest,
    getJoinRequestStatus,
    getRoomVisibility,
    joinRoom,
    leaveRoomVoluntarily,
    listJoinRequests
} from "../src/Services/roomServices.js";
import { validateVisibility } from "../src/utils/validators.js";
import { AppError } from "../src/utils/AppError.js";
import { attachSocketServer } from "../src/socket.js";
import { createRoomExecutionCoordinator } from "../src/Services/roomExecutionCoordinator.js";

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

function createInMemoryModels(initialRooms = []) {
    const users = new Map([
        ["owner-1", { _id: "owner-1", username: "owner" }],
        ["alice-1", { _id: "alice-1", username: "alice" }],
        ["bob-1", { _id: "bob-1", username: "bob" }]
    ]);

    const rooms = new Map(
        initialRooms.map((r) => [
            r.roomCode,
            {
                removedUsers: [],
                pendingRequests: [],
                code: "secret-private-code",
                language: "java",
                ...r,
                members: [...(r.members || [])],
                async save() {
                    return this;
                }
            }
        ])
    );

    const RoomModel = {
        async create(doc) {
            const stored = { ...doc, _id: `id-${doc.roomCode}`, async save() { return this; } };
            rooms.set(doc.roomCode, stored);
            return stored;
        },
        async findOne({ roomCode }) {
            return rooms.get(roomCode) || null;
        },
        async updateOne(filter, update) {
            const doc = rooms.get(filter.roomCode);
            if (!doc) return { matchedCount: 0, modifiedCount: 0 };

            if (filter.visibility && getRoomVisibility(doc) !== filter.visibility) {
                return { matchedCount: 0, modifiedCount: 0 };
            }
            if (filter.removedUsers?.$ne && doc.removedUsers.includes(filter.removedUsers.$ne)) {
                return { matchedCount: 0, modifiedCount: 0 };
            }
            if (filter.members?.$ne && doc.members.includes(filter.members.$ne)) {
                return { matchedCount: 0, modifiedCount: 0 };
            }
            if (
                filter["pendingRequests.user"]?.$ne &&
                doc.pendingRequests.some((r) => r.user === filter["pendingRequests.user"].$ne)
            ) {
                return { matchedCount: 0, modifiedCount: 0 };
            }

            let modified = 0;
            if (update.$addToSet?.members) {
                const id = update.$addToSet.members;
                if (!doc.members.includes(id)) {
                    doc.members.push(id);
                    modified = 1;
                }
            }
            if (update.$pull?.members) {
                const before = doc.members.length;
                doc.members = doc.members.filter((id) => id !== update.$pull.members);
                if (doc.members.length !== before) modified = 1;
            }
            if (update.$push?.pendingRequests) {
                doc.pendingRequests.push(update.$push.pendingRequests);
                modified = 1;
            }
            return { matchedCount: 1, modifiedCount: modified };
        },
        async findOneAndUpdate(filter, update) {
            const doc = rooms.get(filter.roomCode);
            if (!doc) return null;
            if (filter.createdBy && doc.createdBy !== filter.createdBy) return null;
            const targetUser = filter["pendingRequests.user"];
            if (targetUser && !doc.pendingRequests.some((r) => r.user === targetUser)) {
                return null;
            }

            if (update.$pull?.pendingRequests?.user) {
                doc.pendingRequests = doc.pendingRequests.filter(
                    (r) => r.user !== update.$pull.pendingRequests.user
                );
            }
            if (update.$pull?.removedUsers) {
                doc.removedUsers = doc.removedUsers.filter(
                    (id) => id !== update.$pull.removedUsers
                );
            }
            if (update.$addToSet?.members) {
                if (!doc.members.includes(update.$addToSet.members)) {
                    doc.members.push(update.$addToSet.members);
                }
            }
            return doc;
        }
    };

    const UserModel = {
        async findById(id) {
            return users.get(id) || null;
        }
    };

    return { users, rooms, RoomModel, UserModel };
}

test("validateVisibility defaults to public and rejects invalid values", () => {
    assert.equal(validateVisibility(undefined), "public");
    assert.equal(validateVisibility("public"), "public");
    assert.equal(validateVisibility("private"), "private");
    assert.throws(
        () => validateVisibility("secret"),
        (err) => err instanceof AppError && err.statusCode === 400
    );
});

test("legacy rooms without visibility behave as public and allow joining", async () => {
    const { RoomModel, UserModel, rooms } = createInMemoryModels([
        {
            roomCode: "LEG123",
            createdBy: "owner-1",
            members: ["owner-1"]
            // visibility intentionally omitted
        }
    ]);

    const res = await joinRoom({
        roomCode: "leg123",
        userId: "alice-1",
        RoomModel,
        UserModel
    });

    assert.equal(res.status, "joined");
    assert.equal(res.room.visibility, "public");
    assert.equal(rooms.get("LEG123").members.includes("alice-1"), true);
});

test("private room workflow: persistent request, duplicate prevention, authZ, atomic approve/reject, voluntary leave vs disconnect", async () => {
    const { RoomModel, UserModel, rooms } = createInMemoryModels();
    await createRoom({
        name: "Secret Session",
        visibility: "private",
        userId: "owner-1",
        RoomModel,
        codeGenerator: () => "PRIV01"
    });
    rooms.get("PRIV01").code = "System.out.println(\"classified\");";
    rooms.get("PRIV01").language = "java";

    const coordinator = createRoomExecutionCoordinator({
        RoomModel,
        UserModel,
        runExecution: async () => ({
            stdout: "ok",
            stderr: "",
            status: "Accepted",
            statusId: 3,
            errorType: "none",
            exitCode: 0
        }),
        logger: silentLogger
    });

    const server = http.createServer();
    const socketHandle = attachSocketServer(server, {
        jwtSecret: TEST_SECRET,
        RoomModel,
        UserModel,
        executionCoordinator: coordinator,
        getAllowedOrigins: () => ["http://localhost:5173"],
        logger: silentLogger
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${server.address().port}`;
    const sign = (id) => jwt.sign({ id }, TEST_SECRET, { expiresIn: "1h" });

    const owner = ioClient(url, { auth: { token: sign("owner-1") }, transports: ["websocket"], reconnection: false });
    const alice = ioClient(url, { auth: { token: sign("alice-1") }, transports: ["websocket"], reconnection: false });
    const bob = ioClient(url, { auth: { token: sign("bob-1") }, transports: ["websocket"], reconnection: false });

    try {
        await Promise.all([waitEvt(owner, "connect"), waitEvt(alice, "connect"), waitEvt(bob, "connect")]);

        // Owner joins first
        const ownerInitP = waitEvt(owner, "init-state");
        owner.emit("join-room", "PRIV01");
        const ownerInit = await ownerInitP;
        assert.equal(ownerInit.visibility, "private");
        assert.equal(ownerInit.language, "java");

        // 1. Alice submits join request -> no room code/data leaked, owner notified in real time
        const ownerReqP = waitEvt(owner, "join-request-received");
        const req1 = await joinRoom({
            roomCode: "PRIV01",
            userId: "alice-1",
            RoomModel,
            UserModel,
            onJoinRequestCreated: socketHandle.notifyOwnerJoinRequest
        });
        assert.equal(req1.status, "pending");
        assert.equal(req1.alreadyPending, false);
        assert.equal("room" in req1, false);
        const notified = await ownerReqP;
        assert.equal(notified.request.username, "alice");

        // 2. Duplicate request prevented
        const reqDup = await joinRoom({
            roomCode: "PRIV01",
            userId: "alice-1",
            RoomModel,
            UserModel
        });
        assert.equal(reqDup.status, "pending");
        assert.equal(reqDup.alreadyPending, true);
        assert.equal(rooms.get("PRIV01").pendingRequests.length, 1);

        // Request-status endpoint returns minimal status without leaking room data
        const pendingStatus = await getJoinRequestStatus({
            roomCode: "priv01",
            userId: "alice-1",
            RoomModel
        });
        assert.deepEqual(pendingStatus, {
            roomCode: "PRIV01",
            visibility: "private",
            status: "pending"
        });
        await assert.rejects(
            () => getJoinRequestStatus({ roomCode: "MISSING", userId: "alice-1", RoomModel }),
            (err) => err instanceof AppError && err.statusCode === 404
        );

        // 3. Pending user cannot join Socket.IO, execute code, or manage requests
        const aliceDeniedP = waitEvt(alice, "room-access-denied");
        alice.emit("join-room", "PRIV01");
        const denied = await aliceDeniedP;
        assert.equal(denied.pending, true);
        assert.equal(denied.visibility, "private");

        await assert.rejects(
            () => coordinator.executeInRoom({ roomCode: "PRIV01", userId: "alice-1", language: "java", code: "class Main {}" }),
            (err) => err instanceof AppError && err.statusCode === 403
        );
        await assert.rejects(
            () => listJoinRequests({ roomCode: "PRIV01", ownerId: "alice-1", RoomModel }),
            (err) => err instanceof AppError && err.statusCode === 403
        );
        await assert.rejects(
            () => decideJoinRequest({ roomCode: "PRIV01", ownerId: "alice-1", requesterUserId: "alice-1", decision: "approve", RoomModel }),
            (err) => err instanceof AppError && err.statusCode === 403
        );

        // 4. Bob requests while owner disconnects (offline) -> stays persisted in MongoDB
        owner.disconnect();
        await new Promise((r) => setTimeout(r, 30));
        await joinRoom({ roomCode: "PRIV01", userId: "bob-1", RoomModel, UserModel });
        assert.equal(rooms.get("PRIV01").pendingRequests.length, 2);

        // Owner reconnects -> ownership preserved, pending requests still in DB
        owner.connect();
        await waitEvt(owner, "connect");
        const ownerRejoin = waitEvt(owner, "init-state");
        owner.emit("join-room", "PRIV01");
        await ownerRejoin;
        const listed = await listJoinRequests({ roomCode: "PRIV01", ownerId: "owner-1", RoomModel });
        assert.equal(listed.requests.length, 2);

        // 5. Reject Bob; double-decision returns 409; Bob remains non-member (not banned)
        const bobRejectedEvtP = waitEvt(bob, "join-request-updated");
        await decideJoinRequest({
            roomCode: "PRIV01",
            ownerId: "owner-1",
            requesterUserId: "bob-1",
            decision: "reject",
            RoomModel,
            onRequestDecided: socketHandle.notifyRequestDecided
        });
        assert.deepEqual(await bobRejectedEvtP, { roomCode: "PRIV01", status: "rejected" });
        assert.equal(
            (await getJoinRequestStatus({ roomCode: "PRIV01", userId: "bob-1", RoomModel })).status,
            "none"
        );
        assert.equal(rooms.get("PRIV01").members.includes("bob-1"), false);
        assert.equal(rooms.get("PRIV01").removedUsers.includes("bob-1"), false);
        await assert.rejects(
            () => decideJoinRequest({ roomCode: "PRIV01", ownerId: "owner-1", requesterUserId: "bob-1", decision: "approve", RoomModel }),
            (err) => err instanceof AppError && err.statusCode === 409
        );

        // 6. Approve Alice -> Alice receives event WITHOUT room membership; Bob does NOT receive it
        const aliceApprovedEvtP = waitEvt(alice, "join-request-updated");
        const bobNoLeakP = new Promise((resolve, reject) => {
            const h = (d) => { clearTimeout(t); reject(new Error(`Bob received Alice's approval: ${JSON.stringify(d)}`)); };
            const t = setTimeout(() => { bob.off("join-request-updated", h); resolve(); }, 100);
            bob.once("join-request-updated", h);
        });
        await decideJoinRequest({
            roomCode: "PRIV01",
            ownerId: "owner-1",
            requesterUserId: "alice-1",
            decision: "approve",
            RoomModel,
            onRequestDecided: socketHandle.notifyRequestDecided
        });
        assert.deepEqual(await aliceApprovedEvtP, { roomCode: "PRIV01", status: "approved" });
        await bobNoLeakP;

        // Reconciling via getJoinRequestStatus after a missed event returns "approved" (no duplicate request!)
        assert.deepEqual(
            await getJoinRequestStatus({ roomCode: "PRIV01", userId: "alice-1", RoomModel }),
            { roomCode: "PRIV01", visibility: "private", status: "approved" }
        );

        const aliceInitP = waitEvt(alice, "init-state");
        alice.emit("join-room", "PRIV01");
        const aliceInit = await aliceInitP;
        assert.equal(aliceInit.language, "java");

        // 7. Temporary disconnect preserves Alice's private-room membership!
        alice.disconnect();
        await new Promise((r) => setTimeout(r, 30));
        assert.equal(rooms.get("PRIV01").members.includes("alice-1"), true);
        alice.connect();
        await waitEvt(alice, "connect");
        const aliceRejoinP = waitEvt(alice, "init-state");
        alice.emit("join-room", "PRIV01");
        await aliceRejoinP;

        // 8. Voluntary departure revokes membership, disconnects socket, does NOT ban, requires new request
        const aliceLeftEvtP = waitEvt(alice, "member-left");
        const leaveRes = await leaveRoomVoluntarily({
            roomCode: "PRIV01",
            userId: "alice-1",
            RoomModel,
            onMemberLeft: ({ roomCode, userId }) =>
                socketHandle.revokeUserFromRoom(roomCode, userId, { reason: "left" })
        });
        await aliceLeftEvtP;
        assert.equal(leaveRes.leftMembership, true);
        assert.equal(rooms.get("PRIV01").members.includes("alice-1"), false);
        assert.equal(rooms.get("PRIV01").removedUsers.includes("alice-1"), false);

        const reRequest = await joinRoom({ roomCode: "PRIV01", userId: "alice-1", RoomModel, UserModel });
        assert.equal(reRequest.status, "pending");

        // 9. Owner voluntary leave preserves immutable ownership & membership
        const ownerLeave = await leaveRoomVoluntarily({
            roomCode: "PRIV01",
            userId: "owner-1",
            RoomModel
        });
        assert.equal(ownerLeave.isOwner, true);
        assert.equal(ownerLeave.leftMembership, false);
        assert.equal(rooms.get("PRIV01").createdBy, "owner-1");
        assert.equal(rooms.get("PRIV01").members.includes("owner-1"), true);
    } finally {
        owner.disconnect();
        alice.disconnect();
        bob.disconnect();
        await new Promise((r) => socketHandle.io.close(r));
    }
});

test("removed member in a PUBLIC room must request reentry, cannot bypass ban, and auto-notifies on approval", async () => {
    const { RoomModel, UserModel, rooms } = createInMemoryModels([
        {
            roomCode: "PUBR01",
            visibility: "public",
            createdBy: "owner-1",
            members: ["owner-1"],
            removedUsers: ["alice-1"],
            pendingRequests: []
        }
    ]);

    const server = http.createServer();
    const socketHandle = attachSocketServer(server, {
        jwtSecret: TEST_SECRET,
        RoomModel,
        UserModel,
        getAllowedOrigins: () => ["http://localhost:5173"],
        logger: silentLogger
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${server.address().port}`;
    const sign = (id) => jwt.sign({ id }, TEST_SECRET, { expiresIn: "1h" });

    const owner = ioClient(url, { auth: { token: sign("owner-1") }, transports: ["websocket"], reconnection: false });
    const alice = ioClient(url, { auth: { token: sign("alice-1") }, transports: ["websocket"], reconnection: false });

    try {
        await Promise.all([waitEvt(owner, "connect"), waitEvt(alice, "connect")]);
        const oInit = waitEvt(owner, "init-state");
        owner.emit("join-room", "PUBR01");
        await oInit;

        // 1. Removed user attempts to rejoin public room -> queued as pending reentry (NOT allowed in!)
        const ownerNotifP = waitEvt(owner, "join-request-received");
        const r1 = await joinRoom({
            roomCode: "PUBR01",
            userId: "alice-1",
            RoomModel,
            UserModel,
            onJoinRequestCreated: socketHandle.notifyOwnerJoinRequest
        });
        assert.equal(r1.status, "pending");
        assert.equal(r1.isReentry, true);
        assert.equal(r1.alreadyPending, false);
        assert.equal(rooms.get("PUBR01").members.includes("alice-1"), false);
        assert.equal(rooms.get("PUBR01").removedUsers.includes("alice-1"), true);
        const ownerNotif = await ownerNotifP;
        assert.equal(ownerNotif.request.isReentry, true);

        // 2. Duplicate simultaneous reentry request prevented
        const rDup = await joinRoom({
            roomCode: "PUBR01",
            userId: "alice-1",
            RoomModel,
            UserModel
        });
        assert.equal(rDup.alreadyPending, true);
        assert.equal(rooms.get("PUBR01").pendingRequests.length, 1);

        // 3. Request status reports "pending" (not "removed") while awaiting approval
        assert.deepEqual(
            await getJoinRequestStatus({ roomCode: "PUBR01", userId: "alice-1", RoomModel }),
            { roomCode: "PUBR01", visibility: "public", status: "pending" }
        );

        // 4. Direct socket join still denied while pending
        const deniedP = waitEvt(alice, "room-access-denied");
        alice.emit("join-room", "PUBR01");
        const denied = await deniedP;
        assert.equal(denied.pending, true);
        assert.equal(denied.canRequest, true);

        // 5. Reject keeps Alice in removedUsers ("removed" status)
        const aliceRejectedP = waitEvt(alice, "join-request-updated");
        await decideJoinRequest({
            roomCode: "PUBR01",
            ownerId: "owner-1",
            requesterUserId: "alice-1",
            decision: "reject",
            RoomModel,
            onRequestDecided: socketHandle.notifyRequestDecided
        });
        assert.deepEqual(await aliceRejectedP, { roomCode: "PUBR01", status: "rejected" });
        assert.equal(rooms.get("PUBR01").removedUsers.includes("alice-1"), true);
        assert.equal(
            (await getJoinRequestStatus({ roomCode: "PUBR01", userId: "alice-1", RoomModel })).status,
            "removed"
        );

        // 6. Re-request again and approve -> clears removedUsers, adds to members, notifies Alice
        await joinRoom({ roomCode: "PUBR01", userId: "alice-1", RoomModel, UserModel });
        const aliceApprovedP = waitEvt(alice, "join-request-updated");
        await decideJoinRequest({
            roomCode: "PUBR01",
            ownerId: "owner-1",
            requesterUserId: "alice-1",
            decision: "approve",
            RoomModel,
            onRequestDecided: socketHandle.notifyRequestDecided
        });
        assert.deepEqual(await aliceApprovedP, { roomCode: "PUBR01", status: "approved" });
        assert.equal(rooms.get("PUBR01").removedUsers.includes("alice-1"), false);
        assert.equal(rooms.get("PUBR01").members.includes("alice-1"), true);

        // 7. Alice can now enter via Socket.IO
        const aInitP = waitEvt(alice, "init-state");
        alice.emit("join-room", "PUBR01");
        await aInitP;
    } finally {
        owner.disconnect();
        alice.disconnect();
        await new Promise((r) => socketHandle.io.close(r));
    }
});
