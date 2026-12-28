import { useState } from "react";
import { useNavigate, useLocation } from "react-router-dom";
import { apiClient } from "../api/client.js";
import { useAuth } from "../Hooks/useAuth.js";
import "./Dashboard.css";

function Dashboard() {
  const { logout } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const notice = location.state?.notice || "";

  const [roomName, setRoomName] = useState("");
  const [joinCode, setJoinCode] = useState("");
  const [createdRoom, setCreatedRoom] = useState(null);
  const [createError, setCreateError] = useState("");
  const [joinError, setJoinError] = useState("");
  const [isCreating, setIsCreating] = useState(false);
  const [isJoining, setIsJoining] = useState(false);
  const [copiedCreated, setCopiedCreated] = useState(false);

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
      const res = await apiClient.post("/rooms/create", { name: roomName });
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
    setIsJoining(true);

    try {
      const res = await apiClient.post("/rooms/join", {
        roomCode: joinCode.trim().toUpperCase()
      });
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
                <button className="panel-submit panel-submit--a" type="submit" disabled={isCreating}>
                  {isCreating ? "Creating…" : "Create room"}
                </button>
                {createError && <p className="panel-error">❌ {createError}</p>}
              </form>
            ) : (
              <div className="room-result">
                <p className="room-result__label">Room code</p>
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
                {isJoining ? "Joining…" : "Join room"}
              </button>
              {joinError && <p className="panel-error">❌ {joinError}</p>}
            </form>
          </section>
        </div>
      </main>
    </div>
  );
}

export default Dashboard;