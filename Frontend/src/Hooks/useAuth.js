import { useContext } from "react";
import { AuthContext } from "../Context/authContextObject.js";

export function useAuth() {
  return useContext(AuthContext);
}
