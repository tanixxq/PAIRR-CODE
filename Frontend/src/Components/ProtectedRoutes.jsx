import { Navigate } from "react-router-dom";
import { useAuth } from "../Hooks/useAuth.js";

function ProtectedRoute({ children }) {
  const { token, authStatus, authNotice, retryAuthCheck, logout } = useAuth();

  if (!token || authStatus === "unauthenticated") {
    return (
      <Navigate
        to="/login"
        replace
        state={authNotice ? { notice: authNotice } : undefined}
      />
    );
  }

  if (authStatus === "checking") {
    return (
      <div className="auth-page">
        <div className="auth-card">
          <p className="auth-card__eyebrow">paircode / session</p>
          <p className="auth-message">Verifying your session…</p>
        </div>
      </div>
    );
  }

  if (authStatus === "error") {
    return (
      <div className="auth-page">
        <div className="auth-card">
          <p className="auth-card__eyebrow">paircode / connection</p>
          <h2>Couldn&apos;t reach the server</h2>
          <p className="auth-message auth-message--error">
            The API may be waking up or temporarily unavailable. Your session is preserved.
          </p>
          <div style={{ display: "flex", gap: "10px", marginTop: "16px" }}>
            <button className="auth-submit" type="button" onClick={retryAuthCheck}>
              Retry
            </button>
            <button
              type="button"
              className="dashboard-nav__logout"
              onClick={() => logout("")}
            >
              Log out
            </button>
          </div>
        </div>
      </div>
    );
  }

  return children;
}

export default ProtectedRoute;
