import { PageTitle } from "../dashboard";

export type GuideRoute = "/" | "/payments" | "/ledger" | "/reconciliation" | "/gateways" | "/webhooks" | "/chaos" | "/health";
const steps: { route: GuideRoute; link: string; title: string; text: string }[] = [
  { route: "/payments", link: "Open payments", title: "Run a payment end to end", text: "Create a payment, authorize it, capture it, then refund part of it. The lifecycle history shows each event, gateway call and journal as it is recorded." },
  { route: "/payments", link: "Open payments", title: "Recover an unknown outcome", text: "Authorize a new payment with the “Simulated unknown outcome” instrument. The API saves the gateway result but reports no outcome. Resume the operation to finish it without a second gateway call." },
  { route: "/chaos", link: "Open chaos testing", title: "Watch failover and a circuit breaker", text: "Run the failover demonstration. Payments keep succeeding on another gateway while the STRIPE circuit opens." },
  { route: "/ledger", link: "Open ledger", title: "Check the double-entry ledger", text: "Compare balances by currency. Every journal balances, and the database rejects edits and deletions." },
  { route: "/reconciliation", link: "Open reconciliation", title: "Reconcile a settlement feed", text: "Open the seeded USD run to see four kinds of discrepancy, or load a simulated feed built from your captures and run your own." },
  { route: "/webhooks", link: "Open webhooks", title: "Inspect webhook delivery", text: "Three built-in receivers accept, briefly fail, or reject signed events. Retry a pending delivery or replay a dead letter." },
];

export function Guide({ demo, chaos, onNavigate }: { demo: boolean; chaos: boolean; onNavigate: (route: GuideRoute) => void }) {
  return <>
    <PageTitle eyebrow="Help" title="Guide" description="A short tour of what AetherPay does and how to test it."/>
    <div className="guide-grid">{steps.filter(step => chaos || step.route !== "/chaos").map(step => <section className="panel" key={step.title}>
      <h2>{step.title}</h2><p>{step.text}</p>
      <button className="button button--secondary" type="button" onClick={() => onNavigate(step.route)}>{step.link}</button>
    </section>)}</div>
    <section className="panel"><div className="panel-header"><div><h2>What is simulated</h2></div></div>
      <ul className="guide-list">
        <li>STRIPE, ADYEN and CHECKOUT are local simulators. No request reaches a card network and no money moves.</li>
        <li>Never enter real card details. Payments use the listed test instruments only.</li>
        <li>The payment records, ledger, idempotency, outbox, webhook signing and reconciliation run on a real PostgreSQL database.</li>
        <li>Webhooks are delivered at least once, so receivers should ignore repeated event IDs.</li>
        <li>Fault settings and circuit state live in the API process and reset when it restarts.</li>
        {demo && <li>Your sandbox is private to this browser tab and expires automatically. Its seeded history was generated when you opened it.</li>}
      </ul>
    </section>
  </>;
}
