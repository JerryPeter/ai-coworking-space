// Loads the agent roster and UI locale (GET /api/team) once per token and applies them before the views render.
// On any failure the bundled generic roster (config/agents.example.json) and the default locale stay in effect.
import { useEffect, useState } from "react";
import { apiGet } from "../api/client";
import { setServerLocale } from "../i18n";
import { applyTeamConfig, type TeamResponse } from "./agents";

export function useTeamConfig(token: string | null): boolean {
  const [loadedFor, setLoadedFor] = useState<string | null>(null);
  useEffect(() => {
    if (!token) return;
    let live = true;
    apiGet<TeamResponse>("/api/team")
      .then((cfg) => {
        if (!live) return;
        applyTeamConfig(cfg);
        setServerLocale(cfg.locale);
        if (cfg.warnings?.length) console.warn("Agent roster config warnings:", cfg.warnings);
      })
      .catch((e) => { if (live) console.warn("GET /api/team failed; using the bundled generic roster:", e); })
      .finally(() => { if (live) setLoadedFor(token); });
    return () => { live = false; };
  }, [token]);
  return !!token && loadedFor === token;
}
