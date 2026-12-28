import { useCallback, useEffect, useState } from "react";
import { useNavigate, useLocation } from "react-router-dom";
import { apiClient } from "../api/client.js";
import { useAuth } from "../Hooks/useAuth.js";
import { useSocket } from "../Hooks/useSocket.js";
import "./Dashboard.css";

const PENDING_ROOM_KEY = "paircode_pending_room";

function readStoredPendingRoom() {
  try {
    const val = sessionStorage.getItem(PENDING_ROOM_KEY);
    return val ? val.trim().toUpperCase() : "";
  } catch {
    return "";
  }
}

function writeStoredPendingRoom(code) {
  try {
    if (code) {
      sessionStorage.setItem(PENDING_ROOM_KEY, code);
    } else {
      sessionStorage.removeItem(PENDING_ROOM_KEY);
    }
  } catch {
    // Ignore storage errors in restricted browsing contexts.
  }
}

function Dashboard() {
  const { token, logout } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const notice = location.state?.notice || "";

  const [roomName, setRoomName] = useState("");
  const [visibility, setVisibility] = useState("public");
  const [joinCode, setJoinCode] = useState(location.state?.roomCode || "");
  const [createdRoom, setCreatedRoom] = useState(null);
  const [createError, setCreateError] = useState("");
  const [joinError, setJoinError] = useState("");
  const [joinPendingMessage, setJoinPendingMessage] = useState("");
  const [pendingRoomCode, setPendingRoomCode] = useState(
    () => (location.state?.pendingRoomCode || readStoredPendingRoom() || "").trim().toUpperCase()
  );
  const [isCreating, setIsCreating] = useState(false);
  const [isJoining, setIsJoining] = useState(false);
  const [copiedCreated, setCopiedCreated] = useState(false);

  // Only connect Socket.IO on Dashboard while waiting for private-room approval.
  const socket = useSocket(pendingRoomCode ? token : null);

  const clearPendingState = useCallback(() => {
    setPendingRoomCode("");
    writeStoredPendingRoom("");
  }, []);

  const checkPendingStatus = useCallback(
    async (roomCodeToCheck, isCancelled) => {
      if (!roomCodeToCheck) return;
      try {
        const res = await apiClient.get(`/rooms/${roomCodeToCheck}/request-status`);
        if (isCancelled?.()) return;
        const status = res.data?.status;
        if (status === "approved") {
          clearPendingState();
          setJoinPendingMessage("");
          navigate(`/room/${roomCodeToCheck}`);
        } else if (status === "removed") {
          clearPendingState();
          setJoinPendingMessage("");
          setJoinError("You were removed from this room and cannot rejoin.");
        } else if (status === "none") {
          clearPendingState();
          setJoinPendingMessage("");
          setJoinError(`Your request to join room ${roomCodeToCheck} was declined or is no longer pending.`);
        } else if (status === "pending") {
          setJoinPendingMessage(`Waiting for the owner's approval to join room ${roomCodeToCheck}.`);
        }
      } catch (error) {
        if (isCancelled?.()) return;
        if (error?.response?.status === 404) {
          clearPendingState();
          setJoinPendingMessage("");
          setJoinError(`Room ${roomCodeToCheck} no longer exists.`);
        }
        // Temporary network failure: keep waiting state and reconcile on reconnect/poll.
      }
    },
    [clearPendingState, navigate]
  );

  useEffect(() => {
    if (!pendingRoomCode) return;
    let cancelled = false;
    const isCancelled = () => cancelled;

    writeStoredPendingRoom(pendingRoomCode);
    // Reconcile immediately (handles refreshes and missed events without creating duplicates).
    queueMicrotask(() => {
      if (!cancelled) {
        checkPendingStatus(pendingRoomCode, isCancelled);
      }
    });

    const pollTimer = setInterval(() => {
      checkPendingStatus(pendingRoomCode, isCancelled);
    }, 8000);

    return () => {
      cancelled = true;
      clearInterval(pollTimer);
    };
  }, [pendingRoomCode, checkPendingStatus]);

  useEffect(() => {
    if (!socket || !pendingRoomCode) return;
    let cancelled = false;
    const isCancelled = () => cancelled;

    const handleConnect = () => {
      // Reconcile after reconnect in case the decision arrived while offline.
      checkPendingStatus(pendingRoomCode, isCancelled);
    };

    const handleRequestUpdated = (payload) => {
      const eventRoom = typeof payload?.roomCode === "string"
        ? payload.roomCode.trim().toUpperCase()
        : "";
      // Ignore unrelated room notifications to avoid unexpected redirects.
      if (!eventRoom || eventRoom !== pendingRoomCode) return;

      if (payload.status === "approved") {
        clearPendingState();
        setJoinPendingMessage("");
        setJoinError("");
        navigate(`/room/${eventRoom}`);
      } else if (payload.status === "rejected") {
        clearPendingState();
        setJoinPendingMessage("");
        setJoinError(`Your request to join room ${eventRoom} was declined by the owner.`);
      }
    };

    socket.on("connect", handleConnect);
    socket.on("join-request-updated", handleRequestUpdated);

    if (socket.connected) {
      handleConnect();
    } else {
      socket.connect();
    }

    return () => {
      cancelled = true;
      socket.off("connect", handleConnect);
      socket.off("join-request-updated", handleRequestUpdated);
    };
  }, [socket, pendingRoomCode, checkPendingStatus, clearPendingState, navigate]);

  const handleCopyCreated = async () => {
    if (!createdRoom?.roomCode) return;
    try {
      await navigator.clipboard.writeText(createdRoom.roomCode);
      setCopiedCreated(true);
      setTimeout(() => setCopiedCreated(false), 1500);
    } catch {
      // Clipboard may be unavailable in insecure contexts.
    }
  };

  const handleCreate = async (e) => {
    e.preventDefault();
    setCreateError("");
    setIsCreating(true);

    try {
      const res = await apiClient.post("/rooms/create", {
        name: roomName,
        visibility
      });
      setCreatedRoom(res.data.room);
    } catch (error) {
      setCreateError(error.response?.data?.message || "Couldn't create room");
    } finally {
      setIsCreating(false);
    }
  };

  const handleJoin = async (e) => {
    e.preventDefault();
    setJoinError("");
    setJoinPendingMessage("");
    setIsJoining(true);

    const normalizedCode = joinCode.trim().toUpperCase();

    try {
      const res = await apiClient.post("/rooms/join", {
        roomCode: normalizedCode
      });
      if (res.status === 202 || res.data?.status === "pending") {
        const targetCode = (res.data?.roomCode || normalizedCode).toUpperCase();
        setPendingRoomCode(targetCode);
        writeStoredPendingRoom(targetCode);
        setJoinPendingMessage(
          res.data?.message ||
            `Join request sent for room ${targetCode}. Waiting for the owner's approval.`
        );
        return;
      }
      clearPendingState();
      navigate(`/room/${res.data.room.roomCode}`);
    } catch (error) {
      setJoinError(error.response?.data?.message || "Couldn't join room");
    } finally {
      setIsJoining(false);
    }
  };

  return (
    <div className="dashboard">
      <nav className="dashboard-nav">
        <span className="dashboard-nav__logo">paircode<span className="cursor-blink">_</span></span>
        <button className="dashboard-nav__logout" onClick={() => logout("")}>Log out</button>
      </nav>

      <main className="dashboard-main">
        <h1>Your workspace</h1>
        <p className="dashboard-sub">Create a room to start a session, or join one with a code.</p>
        {notice && <p className="panel-error" role="alert" style={{ marginBottom: "20px" }}>⚠️ {notice}</p>}

        <div className="panel-grid">
          <section className="panel panel--a">
            <p className="panel__eyebrow">start a session</p>
            <h2>Create a room</h2>

            {!createdRoom ? (
              <form onSubmit={handleCreate} className="panel-form">
                <div className="panel-field">
                  <label htmlFor="create-room-name">Room name</label>
                  <input
                    id="create-room-name"
                    type="text"
                    maxLength={60}
                    placeholder="e.g. LeetCode grind"
                    value={roomName}
                    onChange={(e) => setRoomName(e.target.value)}
                  />
                </div>
                <div className="panel-field">
                  <span className="panel-field__label">Visibility</span>
                  <div className="visibility-toggle" role="radiogroup" aria-label="Room visibility">
                    <button
                      type="button"
                      role="radio"
                      aria-checked={visibility === "public"}
                      className={`visibility-option ${visibility === "public" ? "visibility-option--active" : ""}`}
                      onClick={() => setVisibility("public")}
                    >
                      Public
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={visibility === "private"}
                      className={`visibility-option ${visibility === "private" ? "visibility-option--active" : ""}`}
                      onClick={() => setVisibility("private")}
                    >
                      Private
                    </button>
                  </div>
                  <p className="visibility-hint">
                    {visibility === "public"
                      ? "Anyone with the room code can join."
                      : "New members need your approval to join."}
                  </p>
                </div>
                <button className="panel-submit panel-submit--a" type="submit" disabled={isCreating}>
                  {isCreating ? "Creating…" : "Create room"}
                </button>
                {createError && <p className="panel-error">❌ {createError}</p>}
              </form>
            ) : (
              <div className="room-result">
                <p className="room-result__label">
                  Room code ·{" "}
                  <span className={`visibility-badge visibility-badge--${createdRoom.visibility || "public"}`}>
                    {(createdRoom.visibility || "public").toUpperCase()}
                  </span>
                </p>
                <p className="room-result__code">{createdRoom.roomCode}</p>
                <div style={{ display: "flex", gap: "8px", justifyContent: "center" }}>
                  <button
                    type="button"
                    className="dashboard-nav__logout"
                    onClick={handleCopyCreated}
                  >
                    {copiedCreated ? "Copied!" : "Copy code"}
                  </button>
                  <button
                    className="panel-submit panel-submit--a"
                    style={{ marginTop: 0 }}
                    onClick={() => navigate(`/room/${createdRoom.roomCode}`)}
                  >
                    Enter room →
                  </button>
                </div>
              </div>
            )}
          </section>

          <section className="panel panel--b">
            <p className="panel__eyebrow">join a session</p>
            <h2>Join a room</h2>

            <form onSubmit={handleJoin} className="panel-form">
              <div className="panel-field">
                <label htmlFor="join-room-code">Room code</label>
                <input
                  id="join-room-code"
                  type="text"
                  maxLength={16}
                  placeholder="X7K92A"
                  value={joinCode}
                  onChange={(e) => setJoinCode(e.target.value)}
                  className="room-code-input"
                />
              </div>
              <button className="panel-submit panel-submit--b" type="submit" disabled={isJoining}>
                {isJoining ? "Joining…" : "Join / request room"}
              </button>
              {pendingRoomCode && (
                <div className="panel-pending-card" role="status">
                  <span className="panel-pending-card__dot" />
                  <div className="panel-pending-card__body">
                    <p>
                      {joinPendingMessage ||
                        `Waiting for owner approval for room ${pendingRoomCode}…`}
                    </p>
                    <p className="panel-pending-card__sub">
                      You&apos;ll enter automatically as soon as the owner accepts.
                    </p>
                  </div>
                  <button
                    type="button"
                    className="panel-pending-card__dismiss"
                    onClick={() => {
                      clearPendingState();
                      setJoinPendingMessage("");
                    }}
                  >
                    Dismiss
                  </button>
                </div>
              )}
              {joinError && <p className="panel-error" role="alert">❌ {joinError}</p>}
            </form>
          </section>
        </div>
      </main>
    </div>
  );
}

export default Dashboard;
