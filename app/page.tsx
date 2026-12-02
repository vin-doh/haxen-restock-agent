import Link from "next/link";

export default function Home() {
  return (
    <>
      <section className="hero">
        <div className="tags">
          <span className="tag">Celo mainnet</span>
          <span className="tag">Mento · USDC → GHSm (cedis)</span>
          <span className="tag">Altana smart agentic wallet</span>
          <span className="tag">ERC-8004 · ERC-8021</span>
        </div>
        <h1>Say what you need. Tap Pay. The supplier gets cedis.</h1>
        <p>
          Built for pharmacies in Ghana. The pharmacist tells the agent what to order on Telegram, typed or as a voice note, or the agent
          spots low stock itself. It prices the order in cedis, asks the owner, and only after they tap Pay converts dollars to the cedi
          stablecoin (GHSm) on Mento and pays the supplier on Celo. No wallet screens, no exchange: the agent works from a wallet the owner
          controls, inside limits the chain enforces.
        </p>
        <div className="row">
          <Link className="btn btn-primary" href="/demo">Try it: send the agent an order →</Link>
          <Link className="btn btn-ghost" href="/live">Live on Celo</Link>
        </div>
        <div className="tg hero-chat" aria-label="Example conversation with the agent on Telegram">
          <div className="tg-mine">🎙 &ldquo;Order eight ORS sachets and five paracetamol.&rdquo;</div>
          <div className="tg-bubble">
            <div className="tg-from">HaxenMed Restock Agent</div>
            <div style={{ whiteSpace: "pre-wrap" }}>{"🎙 I heard: \"Order 8 ORS sachets and 5 paracetamol.\"\n\n• 8 × ORS sachet: 20 GHSm\n• 5 × Paracetamol 500mg strip: 15 GHSm\nTotal: 35 GHSm\n\nPay this order?"}</div>
            <div className="tg-buttons">
              <span className="tg-btn tg-picked">✅ Pay</span>
              <span className="tg-btn">❌ Don&apos;t pay</span>
            </div>
          </div>
          <div className="tg-bubble">
            <div className="tg-from">HaxenMed Restock Agent</div>
            Paid: 35 GHSm to the supplier&apos;s own wallet, with a Celoscan link.
          </div>
        </div>
        <p style={{ color: "var(--muted)", fontSize: 13, marginTop: 8 }}>
          An example of the real Telegram flow. Voice notes are turned into text on the owner&apos;s own computer; nothing is paid without the
          owner&apos;s tap.
        </p>
      </section>

      <section>
        <h2>What it does</h2>
        <div className="grid">
          <div className="card"><div className="step-n">1</div><h3>Hears the order, or reads stock</h3><p>The owner says or types what they need, matched word by word against the pharmacy&apos;s catalogue; anything unclear is asked back. Or it reads stock levels from HaxenMed, the pharmacy system we run for pharmacies in Ghana.</p></div>
          <div className="card"><div className="step-n">2</div><h3>Plans the reorder</h3><p>Anything at or below its reorder point gets enough whole cartons to cover the supplier's lead time plus two weeks. Every line says why.</p></div>
          <div className="card"><div className="step-n">3</div><h3>Converts on Mento</h3><p>Swaps just enough USDC to Ghana cedis (GHSm) on Mento that even the worst allowed price covers the invoice. Swaps that point at an unknown contract are refused.</p></div>
          <div className="card"><div className="step-n">4</div><h3>Pays and reconciles</h3><p>Cedis go to the supplier's own wallet. Then the agent checks its books against the chain and flags anything it can't explain.</p></div>
        </div>
      </section>

      <section>
        <h2>The owner stays in control</h2>
        <p className="lead">The agent never holds the wallet's key. It holds a session key the owner granted, and the chain refuses anything outside it.</p>
        <div className="grid">
          <div className="card"><h3>Non-custodial wallet</h3><p>An Altana smart agentic wallet. The owner's key controls it; Altana holds no keys.</p></div>
          <div className="card"><h3>Daily caps, allowlist, expiry</h3><p>The session key can only approve USDC, call Mento's Router, and transfer cedis or USDC, up to a daily cap per token, until it expires.</p></div>
          <div className="card"><h3>Off in one transaction</h3><p>The owner revokes the key with one transaction. After that, every call the agent makes is refused onchain.</p></div>
          <div className="card"><h3>Its own limits too</h3><p>Per-order and per-run limits stop the agent before it even asks for a quote.</p></div>
        </div>
      </section>

      <section>
        <h2>Built like a payments backend</h2>
        <div className="grid">
          <div className="card"><h3>Double-entry ledger</h3><p>Every movement balances to zero per currency. Integer token units, never floats. Postings can't be edited or deleted.</p></div>
          <div className="card"><h3>Never pays twice</h3><p>The purchase order id is the idempotency key. Re-running, retrying or crashing can't create a second payment.</p></div>
          <div className="card"><h3>Recovers by asking</h3><p>After a crash, it searches the chain for the swap and the transfer, and only counts a swap that spent exactly its own dollars. It waits for confirmations before deciding anything never happened.</p></div>
          <div className="card"><h3>Reconciles with the chain</h3><p>Books owner deposits and relay fees, matches every payment, checks the attribution tag, and flags money that left without the agent sending it.</p></div>
        </div>
        <p style={{ marginTop: 18 }}>
          <Link className="btn btn-primary" href="/demo">See it handle a crash →</Link>
        </p>
      </section>
    </>
  );
}
