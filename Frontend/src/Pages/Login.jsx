import { useState } from "react";
import { useNavigate, useLocation, Link } from "react-router-dom";
import { apiClient } from "../api/client.js";
import { useAuth } from "../Hooks/useAuth.js";
import "./Login.css";

function Login() {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [message, setMessage] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const { login, authNotice, clearAuthNotice } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const notice = location.state?.notice || authNotice;

  const handleSubmit = async (e) => {
    e.preventDefault();
    setMessage("");
    clearAuthNotice();
    setIsSubmitting(true);

    try {
      const res = await apiClient.post("/auth/login", { email, password });
      login(res.data.token, res.data.user || null);
      navigate("/dashboard");
    } catch (error) {
      setMessage(error.response?.data?.message || "Something went wrong");
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="auth-page">
      <div className="auth-card">
        <p className="auth-card__eyebrow">paircode / login<span className="cursor-blink">_</span></p>
        <h2>Welcome back</h2>
        <form className="auth-form" onSubmit={handleSubmit}>
          <div className="auth-field">
            <label htmlFor="login-email">Email</label>
            <input
              id="login-email"
              type="email"
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
            />
          </div>
          <div className="auth-field">
            <label htmlFor="login-password">Password</label>
            <input
              id="login-password"
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
            />
          </div>
          <button className="auth-submit" type="submit" disabled={isSubmitting}>
            {isSubmitting ? "Logging in…" : "Log in"}
          </button>
        </form>
        {notice && !message && (
          <p className="auth-message auth-message--error" role="alert">
            {notice}
          </p>
        )}
        {message && <p className="auth-message auth-message--error" role="alert">❌ {message}</p>}
        <p className="auth-switch">No account? <Link to="/register">Create one</Link></p>
      </div>
    </div>
  );
}

export default Login;