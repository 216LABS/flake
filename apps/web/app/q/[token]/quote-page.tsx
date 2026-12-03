'use client';

import { Button, Card, Input, Label } from '@flake/ui';
import { Elements, PaymentElement, useElements, useStripe } from '@stripe/react-stripe-js';
// The pure entry loads Stripe.js only when a card form opens; the plain import injects it on every quote view.
import { loadStripe } from '@stripe/stripe-js/pure';
import { useState } from 'react';
import { api, money, phone as fmtPhone } from '@/lib/client';
import { billedBy, paymentText, priceText } from '@/lib/scope';
import { MapView, type TileLayers } from '@/components/map-view';

const PIN = { stake: ['Stake', '#2563eb'], pile: ['Snow pile', '#64748b'], ada: ['Accessible parking', '#0284c7'], entrance: ['Entrance', '#16a34a'], hazard: ['Hazard', '#dc2626'], other: ['Marked spot', '#7c3aed'] } as Record<string, [string, string]>;

/** The lot as the crew sees it: the plowed area, the walks and the marked spots, with the sizes the price is for. */
function LotMap({ lot, layers }: { lot: any; layers: TileLayers }) {
  const pins = (lot.pins ?? []) as { kind: string; lat: number; lon: number }[];
  const kinds = [...new Set(pins.map((p) => p.kind))];
  const facts = [lot.area_sqft ? `${Number(lot.area_sqft).toLocaleString()} sq ft plowed` : null, lot.walk_lf ? `${Number(lot.walk_lf).toLocaleString()} ft of walks` : null].filter(Boolean);
  return (
    <div className="mt-3" data-testid="quote-lot-map">
      {lot.lat != null && lot.lon != null ? (
        <MapView layers={layers} base="satellite" center={{ lat: lot.lat, lon: lot.lon }} zoom={19} className="h-56" polygon={lot.polygons ?? null}
          pins={pins.map((p, i) => ({ id: `${p.kind}-${i}`, lat: p.lat, lon: p.lon, color: (PIN[p.kind] ?? PIN.other!)[1], label: (PIN[p.kind] ?? PIN.other!)[0] }))}
          legend={[...(lot.polygons ? [{ color: '#0284c7', label: 'Plowed area' }] : []), ...kinds.map((k) => ({ color: (PIN[k] ?? PIN.other!)[1], label: (PIN[k] ?? PIN.other!)[0] }))]} />
      ) : null}
      {facts.length ? <p className="mt-2 text-sm" data-testid="quote-lot-size">{facts.join(' · ')}</p> : null}
    </div>
  );
}

