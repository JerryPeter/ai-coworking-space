// Entry for the public read-only page /live (separate Vite input from the dashboard).
// Must stay free of the authenticated client (src/api/client.ts), token handling and theme/roster code.
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../styles/tokens.css";
import "../styles/global.css";
import "../styles/components.css";
import "./live.css";
import LiveOffice from "./LiveOffice";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <LiveOffice />
  </StrictMode>,
);
