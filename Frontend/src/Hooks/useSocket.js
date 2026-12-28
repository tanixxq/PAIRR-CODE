import { useEffect, useState } from "react";
import { io } from "socket.io-client";
import { SOCKET_URL } from "../config.js";

export function useSocket(token) {
  const [socketState, setSocketState] = useState({ token: null, socket: null });

  useEffect(() => {
    if (!token) return;

    // Defer connection until consumer effects attach listeners (including
    // connect and connect_error) and avoid opening a throwaway handshake
    // during React StrictMode's initial mount/cleanup cycle.
    const nextSocket = io(SOCKET_URL, {
      auth: { token },
      autoConnect: false
    });

    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) {
        setSocketState({ token, socket: nextSocket });
      }
    });

    return () => {
      cancelled = true;
      nextSocket.disconnect();
    };
  }, [token]);

  return token && socketState.token === token ? socketState.socket : null;
}