export function QuotePage({ token, quote, layers }: { token: string; quote: any; layers: TileLayers }) {
  const [name, setName] = useState('');
  const [agree, setAgree] = useState(false);
  const [sms, setSms] = useState(false);
  // The customer opts in; nothing is ticked for them (issue 94).
  const [emailOk, setEmailOk] = useState(false);
  const [phone, setPhone] = useState(quote.customer.phone ?? '');
  // Every lot on this link (issue 101): one signature covers them all.
  const lots: { site: any; contract: any }[] = quote.lots ?? [{ site: quote.site, contract: quote.contract }];
  const many = lots.length > 1;
  const [accepted, setAccepted] = useState(lots.every((l) => l.contract.status === 'accepted'));
  const [error, setError] = useState<string | null>(null);
  const [paid, setPaid] = useState(quote.has_payment_method);
  const [sending, setSending] = useState(false);
  const [declined, setDeclined] = useState(lots.some((l) => l.contract.status === 'declined'));
  const [declining, setDeclining] = useState(false);
  const [reason, setReason] = useState('');
  const terms = [...new Set(lots.map((l) => l.contract.terms_md).filter(Boolean))] as string[];
  const billed = billedBy(lots.map((l) => l.contract));
  const acceptedName = lots.find((l) => l.contract.accepted_name)?.contract.accepted_name;
  return (
    <main className="mx-auto max-w-2xl px-4 py-8">
      {quote.company_logo ? <img src={quote.company_logo} alt={`${quote.company} logo`} className="mb-2 max-h-16 max-w-48 object-contain" data-testid="company-logo" /> : null}
      <p className="font-display text-lg font-semibold text-ink">{quote.company}</p>
      <h1 className="mt-1 text-4xl font-semibold leading-tight tracking-tight">Snow service for {many ? `${lots.length} properties` : lots[0]!.site.label}</h1>
      {many ? <p className="text-sm text-muted">Season {lots[0]!.contract.season}. One signature covers them all.</p> : <p className="text-sm text-muted">{lots[0]!.site.address}</p>}
      <Card className="mt-4">
        {lots.map((l, n) => (
          <section key={l.contract.id} className={n ? 'mt-4 border-t border-line-faint pt-4' : ''} data-testid="quote-lot">
            {many ? <><h2 className="font-semibold">{l.site.label}</h2><p className="text-sm text-muted">{l.site.address}</p></> : <h2 className="font-semibold">Scope and price, season {l.contract.season}</h2>}
            <LotMap lot={l.site} layers={layers} />
            <ul className="mt-2 space-y-1 text-sm">
              {l.contract.services.map((s: any, i: number) => (
                <li key={i} data-testid="scope-line"><b className="capitalize">{s.service}</b>: {s.service === 'salt' && l.contract.salt_pricing ? `${money(l.contract.salt_pricing.amount_cents)} per ${l.contract.salt_pricing.unit === 'bag50lb' ? '50 lb bag' : l.contract.salt_pricing.unit}` : priceText(s.pricing, l.contract.season, l.contract.prior)}{s.trigger_in === 0 ? '. Starts with any measurable snow.' : s.trigger_in != null ? `. Starts at ${s.trigger_in}" of snow.` : ''}</li>
              ))}
            </ul>
            {many && l.contract.status === 'accepted' ? <p className="mt-1 text-sm text-ok-ink">Signed.</p> : null}
          </section>
        ))}
        {quote.salt_surcharge && lots.some((l: any) => l.contract.services.some((s: any) => s.service === 'salt')) ? <p className="mt-4 text-sm" data-testid="surcharge-line"><b>Salt surcharge</b>: {money(quote.salt_surcharge.amount_cents)} {quote.salt_surcharge.per === 'ton' ? 'per ton' : quote.salt_surcharge.per === 'bag50lb' ? 'per 50 lb bag' : 'per salting'} of salt used, from {quote.salt_surcharge.from}{quote.salt_surcharge.until ? ` to ${quote.salt_surcharge.until}` : ''}, because salt costs much more this season. It shows as its own line on each bill.</p> : null}
        <p className="mt-4 text-sm" data-testid="payment-line"><b>Payment</b>: {paymentText(quote.customer.billing_mode, quote.company, quote.payments_ready, billedBy(lots.map((l) => l.contract)), quote.pay_instructions)}</p>
        {terms.map((t, i) => <div key={i}><h3 className="mt-3 text-sm font-semibold">Terms{terms.length > 1 ? ` (${lots.filter((l) => l.contract.terms_md === t).map((l) => l.site.label).join(', ')})` : ''}</h3><p className="mt-1 whitespace-pre-wrap text-sm text-ink-2">{t}</p></div>)}
      </Card>
      {declined && !accepted ? (
        <Card className="mt-4 border-line bg-tint" data-testid="declined">
          <p className="font-medium">You declined this quote. {quote.company} has been told.</p>
          <p className="mt-1 text-sm text-ink-2">Changed your mind? You can still accept it below while the link works.</p>
        </Card>
      ) : null}
      {accepted ? (
        <Card className="mt-4 border-ok-line bg-ok-tint" data-testid="accepted">
          <p className="font-medium">Accepted{acceptedName ? ` by ${acceptedName}` : ''}. Thank you.</p>
          {(() => {
            const plow = lots[0]!.contract.services.find((x: any) => x.service === 'plow');
            const when = plow?.trigger_in === 0 ? 'with any measurable snow' : plow?.trigger_in != null ? `when snow reaches ${plow.trigger_in}"` : null;
            return <p className="mt-1 text-sm" data-testid="accepted-what-next">You&apos;re on {quote.company}&apos;s list for the {lots[0]!.contract.season} season.{when ? ` They come ${when}` : ''}{when ? ', and' : ' They'} keep a record of every visit with photos you can see any time.</p>;
          })()}
        </Card>
      ) : (
        <Card className="mt-4">
          <h2 className="font-semibold">Accept</h2>
          <Label className="mt-3" htmlFor="sig">Type your full name</Label>
          <Input id="sig" value={name} onChange={(e) => setName(e.target.value)} data-testid="sign-name" />
          <label className="mt-3 flex items-start gap-2 text-sm"><input type="checkbox" className="mt-1" checked={agree} onChange={(e) => setAgree(e.target.checked)} data-testid="agree" /> I agree to this scope, price and these terms, and my typed name is my signature.</label>
          <h3 className="mt-4 text-sm font-semibold">Service updates (optional)</h3>
          <label className="mt-2 flex items-start gap-2 text-sm"><input type="checkbox" className="mt-1" checked={sms} onChange={(e) => setSms(e.target.checked)} data-testid="consent-sms" /> {quote.consent_text}</label>
          {sms ? <div className="mt-2"><Label htmlFor="ph">Mobile number</Label><Input id="ph" value={phone} type="tel" placeholder="216-555-0123" onChange={(e) => setPhone(e.target.value)} /></div> : null}
          <label className="mt-2 flex items-start gap-2 text-sm"><input type="checkbox" className="mt-1" checked={emailOk} onChange={(e) => setEmailOk(e.target.checked)} data-testid="consent-email" /> Email me service updates.</label>
          {error ? <p className="mt-2 text-sm text-danger" role="alert" data-testid="accept-error">{error}</p> : null}
          {/* Never greyed out with no reason: a tap says what's missing (customer-and-driver pass, Nov 23). */}
          <Button variant="accent" className="mt-4 w-full" disabled={sending} data-testid="accept" onClick={async () => {
            setError(null);
            if (name.trim().length < 2) {
              setError('Type your full name above to sign.');
              document.getElementById('sig')?.focus();
              return;
            }
            if (!agree) return setError('Tick the box to agree to the scope, price and terms.');
            setSending(true);
            try {
              await api(`/api/q/${token}/accept`, { body: { name, agree, consentSms: sms, consentEmail: emailOk, phone_e164: phone || null } });
              setAccepted(true);
            } catch (e) {
              setError((e as Error).message);
            } finally {
              setSending(false);
            }
          }}>{sending ? 'Saving your signature...' : many ? `Accept all ${lots.length}` : 'Accept quote'}</Button>
          {/* Saying no is a real answer, so the office isn't left waiting (issue 59). */}
          {!declined ? (
            declining ? (
              <div className="mt-6 border-t border-line-faint pt-4">
                <Label htmlFor="decline-reason">Anything you&apos;d like {quote.company} to know? (optional)</Label>
                <textarea id="decline-reason" maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} className="mt-1 block w-full rounded-md border border-line p-2 text-base" rows={3} data-testid="decline-reason" />
                <div className="mt-3 flex flex-wrap gap-2">
                  <Button variant="outline" disabled={sending} data-testid="decline-send" onClick={async () => {
                    setError(null);
                    setSending(true);
                    try {
                      await api(`/api/q/${token}/decline`, { body: { reason: reason.trim() || null } });
                      setDeclined(true);
                      setDeclining(false);
                    } catch (e) {
                      setError((e as Error).message);
                    } finally {
                      setSending(false);
                    }
                  }}>Decline quote</Button>
                  <Button variant="ghost" onClick={() => setDeclining(false)}>Keep it open</Button>
                </div>
              </div>
            ) : <Button variant="ghost" className="mt-3 w-full" data-testid="decline" onClick={() => setDeclining(true)}>No thanks, decline this quote</Button>
          ) : null}
        </Card>
      )}
      {accepted && quote.payments_ready && quote.customer.billing_mode !== 'manual' ? (
        paid ? <Card className="mt-4" data-testid="payment-saved"><p className="text-sm">Payment method saved. {billed.seasonal && !billed.perStorm ? "You're charged once for each installment." : "You're only charged after a storm, for the service you got."}</p></Card> : <PaymentSetup billed={billed} token={token} onSaved={() => setPaid(true)} />
      ) : null}
      {accepted && !quote.payments_ready ? (
        <Card className="mt-4" data-testid="accepted-next"><p className="text-sm">What happens next: {quote.company} bills you {billed.seasonal && !billed.perStorm ? 'for each installment' : 'after each storm, for the service you got'}.{quote.pay_instructions ? ` How to pay: ${quote.pay_instructions.replace(/\s+/g, ' ').trim()}` : ''}</p></Card>
      ) : null}
      {quote.company_phone || quote.company_email ? (
        <p className="mt-6 text-center text-sm text-ink-2" data-testid="quote-contact">
          Questions about this quote? {quote.company_phone ? <a className="font-medium underline underline-offset-2" href={`tel:${quote.company_phone}`}>Call {fmtPhone(quote.company_phone)}</a> : null}{quote.company_phone && quote.company_email ? ' or ' : ''}{quote.company_email ? <a className="font-medium underline underline-offset-2" href={`mailto:${quote.company_email}`}>email {quote.company}</a> : null}.
        </p>
      ) : null}
      <p className="mt-8 text-center text-xs text-muted">Quotes and service records by Flake</p>
    </main>
  );
}

