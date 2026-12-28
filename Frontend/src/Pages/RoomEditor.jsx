import { useEffect, useMemo, useRef, useState } from "react";
import { useParams, useNavigate, Link } from "react-router-dom";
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
  { id: "javascript", label: "JavaScript" },
  { id: "typescript", label: "TypeScript" },
  { id: "python", label: "Python" },
  { id: "java", label: "Java" },
  { id: "cpp", label: "C++" },
  { id: "c", label: "C" },
  { id: "go", label: "Go" }
];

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

function RoomEditorSession({ roomCode, socketRef, logout }) {
  const navigate = useNavigate();

  const editorRef = useRef(null);
  const isRemoteUpdate = useRef(false);
  const typingTimeoutRef = useRef(null);
  const isRunningRef = useRef(false);
  const pendingInitStateRef = useRef(null);

  const [users, setUsers] = useState([]);
  const [typingUsers, setTypingUsers] = useState([]);
  const [copied, setCopied] = useState(false);
  const [connected, setConnected] = useState(false);
  const [myId, setMyId] = useState(null);
  const [language, setLanguage] = useState("javascript");
  const [output, setOutput] = useState(null);
  const [input, setInput] = useState("");
  const [isRunning, setIsRunning] = useState(false);
  const [panelOpen, setPanelOpen] = useState(false);
  const [username, setUsername] = useState("");
  const [editingUsername, setEditingUsername] = useState(false);
  const [usernameInput, setUsernameInput] = useState("");
  const [usernameError, setUsernameError] = useState("");
  const [mobileUsersOpen, setMobileUsersOpen] = useState(false);

  // =========================
  // SOCKET EVENTS
  // =========================

  useEffect(() => {
    const socket = socketRef.current;

    if (!socket) return;

    const handleConnect = () => {
      setConnected(true);
      setMyId(socket.id || null);
      socket.emit("join-room", roomCode);
    };

    const handleDisconnect = () => {
      setConnected(false);
      setMyId(null);
      setTypingUsers([]);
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

      const activeIds = new Set(userList.map((u) => u.socketId));
      setTypingUsers((current) => current.filter((id) => activeIds.has(id)));

      const me = userList.find(
        (user) => user.socketId === socket.id
      );

      if (me) {
        setUsername(me.username);
      }
    };

    const handleRoomAccessDenied = (payload) => {
      navigate("/dashboard", {
        replace: true,
        state: {
          notice: payload?.reason || "You don't have access to this room."
        }
      });
    };

    const handleInitState = (state) => {
      if (!state || typeof state !== "object") return;
      const { code, language: lang } = state;
      const editor = editorRef.current;

      if (typeof lang === "string" && lang) {
        setLanguage(lang);
      }

      if (typeof code === "string") {
        if (editor) {
          applyRemoteCode(editor, code, isRemoteUpdate);
          pendingInitStateRef.current = null;
        } else {
          pendingInitStateRef.current = { code, language: lang };
        }
      }
    };

    const handleCodeChange = (code) => {
      if (typeof code !== "string") return;
      const editor = editorRef.current;
      if (!editor) {
        pendingInitStateRef.current = {
          ...(pendingInitStateRef.current || {}),
          code
        };
        return;
      }

      applyRemoteCode(editor, code, isRemoteUpdate);
    };

    const handleLanguageChange = (lang) => {
      setLanguage(lang);
    };

    const handleTypingStart = (userId) => {
      setTypingUsers((current) =>
        current.includes(userId)
          ? current
          : [...current, userId]
      );
    };

    const handleTypingStop = (userId) => {
      setTypingUsers((current) =>
        current.filter((id) => id !== userId)
      );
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

    if (socket.connected) {
      handleConnect();
    }

    return () => {
      if (socket.connected) {
        socket.emit("leave-room");
      }

      clearTimeout(typingTimeoutRef.current);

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
    };
  }, [roomCode, socketRef, navigate, logout]);

  // =========================
  // EDITOR
  // =========================

  const handleEditorMount = (editor) => {
    editorRef.current = editor;
    const pending = pendingInitStateRef.current;
    if (pending) {
      if (typeof pending.code === "string") {
        applyRemoteCode(editor, pending.code, isRemoteUpdate);
      }
      if (typeof pending.language === "string" && pending.language) {
        setLanguage(pending.language);
      }
      pendingInitStateRef.current = null;
    }
  };

  const handleEditorChange = (value) => {
    if (isRemoteUpdate.current || typeof value !== "string") return;

    const socket = socketRef.current;

    if (socket) {
      socket.emit("code-change", {
        roomCode,
        code: value
      });

      socket.emit("typing-start", roomCode);

      clearTimeout(typingTimeoutRef.current);

      typingTimeoutRef.current = setTimeout(() => {
        socket.emit("typing-stop", roomCode);
      }, 1000);
    }
  };

  // =========================
  // LANGUAGE
  // =========================

  const handleLanguageChange = (e) => {
    const newLang = e.target.value;

    setLanguage(newLang);

    const socket = socketRef.current;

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

      setTimeout(() => {
        setCopied(false);
      }, 1500);
    } catch (error) {
      console.error(
        "Failed to copy room code:",
        error
      );
    }
  };

  const startEditingUsername = () => {
    setUsernameInput(username);
    setUsernameError("");
    setEditingUsername(true);
  };

  const cancelEditingUsername = () => {
    setUsernameError("");
    setEditingUsername(false);
  };

  const handleSaveUsername = async () => {
    setUsernameError("");
    try {
      const response = await apiClient.patch("/auth/username", {
        username: usernameInput
      });

      setUsername(response.data.user.username);
      socketRef.current?.emit("username-updated");
      setEditingUsername(false);
    } catch (error) {
      setUsernameError(
        error.response?.data?.message || "Failed to update username."
      );
    }
  };

  

  // =========================
  // RUN CODE
  // =========================

  const handleRun = async () => {
    if (isRunningRef.current) return;

    const editor = editorRef.current;

    if (!editor) {
      console.error("Editor is not mounted.");
      return;
    }

    const code = editor.getValue();

    if (!code.trim()) {
      setPanelOpen(true);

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
    setIsRunning(true);
    setPanelOpen(true);
    setOutput(null);

    try {
      const res = await apiClient.post(
        "/execute",
        {
          language,
          code,
          input
        },
        {
          timeout: RUN_TIMEOUT_MS
        }
      );

      setOutput({
        stdout: res.data.stdout || "",
        stderr: res.data.stderr || "",
        compileOutput: res.data.compileOutput || "",
        status: res.data.status || (res.data.exitCode === 0 ? "Accepted" : "Execution failed"),
        errorType: res.data.errorType || (res.data.exitCode === 0 ? "none" : "runtime_error"),
        time: res.data.time ?? null,
        memory: res.data.memory ?? null,
        exitCode: res.data.exitCode
      });

    } catch (error) {
      const timedOut =
        error.code === "ECONNABORTED" ||
        /timeout/i.test(error.message || "");
      const status = error.response?.status;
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
      isRunningRef.current = false;
      setIsRunning(false);
    }
  };

  // =========================
  // USERS
  // =========================

  const sortedUsers = useMemo(
    () =>
      [...users].sort((a, b) => {
        if (a.socketId === myId) return -1;

        if (b.socketId === myId) return 1;

        return 0;
      }),
    [users, myId]
  );

  const currentUser = users.find(
    (user) => user.socketId === myId
  );

  // =========================
  // JSX
  // =========================

  return (
    <div className="room">

      {/* NAVBAR */}

      <nav className="room-nav">

        <div className="room-nav__left">

          <Link
            to="/dashboard"
            className="room-nav__back"
            aria-label="Back to dashboard"
          >
            ←
          </Link>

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
              .map((user) => (

                <div
                  key={user.socketId}
                  className="avatar"
                  style={{
                    background:
                      colorForId(
                        user.socketId
                      )
                  }}
                  title={
                    user.socketId === myId
                      ? "You"
                      : user.username
                  }
                >
                  {user.socketId === myId
                    ? "Y"
                    : user.username
                        .slice(0, 2)
                        .toUpperCase()}
                </div>

              ))}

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
        >
          Save
        </button>

        <button
          type="button"
          className="room-username__save"
          onClick={cancelEditingUsername}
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

            {sortedUsers.map((user) => (

              <li
                key={user.socketId}
                className="room-user"
              >

                <span
                  className="room-user__dot"
                  style={{
                    background:
                      colorForId(
                        user.socketId
                      )
                  }}
                />

                <span>
                  {user.socketId === myId
                    ? "You"
                    : user.username}
                </span>

                {user.isOwner && (
                  <span className="room-user__owner">
                    Owner
                  </span>
                )}

                {currentUser?.isOwner &&
                  user.socketId !== myId && (

                    <button
                      className="room-user__remove"
                      onClick={() =>
                        socketRef.current?.emit(
                          "remove-member",
                          {
                            roomCode,
                            targetSocketId:
                              user.socketId
                          }
                        )
                      }
                    >
                      Remove
                    </button>

                )}

              </li>

            ))}

          </ul>

        </aside>

        {/* EDITOR */}

        <main className="room-editor-main">

          {/* TOOLBAR */}

          <div className="file-tabs">

            <div className="file-tab file-tab--active">

              <span className="file-tab__dot" />

              main

            </div>

            <button
              className="run-button"
              onClick={handleRun}
              disabled={isRunning}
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
                ? "Running…"
                : "Run"}

            </button>

            <button
              type="button"
              className={`io-toggle-button ${panelOpen ? "io-toggle-button--active" : ""}`}
              onClick={() => setPanelOpen((open) => !open)}
              aria-expanded={panelOpen}
            >
              {panelOpen ? "Hide I/O" : "Input / Output"}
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

          {/* TYPING INDICATOR */}

          {typingUsers.length > 0 && (() => {
            const typingNames = typingUsers.map((id) => {
              const match = users.find((u) => u.socketId === id);
              return match?.username || "Someone";
            });
            const label =
              typingNames.length === 1
                ? `${typingNames[0]} is typing…`
                : typingNames.length === 2
                  ? `${typingNames[0]} and ${typingNames[1]} are typing…`
                  : `${typingNames.length} people are typing…`;

            return <div className="typing-indicator">{label}</div>;
          })()}

          {/* MONACO */}

          <div className="editor-wrapper">

            <Editor
              height="100%"
              language={language}
              defaultValue="// start typing..."
              theme="vs-dark"
              onMount={handleEditorMount}
              onChange={handleEditorChange}
              options={{
                fontSize: 14,
                fontFamily:
                  "'JetBrains Mono', monospace",
                minimap: {
                  enabled: false
                },
                padding: {
                  top: 16
                },
                smoothScrolling: true,
                cursorBlinking: "smooth"
              }}
            />

          </div>

          {/* INPUT + OUTPUT PANELS */}

          {panelOpen && (

            <>

              {/* INPUT PANEL */}

              <div className="input-panel">

                <div className="input-panel__header">

                  <span className="input-panel__title">
                    Input
                  </span>

                </div>

                <textarea
                  className="input-panel__textarea"
                  aria-label="Program standard input"
                  value={input}
                  onChange={(e) =>
                    setInput(e.target.value)
                  }
                  placeholder="Enter input for your program..."
                  spellCheck="false"
                />

              </div>

              {/* OUTPUT PANEL */}

              <section
                className={`output-panel ${
                  output
                    ? output.exitCode === 0
                      ? "output-panel--ok"
                      : "output-panel--error"
                    : ""
                }`}
              >

                {/* HEADER */}

                <div className="output-panel__header">

                  <span className="output-panel__title">
                    Output
                  </span>

                  {output && (output.time !== null || output.memory !== null) && (
                    <span className="output-panel__meta">
                      {output.time !== null ? `${output.time}s` : ""}
                      {output.time !== null && output.memory !== null ? " · " : ""}
                      {output.memory !== null ? `${output.memory} KB` : ""}
                    </span>
                  )}

                  <button
                    className="output-panel__close"
                    onClick={() =>
                      setPanelOpen(false)
                    }
                    aria-label="Close output panel"
                  >
                    ✕
                  </button>

                </div>

                {/* RESULT */}

                {output && (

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

                      <span className="output-panel__result-text">
                        {formatExecutionTitle(output)}
                      </span>

                      {output.stdout && (
                        <div className="output-panel__stream">
                          <span className="output-panel__stream-label">stdout</span>
                          <pre className="output-panel__stdout">
                            {output.stdout}
                          </pre>
                        </div>
                      )}

                      {output.stderr && (
                        <div className="output-panel__stream">
                          <span className="output-panel__stream-label">
                            {output.errorType === "compile_error" ? "compiler" : "stderr"}
                          </span>
                          <pre className="output-panel__error-message">
                            {output.stderr}
                          </pre>
                        </div>
                      )}

                    </div>

                  </div>

                )}

                {/* LOADING */}

                {isRunning && (

                  <div className="output-panel__loading">

                    <span className="output-panel__loading-dot" />

                    Running your code…

                  </div>

                )}

              </section>

            </>

          )}

        </main>

      </div>

    </div>
  );
}

function RoomEditor() {
  const { roomCode: rawRoomCode } = useParams();
  const roomCode = (rawRoomCode || "").trim().toUpperCase();
  const { token, logout } = useAuth();
  const socketRef = useSocket(token);

  return (
    <RoomEditorSession
      key={roomCode}
      roomCode={roomCode}
      socketRef={socketRef}
      logout={logout}
    />
  );
}

export default RoomEditor;