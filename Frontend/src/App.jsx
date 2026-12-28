import { Routes, Route, Link } from "react-router-dom";

import Landing from "./Pages/Landing.jsx";
import Login from "./Pages/Login.jsx";
import Register from "./Pages/Register.jsx";
import Dashboard from "./Pages/Dashboard.jsx";
import RoomEditor from "./Pages/RoomEditor.jsx";

import ProtectedRoute from "./Components/ProtectedRoutes.jsx";

function NotFound() {
  return (
    <div className="auth-page">
      <div className="auth-card">
        <p className="auth-card__eyebrow">paircode / 404</p>
        <h2>Page not found</h2>
        <p className="auth-message">
          That route does not exist or may have moved.
        </p>
        <p className="auth-switch">
          <Link to="/">Back to PairCode</Link>
        </p>
      </div>
    </div>
  );
}

function App() {
  return (
    <Routes>
      <Route path="/" element={<Landing />} />
      <Route path="/login" element={<Login />} />
      <Route path="/register" element={<Register />} />
      <Route
        path="/dashboard"
        element={
          <ProtectedRoute>
            <Dashboard />
          </ProtectedRoute>
        }
      />
      <Route
        path="/room/:roomCode"
        element={
          <ProtectedRoute>
            <RoomEditor />
          </ProtectedRoute>
        }
      />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}

export default App;