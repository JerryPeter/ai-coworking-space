// Token entry form. Shown when localStorage has no mc.token, or after any 401.
// The candidate token is validated against /api/agents before it is stored.
import { Box, CircleExclamationPoint, KeyRound } from "lucide-react";
import { useState, type FormEvent } from "react";
import { ApiError, apiGet, setToken } from "../../api/client";
import { t } from "../../i18n";

export function TokenForm({ expired = false }: { expired?: boolean }) {
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const token = value.trim();
    if (!token) { setError(t("common.token.enter")); return; }
    setBusy(true);
    setError(null);
    try {
      await apiGet("/api/agents", { token });
      setToken(token);
    } catch (err) {
      const status = err instanceof ApiError ? err.status : -1;
      setError(
        status === 401 ? t("common.token.rejected")
          : status === 0 ? t("common.shell.outage")
          : t("common.token.unexpected", { message: (err as Error).message }),
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="token-page">
      <form className="token-card" onSubmit={submit} noValidate>
        <div className="row" style={{ gap: 10 }}>
          <span className="brand-mark"><Box size={16} /></span>
          <span className="brand-name">Agent Control Center</span>
          <span className="brand-tag">v2</span>
        </div>
        <div>
          <div className="lg semibold row"><KeyRound size={18} className="muted" /> {t("common.token.required")}</div>
          <p className="sm secondary" style={{ marginTop: 4 }}>
            {expired
              ? t("common.token.expired")
              : t("common.token.needed")}
          </p>
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <label htmlFor="mc-token">MISSION_CONTROL_V2_API_TOKEN</label>
          <input
            id="mc-token"
            className="token-input"
            type="password"
            autoComplete="off"
            spellCheck={false}
            autoFocus
            value={value}
            aria-invalid={!!error}
            aria-describedby={error ? "mc-token-err" : "mc-token-hint"}
            onChange={(e) => setValue(e.target.value)}
          />
          {error ? (
            <div id="mc-token-err" className="field-error" role="alert"><CircleExclamationPoint size={12} /> {error}</div>
          ) : (
            <div id="mc-token-hint" className="xs muted">
              {t("common.token.storedBefore")}<code className="inline-code">mc.token</code>{t("common.token.storedAfter")}
            </div>
          )}
        </div>
        <button className="btn btn-primary" type="submit" disabled={busy} style={{ justifyContent: "center", height: 36 }}>
          {busy ? t("common.token.checking") : t("common.token.connect")}
        </button>
      </form>
    </div>
  );
}
