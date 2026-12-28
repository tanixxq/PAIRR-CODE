import { Navigate } from "react-router-dom";
import { useAuth } from "../Hooks/useAuth.js";

function ProtectedRoute({ children }) {
  const { isLoggedIn } = useAuth();

  if (!isLoggedIn) {
    return <Navigate to="/login" replace />;
  }

  return children;
}

export default ProtectedRoute;