function PaymentSetup({ token, onSaved, billed }: { token: string; onSaved: () => void; billed: { perStorm: boolean; seasonal: boolean } }) {
  const [si, setSi] = useState<{ clientSecret: string; publishableKey: string | null; stripeAccount: string; mock: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const start = async () => {
    setError(null);
    try {
      setSi(await api(`/api/q/${token}/setup-intent`, { method: 'POST' }));
    } catch (e) {
      setError((e as Error).message);
    }
  };
  return (
    <Card className="mt-4">
      <h2 className="font-semibold">Card or bank account on file</h2>
      <p className="mt-1 text-sm text-muted">Bank account is often cheapest for the company. {billed.seasonal && !billed.perStorm ? "You're charged once for each installment." : billed.seasonal ? "You're charged after each storm, and monthly for seasonal prices." : "You're charged only after each storm."}</p>
      {!si ? <Button className="mt-3" onClick={() => void start()} data-testid="add-payment">Add payment method</Button> : si.mock ? <MockElement token={token} onSaved={onSaved} /> : (
        <Elements stripe={loadStripe(si.publishableKey!, { stripeAccount: si.stripeAccount })} options={{ clientSecret: si.clientSecret }}><LiveElement onSaved={onSaved} /></Elements>
      )}
      {error ? <p className="mt-2 text-sm text-danger" role="alert">{error}</p> : null}
    </Card>
  );
}

function MockElement({ token, onSaved }: { token: string; onSaved: () => void }) {
  const [card, setCard] = useState('4242424242424242');
  const [busy, setBusy] = useState(false);
  const save = async (body: Record<string, unknown>) => {
    setBusy(true);
    try {
      await api(`/api/q/${token}/mock-confirm`, { body });
      onSaved();
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="mt-3 rounded-md border border-warn-line bg-warn-tint p-3">
      <p className="text-xs text-warn-ink">Mock payment form. No real card is used. A number ending 0002 will decline later.</p>
      <Label className="mt-2" htmlFor="card">Test card number</Label>
      <Input id="card" value={card} onChange={(e) => setCard(e.target.value)} data-testid="mock-card" />
      <div className="mt-2 flex gap-2">
        <Button disabled={busy} onClick={() => void save({ card })} data-testid="mock-save">Save card</Button>
        <Button variant="outline" disabled={busy} onClick={() => void save({ bank: true })}>Use test bank account</Button>
      </div>
    </div>
  );
}

function LiveElement({ onSaved }: { onSaved: () => void }) {
  const stripe = useStripe();
  const elements = useElements();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <div className="mt-3">
      <PaymentElement />
      {error ? <p className="mt-2 text-sm text-danger" role="alert">{error}</p> : null}
      <Button className="mt-3" disabled={!stripe || busy} onClick={async () => {
        if (!stripe || !elements) return;
        setBusy(true);
        setError(null);
        // A second tap while the bank or card is being checked would try to save it twice.
        const { error: err } = await stripe.confirmSetup({ elements, confirmParams: { return_url: location.href }, redirect: 'if_required' });
        setBusy(false);
        if (err) setError(err.message ?? 'That did not go through.');
        else onSaved();
      }}>{busy ? 'Saving...' : 'Save'}</Button>
    </div>
  );
}
