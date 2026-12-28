import { useEffect, useState, type FormEvent } from "react";
import { api, ApiError, errorMessage, logIn, openDemo, readToken, type DemoStatus, saveToken, sessionExpiredEvent, type LoginResult, type Session } from "./api";
import { PageTitle, ResourceNotice } from "./dashboard";
import { dateLabel, useResource } from "./resources";
import { PaymentBoard, Overview } from "./components/Payments";
import { LedgerExplorer, Reconciliation } from "./components/OpsDashboard";
import { Gateways, Chaos, SystemHealth } from "./components/ObservabilityConsole";
import { Guide } from "./components/Guide";
import { Webhooks, Credentials } from "./components/Management";
import "./App.css";

const pages = [
  { route: "/", label: "Overview", icon: "◈", section: "Operations" },
  { route: "/payments", label: "Payments", icon: "↔", section: "Operations" },
  { route: "/ledger", label: "Ledger", icon: "▤", section: "Operations" },
  { route: "/reconciliation", label: "Reconciliation", icon: "✓", section: "Operations" },
  { route: "/gateways", label: "Gateways", icon: "◇", section: "Infrastructure" },
  { route: "/webhooks", label: "Webhooks", icon: "↗", section: "Infrastructure" },
  { route: "/chaos", label: "Chaos testing", icon: "ϟ", section: "Infrastructure" },
  { route: "/health", label: "System health", icon: "⌁", section: "Infrastructure" },
  { route: "/credentials", label: "API credentials", icon: "⊛", section: "Administration" },
  { route: "/guide", label: "Guide", icon: "?", section: "Help" },
] as const;
type Route = typeof pages[number]["route"];

function routeFromLocation(): Route {
  const path = window.location.pathname.replace(/\/$/, "") || "/";
  return pages.find(page => page.route === path)?.route ?? "/";
}

function Brand() {
  return <div className="brand"><span className="brand-mark" aria-hidden="true">A</span><span>AetherPay</span></div>;
}

