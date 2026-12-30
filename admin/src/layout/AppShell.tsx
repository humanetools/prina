/** 4-tier layout shell — 72px rail / 60px global top bar / Outlet (context panel + main) */
import { Navigate, Outlet, useLocation } from "react-router-dom";
import { adminEe } from "../ee-loader";
import { useLicense } from "../hooks/queries";
import { IconBar } from "./IconBar";
import { TopBar } from "./TopBar";

/** Unpatched warning banner (T8.3) — only when the release feed has a new patch */
function UpdateBanner() {
  const { data } = useLicense();
  const state = data?.state;
  if (!state?.updateAvailable || !state.latestPatch) return null;
  return (
    <div className={`update-banner${state.latestCritical ? " critical" : ""}`}>
      <span className="update-banner-dot" />
      {state.latestCritical
        ? `Critical patch v${state.latestPatch} is available — the updater applies it immediately when enabled.`
        : `Patch v${state.latestPatch} is available — the updater will apply it in the next update window.`}
    </div>
  );
}

/**
 * The page in view, unless it is a content section opened in a workspace that has none (a knowledge
 * base, 82-IMPL) — reached by a link or left over from the workspace that was open before.
 */
function Section() {
  const { pathname } = useLocation();
  // the hook identity is fixed per build, so calling it conditionally on adminEe is stable
  const own = adminEe?.useWorkspaceHome?.() ?? null;
  if (own && own.hideCore.some((p) => pathname === p || pathname.startsWith(`${p}/`))) return <Navigate to={own.home} replace />;
  return <Outlet />;
}

export function AppShell() {
  return (
    <div className="app-shell">
      <IconBar />
      <div className="app-body">
        <UpdateBanner />
        <TopBar />
        <div className="app-content">
          <Section />
        </div>
      </div>
    </div>
  );
}
