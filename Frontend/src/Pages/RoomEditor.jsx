import { useEffect, useMemo, useRef, useState } from "react";
import { useParams, useNavigate } from "react-router-dom";
import { useSocket } from "../Hooks/useSocket.js";
import Editor from "@monaco-editor/react";
import "./RoomEditor.css";
import { apiClient } from "../api/client.js";
import { useAuth } from "../Hooks/useAuth.js";
import { computeMinimalTextDiff } from "../utils/textDiff.js";

const AVATAR_COLORS = [
  "#5EEAD4",
  "#FF8B6B",
  "#A78BFA",
  "#FBBF24",
  "#60A5FA"
];

const LANGUAGES = [
  { id: "javascript", label: "JavaScript", ext: "js" },
  { id: "typescript", label: "TypeScript", ext: "ts" },
  { id: "python", label: "Python", ext: "py" },
  { id: "java", label: "Java", ext: "java" },
  { id: "cpp", label: "C++", ext: "cpp" },
  { id: "c", label: "C", ext: "c" },
  { id: "go", label: "Go", ext: "go" }
];

const LANGUAGE_EXT_MAP = Object.fromEntries(
  LANGUAGES.map((lang) => [lang.id, lang.ext])
);

const RUN_TIMEOUT_MS = 22000;

function formatExecutionTitle(output) {
  if (!output) return "";
  if (output.exitCode === 0) {
    return output.status || "Ran successfully";
  }
  switch (output.errorType) {
    case "compile_error":
      return output.status || "Compilation Error";
    case "timeout":
      return output.status || "Time Limit Exceeded";
    case "memory_limit":
      return output.status || "Memory Limit Exceeded";
    case "rate_limit":
      return "Rate limit reached";
    case "infrastructure":
    case "infrastructure_timeout":
      return "Execution service unavailable";
    case "runtime_error":
      return output.status || "Runtime Error";
    default:
      return output.status || "Execution failed";
  }
}

function colorForId(id) {
  let hash = 0;

  for (let i = 0; i < id.length; i++) {
    hash = id.charCodeAt(i) + ((hash << 5) - hash);
  }

  return AVATAR_COLORS[Math.abs(hash) % AVATAR_COLORS.length];
}

function applyRemoteCode(editor, nextCode, isRemoteUpdateRef) {
  if (!editor || typeof nextCode !== "string") return;

  const model = editor.getModel?.();
  if (!model) {
    if (editor.getValue() === nextCode) return;
    isRemoteUpdateRef.current = true;
    editor.setValue(nextCode);
    isRemoteUpdateRef.current = false;
    return;
  }

  const current = model.getValue();
  const diff = computeMinimalTextDiff(current, nextCode);
  if (!diff) return;

  const startPos = model.getPositionAt(diff.startOffset);
  const endPos = model.getPositionAt(diff.endOffset);
  const savedSelections = editor.getSelections?.();

  isRemoteUpdateRef.current = true;
  editor.executeEdits(
    "remote-sync",
    [
      {
        range: {
          startLineNumber: startPos.lineNumber,
          startColumn: startPos.column,
          endLineNumber: endPos.lineNumber,
          endColumn: endPos.column
        },
        text: diff.text,
        forceMoveMarkers: false
      }
    ],
    savedSelections || undefined
  );
  isRemoteUpdateRef.current = false;
}

function userHasSocket(user, socketId) {
  if (!user || !socketId) return false;
  if (Array.isArray(user.socketIds)) {
    return user.socketIds.includes(socketId);
  }
  return user.socketId === socketId;
}

