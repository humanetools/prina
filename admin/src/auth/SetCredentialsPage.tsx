/** First-run step of a hosted install (61-IMPL) — the owner arrives through the dashboard's one-time link and
 *  picks the ID and password they will sign in with from now on: here directly, or when connecting an assistant.
 *  No current password is asked — nobody was ever told one. */
import { useState, type FormEvent } from "react";
import { api, ApiError } from "../api/client";
import { branding } from "../branding";
import { BrandLogo } from "../components/common/BrandLogo";
import { useAuth } from "./AuthProvider";

export function SetCredentialsPage({ currentUsername }: { currentUsername: string }) {
  const { refresh, logout } = useAuth();
  const [username, setUsername] = useState(currentUsername);
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    if (username.trim().length < 2) return setError("Choose an ID of 2 or more characters");
    if (password.length < 8) return setError("Use 8 or more characters for the password");
    if (password !== confirm) return setError("The passwords do not match");
    setBusy(true);
    try {
      await api("/api/auth/credentials", { method: "POST", body: { username: username.trim(), password } });
      await refresh();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not save");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="login-screen">
      <div className="login-wrap">
        <div className="login-card">
          <div className="login-band">
            <BrandLogo size="5.2rem" variant="boxless" />
            <span className="login-band-word">{branding.name}</span>
          </div>
          <form className="login-form" onSubmit={(e) => void submit(e)}>
            <p className="login-note">
              Set your ID and password. You will use them to sign in at this address directly and when you connect an assistant — the dashboard keeps opening this project without them.
            </p>
            <div className="login-fields">
              <label className="login-field">
                <span>ID</span>
                <input value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" autoCapitalize="none" spellCheck={false} required />
              </label>
              <label className="login-field">
                <span>Password (8+ characters)</span>
                <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" required />
              </label>
              <label className={error ? "login-field invalid" : "login-field"}>
                <span>Confirm password</span>
                <input type="password" value={confirm} onChange={(e) => setConfirm(e.target.value)} autoComplete="new-password" required />
              </label>
            </div>
            {error && <div className="login-error">{error}</div>}
            <button className="btn btn-primary btn-block login-submit" disabled={busy}>
              {busy ? "Saving…" : "Save and continue"}
            </button>
            <button type="button" className="btn btn-ghost btn-block" onClick={() => void logout()}>Sign out</button>
          </form>
        </div>
      </div>
    </div>
  );
}
