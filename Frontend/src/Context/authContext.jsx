import { useCallback, useEffect, useState } from "react";
import { AuthContext } from "./authContextObject.js";
import { apiClient, setUnauthorizedHandler } from "../api/client.js";

const TOKEN_KEY = "paircode_token";

export function AuthProvider({ children }) {
  const [token, setToken] = useState(() => localStorage.getItem(TOKEN_KEY));
  const [user, setUser] = useState(null);
  const [authStatus, setAuthStatus] = useState(() =>
    localStorage.getItem(TOKEN_KEY) ? "checking" : "unauthenticated"
  );
  const [authNotice, setAuthNotice] = useState("");
  const [retryCount, setRetryCount] = useState(0);

  const login = useCallback((newToken, userData = null) => {
    localStorage.setItem(TOKEN_KEY, newToken);
    setToken(newToken);
    setUser(userData);
    setAuthNotice("");
    setAuthStatus("authenticated");
  }, []);

  const logout = useCallback((notice = "") => {
    localStorage.removeItem(TOKEN_KEY);
    setToken(null);
    setUser(null);
    setAuthNotice(notice);
    setAuthStatus("unauthenticated");
  }, []);

  const clearAuthNotice = useCallback(() => {
    setAuthNotice("");
  }, []);

  const retryAuthCheck = useCallback(() => {
    setAuthStatus("checking");
    setRetryCount((n) => n + 1);
  }, []);

  useEffect(() => {
    setUnauthorizedHandler((message) => {
      logout(message);
    });
    return () => setUnauthorizedHandler(null);
  }, [logout]);

  useEffect(() => {
    if (!token) {
      return;
    }

    let cancelled = false;

    apiClient
      .get("/auth/me", {
        timeout: 10000,
        headers: { Authorization: `Bearer ${token}` }
      })
      .then((res) => {
        if (cancelled) return;
        setUser(res.data?.user || null);
        setAuthStatus("authenticated");
      })
      .catch((error) => {
        if (cancelled) return;
        const status = error?.response?.status;
        if (status === 401 || status === 403) {
          logout(
            error.response?.data?.message ||
              "Your session has expired. Please log in again."
          );
        } else {
          // Temporary network / cold-start error: preserve token for retry.
          setAuthStatus("error");
        }
      });

    return () => {
      cancelled = true;
    };
  }, [token, retryCount, logout]);

  return (
    <AuthContext.Provider
      value={{
        token,
        user,
        authStatus,
        authNotice,
        isLoggedIn: Boolean(token && authStatus === "authenticated"),
        login,
        logout,
        clearAuthNotice,
        retryAuthCheck
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}