function RoomEditorSession({ roomCode, socket, logout }) {
  const navigate = useNavigate();

  const editorRef = useRef(null);
  const isRemoteUpdate = useRef(false);
  const typingTimeoutRef = useRef(null);
  const isTypingLocalRef = useRef(false);
  const remoteTypingTimersRef = useRef(new Map());
  const visibilityRef = useRef("public");
  const isRunningRef = useRef(false);
  const latestResultAtRef = useRef(0);
  const copyTimerRef = useRef(null);
  const latestCodeRef = useRef("");
  const stdinRef = useRef(null);

  const [users, setUsers] = useState([]);
  const [typingUsers, setTypingUsers] = useState([]);
  const [copied, setCopied] = useState(false);
  const [connected, setConnected] = useState(false);
  const [myId, setMyId] = useState(null);
  const [language, setLanguage] = useState("javascript");
  const [editorSeedValue, setEditorSeedValue] = useState("");
  const [isHydrated, setIsHydrated] = useState(false);
  const [visibility, setVisibility] = useState("public");
  const [joinRequests, setJoinRequests] = useState([]);
  const [requestActionError, setRequestActionError] = useState("");
  const [busyRequestId, setBusyRequestId] = useState(null);
  const [showLeaveModal, setShowLeaveModal] = useState(false);
  const [isLeaving, setIsLeaving] = useState(false);
  const [output, setOutput] = useState(null);
  const [activeRun, setActiveRun] = useState(null);
  const [input, setInput] = useState("");
  const [shareInput, setShareInput] = useState(false);
  const [ioTab, setIoTab] = useState("output");
  const [copiedOutput, setCopiedOutput] = useState(false);
  const [panelOpen, setPanelOpen] = useState(false);
  const [username, setUsername] = useState("");
  const [editingUsername, setEditingUsername] = useState(false);
  const [usernameInput, setUsernameInput] = useState("");
  const [usernameError, setUsernameError] = useState("");
  const [isSavingUsername, setIsSavingUsername] = useState(false);
  const [mobileUsersOpen, setMobileUsersOpen] = useState(false);

  const isRunning = Boolean(activeRun);

  // =========================
  // SOCKET EVENTS
  // =========================

  useEffect(() => {
    if (!socket) return;
    const remoteTimers = remoteTypingTimersRef.current;

    const handleConnect = () => {
      setConnected(true);
      setMyId(socket.id || null);
      socket.emit("join-room", roomCode);
    };

    const handleDisconnect = () => {
      setConnected(false);
      setMyId(null);
      setTypingUsers([]);
      isTypingLocalRef.current = false;
      for (const timer of remoteTimers.values()) {
        clearTimeout(timer);
      }
      remoteTimers.clear();
      setActiveRun(null);
      isRunningRef.current = false;
    };

    const handleConnectError = (error) => {
      setConnected(false);
      const msg = error?.message || "";
      if (/not authorized|invalid token|no token|user not found/i.test(msg)) {
        socket.disconnect();
        logout("Your session has expired. Please log in again.");
      }
    };

    const handleRoomUsers = (userList) => {
      setUsers(userList);

      const activeIds = new Set();
      for (const u of userList) {
        if (Array.isArray(u.socketIds)) {
          for (const sid of u.socketIds) activeIds.add(sid);
        } else if (u.socketId) {
          activeIds.add(u.socketId);
        }
      }
      setTypingUsers((current) => {
        const next = current.filter((id) => activeIds.has(id));
        for (const id of current) {
          if (!activeIds.has(id)) {
            const t = remoteTypingTimersRef.current.get(id);
            if (t) clearTimeout(t);
            remoteTypingTimersRef.current.delete(id);
          }
        }
        return next;
      });

      const me = userList.find((user) => userHasSocket(user, socket.id));
      if (me) {
        setUsername(me.username);
      }
    };

    const handleRoomAccessDenied = (payload) => {
      navigate("/dashboard", {
        replace: true,
        state: {
          notice: payload?.reason || "You don't have access to this room.",
          roomCode: payload?.canRequest ? payload.roomCode : "",
          pendingRoomCode: payload?.pending ? payload.roomCode : ""
        }
      });
    };

    const handleInitState = (state) => {
      if (!state || typeof state !== "object") return;
      const { code, language: lang, visibility: roomVis } = state;

      if (roomVis === "private" || roomVis === "public") {
        visibilityRef.current = roomVis;
        setVisibility(roomVis);
      }

      const nextLang = typeof lang === "string" && lang ? lang : "javascript";
      const nextCode = typeof code === "string" ? code : "";

      latestCodeRef.current = nextCode;
      setLanguage(nextLang);
      setEditorSeedValue(nextCode);
      setIsHydrated(true);

      const editor = editorRef.current;
      if (editor && editor.getModel?.()?.getLanguageId?.() === nextLang) {
        applyRemoteCode(editor, nextCode, isRemoteUpdate);
      }
    };

    const handleCodeChange = (code) => {
      if (typeof code !== "string") return;
      latestCodeRef.current = code;
      const editor = editorRef.current;
      if (!editor) return;

      applyRemoteCode(editor, code, isRemoteUpdate);
    };

    const handleLanguageChange = (lang) => {
      if (typeof lang !== "string" || !lang) return;
      const currentCode = editorRef.current?.getValue?.() ?? latestCodeRef.current;
      latestCodeRef.current = currentCode;
      setEditorSeedValue(currentCode);
      setLanguage(lang);
    };

    const handleJoinRequestReceived = (payload) => {
      if (!payload || payload.roomCode !== roomCode || !payload.request) return;
      setJoinRequests((current) => {
        if (current.some((r) => r.userId === payload.request.userId)) {
          return current;
        }
        return [...current, payload.request];
      });
    };

    const handleJoinRequestsUpdated = (payload) => {
      if (!payload || payload.roomCode !== roomCode || !Array.isArray(payload.requests)) return;
      setJoinRequests(payload.requests);
    };

    const handleMemberLeft = () => {
      socket.disconnect();
      navigate("/dashboard", {
        replace: true,
        state: {
          notice:
            visibilityRef.current === "private"
              ? "You left the private room. You'll need the owner's approval to join again."
              : "You left the room."
        }
      });
    };

    const handleTypingStart = (socketId) => {
      if (typeof socketId !== "string" || !socketId) return;
      setTypingUsers((current) =>
        current.includes(socketId) ? current : [...current, socketId]
      );
      const prevTimer = remoteTypingTimersRef.current.get(socketId);
      if (prevTimer) clearTimeout(prevTimer);
      const timer = setTimeout(() => {
        remoteTypingTimersRef.current.delete(socketId);
        setTypingUsers((current) => current.filter((id) => id !== socketId));
      }, 3500);
      remoteTypingTimersRef.current.set(socketId, timer);
    };

    const handleTypingStop = (socketId) => {
      const prevTimer = remoteTypingTimersRef.current.get(socketId);
      if (prevTimer) {
        clearTimeout(prevTimer);
        remoteTypingTimersRef.current.delete(socketId);
      }
      setTypingUsers((current) => current.filter((id) => id !== socketId));
    };

    const handleMemberRemoved = () => {
      socket.disconnect();

      navigate("/dashboard", {
        replace: true,
        state: {
          notice: "You were removed from the room."
        }
      });
    };

    const handleExecutionStarted = (run) => {
      if (!run || typeof run !== "object") return;
      isRunningRef.current = true;
      setActiveRun(run);
      setPanelOpen(true);
      setIoTab("output");
    };

    const handleExecutionResult = (payload) => {
      if (!payload || typeof payload !== "object" || !payload.result) return;
      const incomingStartedMs = payload.startedAt ? Date.parse(payload.startedAt) : 0;
      const isValidMs = Number.isFinite(incomingStartedMs) && incomingStartedMs > 0;
      // Never let a stale or restored result replace a newer live execution result.
      if (isValidMs && incomingStartedMs < latestResultAtRef.current) return;
      if (payload.isRestored && latestResultAtRef.current > 0) return;
      if (isValidMs) {
        latestResultAtRef.current = incomingStartedMs;
      }

      isRunningRef.current = false;
      setActiveRun(null);
      setPanelOpen(true);
      setIoTab("output");
      setOutput({
        ...payload.result,
        runId: payload.runId,
        language: payload.language,
        startedBy: payload.startedBy,
        startedAt: payload.startedAt,
        completedAt: payload.completedAt,
        durationMs: payload.durationMs,
        inputShared: Boolean(payload.inputShared),
        sharedInput: payload.sharedInput,
        isRestored: Boolean(payload.isRestored)
      });
    };

    socket.on("connect", handleConnect);
    socket.on("disconnect", handleDisconnect);
    socket.on("connect_error", handleConnectError);
    socket.on("room-users", handleRoomUsers);
    socket.on("room-access-denied", handleRoomAccessDenied);
    socket.on("init-state", handleInitState);
    socket.on("code-change", handleCodeChange);
    socket.on("language-change", handleLanguageChange);
    socket.on("typing-start", handleTypingStart);
    socket.on("typing-stop", handleTypingStop);
    socket.on("member-removed", handleMemberRemoved);
    socket.on("member-left", handleMemberLeft);
    socket.on("join-request-received", handleJoinRequestReceived);
    socket.on("join-requests-updated", handleJoinRequestsUpdated);
    socket.on("execution-started", handleExecutionStarted);
    socket.on("execution-result", handleExecutionResult);

    if (socket.connected) {
      handleConnect();
    } else {
      socket.connect();
    }

    return () => {
      clearTimeout(typingTimeoutRef.current);
      if (socket.connected && isTypingLocalRef.current) {
        socket.emit("typing-stop", roomCode);
        isTypingLocalRef.current = false;
      }
      for (const timer of remoteTimers.values()) {
        clearTimeout(timer);
      }
      remoteTimers.clear();

      if (socket.connected) {
        socket.emit("leave-room");
      }

      socket.off("connect", handleConnect);
      socket.off("disconnect", handleDisconnect);
      socket.off("connect_error", handleConnectError);
      socket.off("room-users", handleRoomUsers);
      socket.off("room-access-denied", handleRoomAccessDenied);
      socket.off("init-state", handleInitState);
      socket.off("code-change", handleCodeChange);
      socket.off("language-change", handleLanguageChange);
      socket.off("typing-start", handleTypingStart);
      socket.off("typing-stop", handleTypingStop);
      socket.off("member-removed", handleMemberRemoved);
      socket.off("member-left", handleMemberLeft);
      socket.off("join-request-received", handleJoinRequestReceived);
      socket.off("join-requests-updated", handleJoinRequestsUpdated);
      socket.off("execution-started", handleExecutionStarted);
      socket.off("execution-result", handleExecutionResult);
    };
  }, [roomCode, socket, navigate, logout]);

  // =========================
  // EDITOR
  // =========================

  const handleEditorMount = (editor) => {
    editorRef.current = editor;
    if (editor.getValue() !== latestCodeRef.current) {
      applyRemoteCode(editor, latestCodeRef.current, isRemoteUpdate);
    }
  };

  const handleEditorChange = (value) => {
    if (isRemoteUpdate.current || typeof value !== "string") return;
    latestCodeRef.current = value;

    if (socket) {
      socket.emit("code-change", {
        roomCode,
        code: value
      });

      if (!isTypingLocalRef.current) {
        isTypingLocalRef.current = true;
        socket.emit("typing-start", roomCode);
      }

      clearTimeout(typingTimeoutRef.current);

      typingTimeoutRef.current = setTimeout(() => {
        if (isTypingLocalRef.current) {
          isTypingLocalRef.current = false;
          socket.emit("typing-stop", roomCode);
        }
      }, 1000);
    }
  };

  // =========================
  // LANGUAGE
  // =========================

  const handleLanguageChange = (e) => {
    const newLang = e.target.value;
    const currentCode = editorRef.current?.getValue?.() ?? latestCodeRef.current;
    latestCodeRef.current = currentCode;
    setEditorSeedValue(currentCode);
    setLanguage(newLang);

    if (socket) {
      socket.emit("language-change", {
        roomCode,
        language: newLang
      });
    }
  };

  // =========================
  // COPY ROOM CODE
  // =========================

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(roomCode);

      setCopied(true);
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        setCopied(false);
      }, 1500);
    } catch (error) {
      console.error(
        "Failed to copy room code:",
        error
      );
    }
  };

  useEffect(() => {
    return () => clearTimeout(copyTimerRef.current);
  }, []);

  useEffect(() => {
    if (!showLeaveModal) return;
    const onKeyDown = (e) => {
      if (e.key === "Escape" && !isLeaving) {
        setShowLeaveModal(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [showLeaveModal, isLeaving]);

  const startEditingUsername = () => {
    setUsernameInput(username);
    setUsernameError("");
    setEditingUsername(true);
  };

  const cancelEditingUsername = () => {
    if (isSavingUsername) return;
    setUsernameError("");
    setEditingUsername(false);
  };

  const handleSaveUsername = async () => {
    if (isSavingUsername) return;
    setUsernameError("");
    setIsSavingUsername(true);
    try {
      const response = await apiClient.patch("/auth/username", {
        username: usernameInput
      });

      setUsername(response.data.user.username);
      socket?.emit("username-updated");
      setEditingUsername(false);
    } catch (error) {
      setUsernameError(
        error.response?.data?.message || "Failed to update username."
      );
    } finally {
      setIsSavingUsername(false);
    }
  };

  

  // =========================
  // RUN CODE
  // =========================

  const openInputPanel = () => {
    setPanelOpen(true);
    setIoTab("input");
    requestAnimationFrame(() => {
      stdinRef.current?.focus();
    });
  };

  const handleCopyOutput = async () => {
    if (!output) return;
    const parts = [];
    if (output.stdout) parts.push(output.stdout);
    if (output.stderr) parts.push(output.stderr);
    const text = parts.join("\n").trim();
    if (!text) return;

    try {
      await navigator.clipboard.writeText(text);
      setCopiedOutput(true);
      setTimeout(() => setCopiedOutput(false), 1500);
    } catch {
      // Clipboard may be unavailable in insecure contexts.
    }
  };

  const handleRun = async () => {
    if (isRunningRef.current || activeRun) return;

    const editor = editorRef.current;

    if (!editor) {
      console.error("Editor is not mounted.");
      return;
    }

    const code = editor.getValue();

    if (!code.trim()) {
      setPanelOpen(true);
      setIoTab("output");
      setOutput({
        stdout: "",
        stderr: "Write some code first.",
        compileOutput: "",
        status: "Validation error",
        errorType: "validation_error",
        time: null,
        memory: null,
        exitCode: 1
      });
      return;
    }

    isRunningRef.current = true;
    setPanelOpen(true);
    setIoTab("output");

    let keepActiveFromConflict = false;

    try {
      const res = await apiClient.post(
        "/execute",
        {
          roomCode,
          language,
          code,
          input,
          shareInput
        },
        {
          timeout: RUN_TIMEOUT_MS
        }
      );

      // Server also broadcasts execution-result via Socket.IO; apply locally
      // as well (guarded against stale/older results) so the submitter always recovers.
      if (res.data?.result) {
        const incomingMs = res.data.startedAt ? Date.parse(res.data.startedAt) : 0;
        const isFresh = !Number.isFinite(incomingMs) || incomingMs >= latestResultAtRef.current;
        if (isFresh) {
          if (Number.isFinite(incomingMs) && incomingMs > 0) {
            latestResultAtRef.current = incomingMs;
          }
          setOutput({
            ...res.data.result,
            runId: res.data.runId,
            language: res.data.language,
            startedBy: res.data.startedBy,
            startedAt: res.data.startedAt,
            completedAt: res.data.completedAt,
            durationMs: res.data.durationMs,
            inputShared: Boolean(res.data.inputShared),
            sharedInput: res.data.sharedInput,
            isRestored: false
          });
        }
      }
    } catch (error) {
      const status = error.response?.status;
      if (status === 409 && error.response?.data?.activeRun) {
        keepActiveFromConflict = true;
        setActiveRun(error.response.data.activeRun);
        return;
      }

      const timedOut =
        error.code === "ECONNABORTED" ||
        /timeout/i.test(error.message || "");
      const errorType =
        error.response?.data?.errorType ||
        (timedOut
          ? "infrastructure_timeout"
          : status === 429
            ? "rate_limit"
            : status >= 500 || !error.response
              ? "infrastructure"
              : "validation_error");

      setOutput({
        stdout: "",
        stderr: timedOut
          ? `Execution request timed out after ${
              RUN_TIMEOUT_MS / 1000
            }s. The runner service may be busy — please try again.`
          : error.response?.data?.message ||
            "Execution failed",
        compileOutput: "",
        status: timedOut ? "Request timed out" : undefined,
        errorType,
        time: null,
        memory: null,
        exitCode: 1
      });
    } finally {
      if (!keepActiveFromConflict) {
        isRunningRef.current = false;
        setActiveRun(null);
      }
    }
  };

  // =========================
  // USERS
  // =========================

  const currentUser = users.find((user) => userHasSocket(user, myId));

  // Load persisted pending join / reentry requests for the owner (both public and private rooms).
  useEffect(() => {
    if (!currentUser?.isOwner) return;
    let cancelled = false;
    apiClient
      .get(`/rooms/${roomCode}/requests`)
      .then((res) => {
        if (!cancelled && Array.isArray(res.data?.requests)) {
          setJoinRequests(res.data.requests);
        }
      })
      .catch(() => {
        // Non-fatal: real-time events still arrive while connected.
      });
    return () => {
      cancelled = true;
    };
  }, [currentUser?.isOwner, roomCode]);

  const handleRequestDecision = async (requesterUserId, decision) => {
    setRequestActionError("");
    setBusyRequestId(requesterUserId);
    try {
      const res = await apiClient.post(
        `/rooms/${roomCode}/requests/${requesterUserId}/${decision}`
      );
      if (Array.isArray(res.data?.requests)) {
        setJoinRequests(res.data.requests);
      } else {
        setJoinRequests((curr) => curr.filter((r) => r.userId !== requesterUserId));
      }
    } catch (error) {
      setRequestActionError(
        error.response?.data?.message || `Failed to ${decision} request.`
      );
      setJoinRequests((curr) => curr.filter((r) => r.userId !== requesterUserId));
    } finally {
      setBusyRequestId(null);
    }
  };

  const handleConfirmLeave = async () => {
    setIsLeaving(true);
    try {
      const res = await apiClient.post(`/rooms/${roomCode}/leave`);
      socket?.disconnect();
      navigate("/dashboard", {
        replace: true,
        state: {
          notice: res.data?.message || "You left the room."
        }
      });
    } catch {
      setShowLeaveModal(false);
    } finally {
      setIsLeaving(false);
    }
  };

  const typingUserIds = useMemo(() => {
    const ids = new Set();
    if (typingUsers.length === 0) return ids;
    for (const user of users) {
      if (typingUsers.some((sid) => userHasSocket(user, sid))) {
        ids.add(user.userId);
      }
    }
    return ids;
  }, [typingUsers, users]);

  const sortedUsers = useMemo(
    () =>
      [...users].sort((a, b) => {
        const aIsMe = userHasSocket(a, myId);
        const bIsMe = userHasSocket(b, myId);
        if (aIsMe) return -1;
        if (bIsMe) return 1;
        if (a.isOwner !== b.isOwner) return a.isOwner ? -1 : 1;
        return a.username.localeCompare(b.username);
      }),
    [users, myId]
  );

  // =========================
  // JSX
  // =========================

  return (
    <div className="room">

      {/* NAVBAR */}

      <nav className="room-nav">

        <div className="room-nav__left">

          <button
            type="button"
            className="room-nav__back"
            onClick={() => setShowLeaveModal(true)}
            aria-label="Leave room"
            title="Leave room"
          >
            ←
          </button>

          <span className="room-nav__title">
            paircode
          </span>

          <button
            className="room-code-pill"
            onClick={handleCopy}
            aria-label={`Copy room code ${roomCode}`}
          >
            {roomCode}

            <span className="room-code-pill__action">
              {copied ? "copied" : "copy"}
            </span>
          </button>

          <span className={`room-visibility-badge room-visibility-badge--${visibility}`}>
            {visibility}
          </span>

          <button
            type="button"
            className="room-leave-button"
            onClick={() => setShowLeaveModal(true)}
          >
            Leave room
          </button>

        </div>

        <div className="room-nav__right">

          <span
            className={`status-dot ${
              connected
                ? "status-dot--live"
                : ""
            }`}
          />

          <span className="status-label">
            {connected
              ? "Connected"
              : "Connecting…"}
          </span>

          <button
            type="button"
            className="mobile-users-toggle"
            onClick={() => setMobileUsersOpen((open) => !open)}
            aria-expanded={mobileUsersOpen}
            aria-controls="room-sidebar"
          >
            Users ({users.length})
          </button>

          <div className="avatar-stack">

            {sortedUsers
              .slice(0, 5)
              .map((user) => {
                const isMe = userHasSocket(user, myId);
                return (
                <div
                  key={user.userId}
                  className="avatar"
                  style={{
                    background: colorForId(user.userId)
                  }}
                  title={
                    isMe
                      ? "You"
                      : user.username
                  }
                >
                  {isMe
                    ? "Y"
                    : user.username
                        .slice(0, 2)
                        .toUpperCase()}
                </div>
                );
              })}

          </div>

        </div>

      </nav>

      {/* ROOM BODY */}

      <div className="room-body">

        {/* SIDEBAR */}

        <aside
          id="room-sidebar"
          className={`room-sidebar ${mobileUsersOpen ? "room-sidebar--open" : ""}`}
        >

          <p className="room-sidebar__label">
            In this room · {users.length}
          </p>

          <div className="room-username">
  {editingUsername ? (
    <div>
      <div className="room-username__edit">
        <input
          className="room-username__input"
          aria-label="New username"
          value={usernameInput}
          onChange={(e) =>
            setUsernameInput(e.target.value)
          }
          onKeyDown={(e) => {
            if (e.key === "Enter") handleSaveUsername();
            if (e.key === "Escape") cancelEditingUsername();
          }}
          autoFocus
          maxLength={20}
        />

        <button
          type="button"
          className="room-username__save"
          onClick={handleSaveUsername}
          disabled={isSavingUsername}
        >
          {isSavingUsername ? "Saving…" : "Save"}
        </button>

        <button
          type="button"
          className="room-username__save"
          onClick={cancelEditingUsername}
          disabled={isSavingUsername}
        >
          Cancel
        </button>
      </div>
      {usernameError && (
        <p className="room-username__error" role="alert">
          {usernameError}
        </p>
      )}
    </div>
  ) : (
    <div className="room-username__display">
      <span>
        {username || "Loading..."}
      </span>

      <button
        className="room-username__edit-button"
        onClick={startEditingUsername}
      >
        Edit
      </button>
    </div>
  )}
</div>

          <ul className="room-users">

            {sortedUsers.map((user) => {
              const isMe = userHasSocket(user, myId);
              return (
              <li
                key={user.userId}
                className="room-user"
              >

                <span
                  className="room-user__dot"
                  style={{
                    background: colorForId(user.userId)
                  }}
                />

                <span className="room-user__name">
                  {isMe ? "You" : user.username}
                </span>

                {!isMe && typingUserIds.has(user.userId) && (
                  <span className="room-user__typing" aria-live="polite">
                    typing…
                  </span>
                )}

                {user.sessionCount > 1 && (
                  <span
                    className="room-user__sessions"
                    title={`${user.sessionCount} active sessions`}
                  >
                    {user.sessionCount} tabs
                  </span>
                )}

                {user.isOwner && (
                  <span className="room-user__owner">
                    Owner
                  </span>
                )}

                {currentUser?.isOwner &&
                  !user.isOwner &&
                  user.userId !== currentUser.userId && (

                    <button
                      className="room-user__remove"
                      onClick={() =>
                        socket?.emit(
                          "remove-member",
                          {
                            roomCode,
                            targetUserId: user.userId,
                            targetSocketId: user.socketId
                          }
                        )
                      }
                    >
                      Remove
                    </button>

                )}

              </li>
              );
            })}

          </ul>

          {currentUser?.isOwner && (visibility === "private" || joinRequests.length > 0) && (
            <div className="join-requests">
              <p className="join-requests__label">
                Join requests · {joinRequests.length}
              </p>
              {requestActionError && (
                <p className="join-requests__error" role="alert">
                  {requestActionError}
                </p>
              )}
              {joinRequests.length === 0 ? (
                <p className="join-requests__empty">No pending requests.</p>
              ) : (
                <ul className="join-requests__list">
                  {joinRequests.map((req) => (
                    <li key={req.userId} className="join-request">
                      <span className="join-request__name">
                        {req.username}
                        {req.isReentry && (
                          <span className="join-request__tag">Re-entry</span>
                        )}
                      </span>
                      <div className="join-request__actions">
                        <button
                          type="button"
                          className="join-request__btn join-request__btn--accept"
                          disabled={busyRequestId === req.userId}
                          onClick={() => handleRequestDecision(req.userId, "approve")}
                        >
                          Accept
                        </button>
                        <button
                          type="button"
                          className="join-request__btn join-request__btn--reject"
                          disabled={busyRequestId === req.userId}
                          onClick={() => handleRequestDecision(req.userId, "reject")}
                        >
                          Reject
                        </button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

        </aside>

        {/* EDITOR */}

        <main className="room-editor-main">

          {/* TOOLBAR */}

          <div className="file-tabs">

            <div className="file-tab file-tab--active">

              <span className="file-tab__dot" />

              {`main.${LANGUAGE_EXT_MAP[language] || "txt"}`}

            </div>

            <button
              className="run-button"
              onClick={handleRun}
              disabled={isRunning || !connected}
              title={
                activeRun
                  ? `${activeRun.startedBy?.username || "Someone"} is running ${activeRun.language}`
                  : "Execute code in this room"
              }
            >

              {isRunning ? (

                <span className="run-button__spinner" />

              ) : (

                <svg
                  width="10"
                  height="12"
                  viewBox="0 0 10 12"
                  fill="currentColor"
                  aria-hidden="true"
                >
                  <path d="M0 0L10 6L0 12V0Z" />
                </svg>

              )}

              {isRunning
                ? activeRun?.startedBy?.userId &&
                  currentUser?.userId &&
                  activeRun.startedBy.userId !== currentUser.userId
                  ? `${activeRun.startedBy.username} running…`
                  : "Running…"
                : "Run code"}

            </button>

            <button
              type="button"
              className="io-toggle-button"
              onClick={openInputPanel}
              disabled={isRunning}
            >
              Run with input
            </button>

            <button
              type="button"
              className={`io-toggle-button ${panelOpen ? "io-toggle-button--active" : ""}`}
              onClick={() => setPanelOpen((open) => !open)}
              aria-expanded={panelOpen}
            >
              {panelOpen ? "Hide console" : "Console"}
            </button>

            <div className="language-select-wrapper">

              <span
                className="language-select__dot"
                style={{
                  background:
                    colorForId(language)
                }}
              />

              <select
                className="language-select"
                aria-label="Programming language"
                value={language}
                onChange={
                  handleLanguageChange
                }
              >

                {LANGUAGES.map((lang) => (

                  <option
                    key={lang.id}
                    value={lang.id}
                  >
                    {lang.label}
                  </option>

                ))}

              </select>

              <svg
                className="language-select__chevron"
                width="10"
                height="6"
                viewBox="0 0 10 6"
                fill="none"
                aria-hidden="true"
              >

                <path
                  d="M1 1L5 5L9 1"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />

              </svg>

            </div>

          </div>

          {/* MONACO */}

          <div className="editor-wrapper">
            {!isHydrated ? (
              <div className="editor-loading" role="status">
                {connected ? "Syncing room state…" : "Connecting to room…"}
              </div>
            ) : (
              <Editor
                key={`${roomCode}:${language}`}
                path={`room-${roomCode}.${LANGUAGE_EXT_MAP[language] || "txt"}`}
                height="100%"
                language={language}
                defaultValue={editorSeedValue}
                keepCurrentModel={false}
                theme="vs-dark"
                onMount={handleEditorMount}
                onChange={handleEditorChange}
                options={{
                  fontSize: 14,
                  fontFamily: "'JetBrains Mono', monospace",
                  minimap: { enabled: false },
                  padding: { top: 16 },
                  smoothScrolling: true,
                  cursorBlinking: "smooth"
                }}
              />
            )}
          </div>

          {/* TERMINAL I/O PANEL */}

          {panelOpen && (
            <section className="io-console" aria-label="Execution input and output">
              <div className="io-console__bar">
                <div className="io-console__tabs" role="tablist">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={ioTab === "input"}
                    className={`io-console__tab ${ioTab === "input" ? "io-console__tab--active" : ""}`}
                    onClick={() => setIoTab("input")}
                  >
                    Input (stdin)
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={ioTab === "output"}
                    className={`io-console__tab ${ioTab === "output" ? "io-console__tab--active" : ""}`}
                    onClick={() => setIoTab("output")}
                  >
                    Output
                  </button>
                </div>

                <div className="io-console__actions">
                  {output && ioTab === "output" && (output.time !== null || output.memory !== null) && (
                    <span className="output-panel__meta">
                      {output.time !== null ? `${output.time}s` : ""}
                      {output.time !== null && output.memory !== null ? " · " : ""}
                      {output.memory !== null ? `${output.memory} KB` : ""}
                    </span>
                  )}

                  {ioTab === "output" && output && (output.stdout || output.stderr) && (
                    <button
                      type="button"
                      className="io-console__action"
                      onClick={handleCopyOutput}
                    >
                      {copiedOutput ? "Copied" : "Copy output"}
                    </button>
                  )}

                  {ioTab === "output" && output && (
                    <button
                      type="button"
                      className="io-console__action"
                      onClick={() => setOutput(null)}
                    >
                      Clear output
                    </button>
                  )}

                  {ioTab === "input" && input && (
                    <button
                      type="button"
                      className="io-console__action"
                      onClick={() => setInput("")}
                    >
                      Clear input
                    </button>
                  )}

                  <button
                    type="button"
                    className="output-panel__close"
                    onClick={() => setPanelOpen(false)}
                    aria-label="Close console panel"
                  >
                    ✕
                  </button>
                </div>
              </div>

              {ioTab === "input" ? (
                <div className="io-console__input-view">
                  <div className="io-console__hint">
                    <span>
                      Predefined input (stdin) sent before execution starts (not interactive). Output is shared with the room — anything printed, including echoed input, is visible to all participants.
                    </span>
                  </div>
                  <textarea
                    ref={stdinRef}
                    className="input-panel__textarea"
                    aria-label="Predefined program standard input"
                    value={input}
                    onChange={(e) => setInput(e.target.value)}
                    onKeyDown={(e) => {
                      if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !isRunning && connected) {
                        e.preventDefault();
                        handleRun();
                      }
                    }}
                    placeholder={"Enter multiline input here…\nExample:\n5\n10 20 30 40 50"}
                    spellCheck="false"
                  />
                  <div className="io-console__input-footer">
                    <label className="io-console__share">
                      <input
                        type="checkbox"
                        checked={shareInput}
                        onChange={(e) => setShareInput(e.target.checked)}
                      />
                      <span>Share input with room (private by default)</span>
                    </label>
                    <button
                      type="button"
                      className="run-button"
                      onClick={handleRun}
                      disabled={isRunning || !connected}
                    >
                      {isRunning ? "Running…" : "Execute with input"}
                    </button>
                  </div>
                </div>
              ) : (
                <div
                  className={`io-console__output-view ${
                    activeRun
                      ? ""
                      : output
                        ? output.exitCode === 0
                          ? "output-panel--ok"
                          : output.errorType === "infrastructure" ||
                              output.errorType === "infrastructure_timeout" ||
                              output.errorType === "rate_limit"
                            ? "output-panel--warn"
                            : "output-panel--error"
                        : ""
                  }`}
                >
                  {activeRun && (
                    <div className="output-panel__loading">
                      <span className="output-panel__loading-dot" />
                      <span>
                        <strong>{activeRun.startedBy?.username || "Participant"}</strong> is running{" "}
                        {LANGUAGES.find((l) => l.id === activeRun.language)?.label || activeRun.language}…
                      </span>
                      {activeRun.startedAt && (
                        <span className="output-panel__run-meta">
                          {new Date(activeRun.startedAt).toLocaleTimeString()}
                        </span>
                      )}
                    </div>
                  )}

                  {!activeRun && !output && (
                    <div className="io-console__empty">
                      No execution output yet. Click <strong>Run code</strong> or{" "}
                      <strong>Run with input</strong> to execute in this room.
                    </div>
                  )}

                  {!activeRun && output && (
                    <div
                      className={`output-panel__result ${
                        output.exitCode === 0
                          ? "output-panel__result--ok"
                          : output.errorType === "infrastructure" ||
                              output.errorType === "infrastructure_timeout" ||
                              output.errorType === "rate_limit"
                            ? "output-panel__result--warn"
                            : "output-panel__result--error"
                      }`}
                    >
                      <span className="output-panel__result-icon">
                        {output.exitCode === 0
                          ? "✓"
                          : output.errorType === "infrastructure" ||
                              output.errorType === "infrastructure_timeout" ||
                              output.errorType === "rate_limit"
                            ? "!"
                            : "✕"}
                      </span>

                      <div className="output-panel__result-content">
                        <div className="output-panel__result-header">
                          {output.isRestored && (
                            <span className="output-panel__restored-badge">
                              Previous result
                            </span>
                          )}
                          <span className="output-panel__result-text">
                            {formatExecutionTitle(output)}
                          </span>
                          {output.startedBy?.username && (
                            <span className="output-panel__run-meta">
                              {output.isRestored ? "Last run by " : "Run by "}
                              {output.startedBy.username}
                              {output.language
                                ? ` · ${LANGUAGES.find((l) => l.id === output.language)?.label || output.language}`
                                : ""}
                              {output.completedAt
                                ? ` · ${new Date(output.completedAt).toLocaleTimeString()}`
                                : ""}
                              {typeof output.durationMs === "number"
                                ? ` · ${(output.durationMs / 1000).toFixed(2)}s`
                                : ""}
                            </span>
                          )}
                        </div>

                        {output.inputShared && typeof output.sharedInput === "string" && (
                          <div className="output-panel__stream">
                            <span className="output-panel__stream-label">shared stdin</span>
                            <pre className="output-panel__stdin-echo">{output.sharedInput || "(empty)"}</pre>
                          </div>
                        )}

                        {output.stdout && (
                          <div className="output-panel__stream">
                            <span className="output-panel__stream-label">stdout</span>
                            <pre className="output-panel__stdout">{output.stdout}</pre>
                          </div>
                        )}

                        {output.stderr && (
                          <div className="output-panel__stream">
                            <span className="output-panel__stream-label">
                              {output.errorType === "compile_error"
                                ? "compiler error"
                                : output.errorType === "infrastructure" ||
                                    output.errorType === "infrastructure_timeout" ||
                                    output.errorType === "rate_limit"
                                  ? "service error"
                                  : "stderr"}
                            </span>
                            <pre className="output-panel__error-message">{output.stderr}</pre>
                          </div>
                        )}

                        {output.outputTruncated && (
                          <span className="output-panel__truncated">
                            Output was truncated to protect room performance.
                          </span>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </section>
          )}

        </main>

      </div>

      {showLeaveModal && (
        <div
          className="leave-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="leave-modal-title"
        >
          <div className="leave-modal">
            <p className="leave-modal__eyebrow">paircode / leave</p>
            <h2 id="leave-modal-title" className="leave-modal__title">
              {currentUser?.isOwner
                ? "Leave the editor?"
                : visibility === "private"
                  ? "Leave private room?"
                  : "Leave room?"}
            </h2>
            <p className="leave-modal__body">
              {currentUser?.isOwner
                ? "You remain the owner and can return to this room anytime."
                : visibility === "private"
                  ? "Leave private room? You'll need the owner's approval to join again."
                  : "You can rejoin this public room anytime using the room code."}
            </p>
            <div className="leave-modal__actions">
              <button
                type="button"
                className="leave-modal__btn leave-modal__btn--stay"
                onClick={() => setShowLeaveModal(false)}
                disabled={isLeaving}
              >
                Stay in Room
              </button>
              <button
                type="button"
                className="leave-modal__btn leave-modal__btn--leave"
                onClick={handleConfirmLeave}
                disabled={isLeaving}
              >
                {isLeaving ? "Leaving…" : "Leave Room"}
              </button>
            </div>
          </div>
        </div>
      )}

    </div>
  );
}

function RoomEditor() {
  const { roomCode: rawRoomCode } = useParams();
  const roomCode = (rawRoomCode || "").trim().toUpperCase();
  const { token, logout } = useAuth();
  const socket = useSocket(token);

  return (
    <RoomEditorSession
      key={roomCode}
      roomCode={roomCode}
      socket={socket}
      logout={logout}
    />
  );
}

export default RoomEditor;