function SignIn({ onSignIn, expired, logoutError }: { onSignIn: (session: Session) => void; expired: boolean; logoutError: string }) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const demo = useResource<DemoStatus>("/api/demo").data;

  async function enter(open: () => Promise<LoginResult>) {
    setBusy(true);
    setError("");
    try {
      const { token, ...session } = await open();
      saveToken(token);
      setPassword("");
      onSignIn(session);
    } catch (error) {
      setError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  return <main className="signin">
    <section className="signin-brand">
      <Brand />
      <div><h1>Payment operations console</h1>
        <p>Manage simulated payments, inspect the journal, and monitor every gateway and webhook from one console.</p></div>
      <span className="environment"><span/> Sandbox environment</span>
    </section>
    <section className="signin-main" aria-labelledby="signin-title">
      <form onSubmit={(event: FormEvent) => { event.preventDefault(); void enter(() => logIn(username, password)); }} className="signin-form">
        <p className="eyebrow">AetherPay console</p><h2 id="signin-title">Sign in</h2>
        <p>Use your dashboard administrator credentials.</p>
        {expired && <p role="status" className="notice">Your session expired. Sign in to continue.</p>}
        <ResourceNotice error={logoutError}/>
        <label>Username<input autoComplete="username" required value={username} onChange={event => setUsername(event.target.value)} readOnly={busy} /></label>
        <label>Password<input type="password" autoComplete="current-password" required value={password} onChange={event => setPassword(event.target.value)} readOnly={busy} /></label>
        <button type="submit" className="button" disabled={busy}>{busy ? "Signing in…" : "Sign in"}</button>
        <ResourceNotice error={error}/>
        {demo?.enabled && <div className="demo-entry"><h3>Just looking?</h3>
          <p>Open a private sandbox with sample payments. No account needed. It expires after {demo.hours} hours.</p>
          <button type="button" className="button button--secondary" disabled={busy} onClick={() => void enter(openDemo)}>Explore the live demo</button></div>}
      </form>
    </section>
  </main>;
}

export default function App() {
  const [session, setSession] = useState<Session | null>(null);
  const [checking, setChecking] = useState(() => Boolean(readToken()));
  const [expired, setExpired] = useState(false);
  const [route, setRoute] = useState(routeFromLocation);
  const [paymentId, setPaymentId] = useState(() => new URLSearchParams(location.search).get("payment") ?? "");
  const [navigationOpen, setNavigationOpen] = useState(false);
  const [logoutError, setLogoutError] = useState("");

  useEffect(() => {
    function expiredSession() {
      setSession(null);
      setChecking(false);
      setExpired(true);
    }
    function locationChanged() {
      setRoute(routeFromLocation());
      setPaymentId(new URLSearchParams(location.search).get("payment") ?? "");
      setNavigationOpen(false);
    }
    const controller = new AbortController();
    window.addEventListener(sessionExpiredEvent, expiredSession);
    window.addEventListener("popstate", locationChanged);
    if (readToken()) {
      api<Session>("/api/auth/session", { signal: controller.signal })
        .then(data => { if (!controller.signal.aborted) setSession(data); })
        .catch(() => { if (!controller.signal.aborted) saveToken(""); })
        .finally(() => { if (!controller.signal.aborted) setChecking(false); });
    }
    return () => {
      controller.abort();
      window.removeEventListener(sessionExpiredEvent, expiredSession);
      window.removeEventListener("popstate", locationChanged);
    };
  }, []);

  function navigate(next: Route, id = "") {
    const nextUrl = id ? next + "?payment=" + encodeURIComponent(id) : next;
    if (nextUrl !== location.pathname + location.search) history.pushState(null, "", nextUrl);
    setRoute(next);
    setPaymentId(id);
    setNavigationOpen(false);
    if (next !== route) window.scrollTo({ top: 0 });
  }

  function logout() {
    const revocation = api("/api/auth/session", { method: "DELETE" });
    saveToken("");
    setSession(null);
    setExpired(false);
    setLogoutError("");
    void revocation.catch(error => {
      if (readToken() || (error instanceof ApiError && error.status === 401)) return;
      setLogoutError("Signed out in this tab. The API could not confirm session revocation.");
    });
  }

  if (checking) return <main className="loading-layout"><Brand/><ResourceNotice loading /></main>;
  if (!session) return <SignIn expired={expired} logoutError={logoutError} onSignIn={active => { setSession(active); setExpired(false); setLogoutError(""); }} />;

  const demo = session.role === "demo";
  const faults = demo || session.role === "system_admin";
  const dashboard = {
    "/": <Overview onPayment={id => navigate("/payments", id)} onAll={() => navigate("/payments")} />,
    "/payments": <PaymentBoard selection={paymentId} onSelect={id => navigate("/payments", id)} onLedger={id => navigate("/ledger", id)} />,
    "/ledger": <LedgerExplorer key={paymentId} selection={paymentId} onPayment={id => navigate("/payments", id)} />,
    "/reconciliation": <Reconciliation />,
    "/gateways": <Gateways writable={faults}/>,
    "/webhooks": <Webhooks demo={demo}/>,
    "/chaos": faults ? <Chaos writable/> : <PageTitle eyebrow="Infrastructure" title="Chaos testing" description="System administrator access is required."/>,
    "/health": <SystemHealth />,
    "/credentials": <Credentials />,
    "/guide": <Guide demo={demo} chaos={faults} onNavigate={navigate}/>,
  };

  return <div className="console-layout">
    <a className="skip-link" href="#content">Skip to content</a>
    <aside className="sidebar">
      <div className="sidebar-brand">
        <Brand />
        <button className="button button--quiet mobile-nav-toggle" type="button" aria-controls="dashboard-nav" aria-expanded={navigationOpen}
          onClick={() => setNavigationOpen(open => !open)}>{navigationOpen ? "Close menu" : "Menu"}</button>
      </div>
      <nav id="dashboard-nav" className={navigationOpen ? "navigation navigation--open" : "navigation"} aria-label="Dashboard">
        {(["Operations", "Infrastructure", "Administration", "Help"] as const).map(section => <div className="nav-group" key={section}>
          <p>{section}</p>
          {pages.filter(page => page.section === section && (page.route !== "/chaos" || faults)).map(page => <a key={page.route} href={page.route} aria-current={route === page.route ? "page" : undefined}
            onClick={event => {
              if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.button !== 0) return;
              event.preventDefault();
              navigate(page.route);
            }}>
            <span className="nav-icon" aria-hidden="true">{page.icon}</span>{page.label}
          </a>)}
        </div>)}
      </nav>
      <div className="sidebar-footer"><span className="environment"><span/> Sandbox environment</span></div>
    </aside>
    <div className="workspace">
      <header className="toolbar">
        <span className="toolbar-path">Console <span aria-hidden="true">/</span> {pages.find(page => page.route === route)?.label}</span>
        <div className="toolbar-session">
          <div className="session-identity" title={session.expiresAt ? "Session expires " + dateLabel(session.expiresAt) : undefined}><strong>{session.username ?? session.merchantId}</strong>
            {session.username && <small>{session.merchantId}</small>}</div>
          <button type="button" className="button button--secondary" onClick={logout}>Sign out</button>
        </div>
      </header>
      {demo && <div className="demo-banner"><strong>Demo sandbox</strong>
        <span>Simulated gateways and sample data. No real money moves.{session.expiresAt && ` Expires ${dateLabel(session.expiresAt)}.`}</span>
        {route !== "/guide" && <button type="button" className="text-button" onClick={() => navigate("/guide")}>Open the guide</button>}</div>}
      <main id="content" className="workspace-content">
        {dashboard[route] ?? <PageTitle eyebrow="Console" title="Page unavailable" description="Choose a section from the navigation."/>}
      </main>
    </div>
  </div>;
}

