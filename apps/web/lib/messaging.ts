import { and, eq, inArray, push_subscription, serviceDb, short_link, sms_consent, sql, tenant } from '@flake/db';
import { emailFooter, inInvoiceHours, renderTemplate, type TemplateKey } from '@flake/core/messages';
import { localHm, nextInvoiceWindow } from '@flake/core/time';
import { baseUrl } from './env';
import { enqueue } from './jobs';
import { getProviders } from './providers';
import { shortCode } from './tokens';
import { log } from './log';

type TenantRow = typeof tenant.$inferSelect;

export async function shortLink(tenantId: string, target: string): Promise<string> {
  const code = shortCode();
  await serviceDb().insert(short_link).values({ code, tenant_id: tenantId, target });
  return `${baseUrl()}/s/${code}`;
}

/** Never text anyone without an opted-in consent row that hasn't been revoked. */
export async function hasSmsConsent(tenantId: string, phone: string): Promise<boolean> {
  const [row] = await serviceDb().select().from(sms_consent).where(and(eq(sms_consent.tenant_id, tenantId), eq(sms_consent.phone_e164, phone)));
  return Boolean(row?.opted_in_at) && !row?.opted_out_at;
}

/** SMS comes only from the tenant's own verified toll-free number. There is no shared Flake sender. */
export const canTextFrom = (t: TenantRow) => t.sms_status === 'approved' && Boolean(t.sms_sender);

/**
 * Flake sends email and texts for a company only after a platform admin turns sending on for it (issue 171). Every
 * company starts off, so a new signup, a QA company or a demo can't reach a real inbox or phone.
 */
export const outboundOn = (t: Pick<TenantRow, 'outbound_enabled'>) => t.outbound_enabled === true;

/** What a send that sending-off stopped looks like in the message log. */
const BLOCKED = 'blocked';

/**
 * Reserves the idempotency key first. A second caller with the same key sends nothing; a previous failure
 * may be retried. Returns the row id when this caller should send.
 */
async function reserve(t: TenantRow, channel: 'sms' | 'email' | 'push', to: string, template: string, body: string, key: string, related: Record<string, unknown> | null) {
  const rows = (await serviceDb().execute(sql`
    insert into message_log (tenant_id, channel, to_addr, template, body, related, status, idempotency_key)
    values (${t.id}, ${channel}, ${to}, ${template}, ${body}, ${related ? JSON.stringify(related) : null}::jsonb, 'sending', ${key})
    on conflict (tenant_id, idempotency_key) do update set status = 'sending', to_addr = excluded.to_addr, body = excluded.body
      where message_log.status in ('failed', 'blocked') or (message_log.status = 'sending' and message_log.created_at < now() - interval '5 minutes')
        -- A rejected address goes again only once it has been corrected.
        or (message_log.status = 'rejected' and message_log.to_addr <> excluded.to_addr)
    returning id`)) as unknown as { id: string }[];
  return rows[0]?.id ?? null;
}

async function finish(id: string, status: string, providerId: string | null) {
  await serviceDb().execute(sql`update message_log set status = ${status}, provider_id = ${providerId} where id = ${id}`);
}

export async function sendSms(t: TenantRow, opts: { to: string; template: TemplateKey; vars: Record<string, string | number>; key: string; related?: Record<string, unknown>; lang?: 'en' | 'es' }): Promise<boolean> {
  if (!canTextFrom(t) || !(await hasSmsConsent(t.id, opts.to))) return false;
  const body = renderTemplate(opts.template, opts.vars, opts.lang);
  const id = await reserve(t, 'sms', opts.to, opts.template, body, `sms:${opts.key}`, opts.related ?? null);
  if (!id) return false;
  // Logged, not sent, and never thrown: the storm or bill around it carries on (issue 171).
  if (!outboundOn(t)) return finish(id, BLOCKED, null).then(() => false);
  try {
    const { sms } = await getProviders();
    const res = await sms.send({ from: t.sms_sender!, to: opts.to, body, subaccountSid: t.twilio_subaccount_sid, statusCallback: `${baseUrl()}/api/webhooks/twilio/status` });
    await finish(id, res.status, res.id);
    return true;
  } catch (err) {
    return failed(id, err);
  }
}

/**
 * An address the provider refuses outright is marked rejected and not retried: the job finishes and the office sees
 * it in System (issue 49). Anything else is a failure worth retrying, so it throws.
 */
async function failed(id: string, err: unknown): Promise<false> {
  if ((err as { rejected?: boolean }).rejected) {
    await finish(id, 'rejected', null);
    log.info('message rejected', { message_id: id, error: err instanceof Error ? err.message : String(err) });
    return false;
  }
  await finish(id, 'failed', null);
  throw err;
}

/**
 * Whether an address belongs to someone signed in to this company with a role that gets office alerts (see alertStaff).
 * Checked when the email goes, not when it was queued, so a person removed from the team in between gets nothing (issue 244).
 */
export async function isStaffAddress(tenantId: string, email: string): Promise<boolean> {
  const rows = (await serviceDb().execute(sql`
    select 1 from membership m join auth.users u on u.id = m.user_id
    where m.tenant_id = ${tenantId} and lower(u.email) = lower(${email}) and m.role in ('owner', 'dispatcher', 'branch_manager', 'field_lead') limit 1`)) as unknown as unknown[];
  return rows.length > 0;
}

/**
 * internal: mail to 216LABS itself (feedback to ADMIN_EMAILS), which goes whether or not the company's sending is on.
 * staff: an office alert to the company's own signed-in team (issue 244). It goes with sending off too, but only to an
 * address that is a member of this company; anything else is held by the switch like any other email.
 */
export async function sendEmail(t: TenantRow, opts: { to: string; template: string; subject: string; text: string; key: string; related?: Record<string, unknown>; attachments?: { filename: string; content: Uint8Array }[]; fromName?: string; replyTo?: string | null; lang?: 'en' | 'es'; internal?: boolean; staff?: boolean }): Promise<boolean> {
  // Every email ends with who sent it, how to reach them, and how to stop (a pass found them bare).
  const a = t.address as { line1?: string; city?: string; state?: string; zip?: string } | null;
  const address = a?.line1 ? [a.line1, [a.city, [a.state, a.zip].filter(Boolean).join(' ')].filter(Boolean).join(', ')].filter(Boolean).join(', ') : null;
  const text = `${opts.text}${emailFooter(opts.template, { name: t.name, phone: t.contact_phone, email: t.contact_email, address }, opts.lang)}`;
  const id = await reserve(t, 'email', opts.to, opts.template, text, `email:${opts.key}`, opts.related ?? null);
  if (!id) return false;
  const exempt = opts.internal || (opts.staff === true && (await isStaffAddress(t.id, opts.to)));
  if (!exempt && !outboundOn(t)) return finish(id, BLOCKED, null).then(() => false);
  try {
    const { email } = await getProviders();
    const res = await email.send({ fromName: opts.fromName ?? t.name, replyTo: opts.replyTo === undefined ? t.contact_email : opts.replyTo, to: opts.to, subject: opts.subject, text, idempotencyKey: opts.key, attachments: opts.attachments });
    await finish(id, res.status, res.id);
    return true;
  } catch (err) {
    return failed(id, err);
  }
}

export interface PartyMessage {
  template: TemplateKey;
  vars: Record<string, string | number>;
  subject: string;
  key: string;
  related?: Record<string, unknown>;
  /** A crew member's language, for the crew messages that have a Spanish version (issue 151). */
  lang?: 'en' | 'es';
}
/** staff: the email is an office alert to the company's own team (issue 244). Texts are never exempt. */
export interface Party { phone?: string | null; email?: string | null; wantsSms?: boolean | null; wantsEmail?: boolean | null; staff?: boolean }

/**
 * The safe way to send from inside other work. A provider outage retries this job and can't fail the caller, and
 * the caller's own retry can't skip the message: its state has already moved on by the time the send would throw.
 */
export const queueNotify = (tenantId: string, party: Party, msg: PartyMessage) =>
  enqueue('notify.party', { tenantId, party, msg }, { dedupeKey: `party:${tenantId}:${msg.key}` });

export interface OfficePush {
  title: string;
  body: string;
  url: string;
  key: string;
  /** Only this person's devices, for the test button. Otherwise every owner and dispatcher. */
  userId?: string;
  related?: Record<string, unknown>;
}

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

/**
 * Who in the office gets an alert: owners and dispatchers always, and branch managers and field leads whose branches
 * the alert is about (issue 227). The branch comes from the storm, alert or lot it names; an alert about none of those
 * goes to every manager. Billing staff get none.
 */
export async function alertStaff(tenantId: string, n: { url?: string; related?: Record<string, unknown> }): Promise<{ user_id: string; email: string | null }[]> {
  const db = serviceDb();
  const path = n.url ?? '';
  const stormId = (typeof n.related?.storm_id === 'string' ? n.related.storm_id : null) ?? path.match(new RegExp(`/storms/(${UUID})`))?.[1] ?? null;
  const alertId = (typeof n.related?.alert_id === 'string' ? n.related.alert_id : null) ?? path.match(new RegExp(`/alerts/(${UUID})`))?.[1] ?? null;
  const siteId = typeof n.related?.site_id === 'string' ? n.related.site_id : null;
  const where = stormId ? sql`select branch_id from storm where id = ${stormId} and tenant_id = ${tenantId}`
    : alertId ? sql`select s.branch_id from trigger_alert a join site s on s.id = any(a.site_ids) where a.id = ${alertId} and a.tenant_id = ${tenantId}`
    : siteId ? sql`select branch_id from site where id = ${siteId} and tenant_id = ${tenantId}` : null;
  const branches = where ? ((await db.execute(where)) as unknown as { branch_id: string | null }[]).map((r) => r.branch_id) : [];
  // Known branches only; a storm across branches (none stamped) or an unknown subject reaches every manager.
  const known = [...new Set(branches.filter((b): b is string => !!b))];
  const any = !where || !known.length || branches.some((b) => b === null);
  const branchArr = known.length ? sql`array[${sql.join(known.map((b) => sql`${b}::uuid`), sql`, `)}]` : sql`array[]::uuid[]`;
  return (await db.execute(sql`
    select m.user_id, u.email from membership m join auth.users u on u.id = m.user_id
    where m.tenant_id = ${tenantId} and (
      m.role in ('owner', 'dispatcher')
      or (m.role in ('branch_manager', 'field_lead') and (m.branch_ids is null or ${any} or m.branch_ids && ${branchArr}))
    )`)) as unknown as { user_id: string; email: string | null }[];
}

export const queuePush = (tenantId: string, msg: OfficePush) => enqueue('notify.push', { tenantId, msg }, { dedupeKey: `push:${tenantId}:${msg.key}` });

/** Each device is logged and retried on its own, so one bad device can't repeat the alert on the others. */
export async function sendOfficePush(tenantId: string, msg: OfficePush) {
  const { push } = await getProviders();
  if (!push.publicKey) return;
  const db = serviceDb();
  const [t] = await db.select().from(tenant).where(eq(tenant.id, tenantId));
  if (!t) return;
  const staff = msg.userId ? [{ user_id: msg.userId }] : await alertStaff(tenantId, { url: msg.url, related: msg.related });
  if (!staff.length) return;
  const subs = await db.select().from(push_subscription).where(and(eq(push_subscription.tenant_id, tenantId), inArray(push_subscription.user_id, staff.map((s) => s.user_id))));
  let failure: unknown = null;
  for (const sub of subs) {
    const id = await reserve(t, 'push', 'device', 'push', `${msg.title}: ${msg.body}`, `push:${msg.key}:${sub.id}`, msg.related ?? null);
    if (!id) continue;
    try {
      const res = await push.send(sub, { title: msg.title, body: msg.body, url: msg.url });
      await finish(id, res.status, null);
      if (res.status === 'gone') await db.delete(push_subscription).where(eq(push_subscription.id, sub.id));
    } catch (err) {
      await finish(id, 'failed', null);
      failure = err;
    }
  }
  if (failure) throw failure;
}

/**
 * Text someone outside the office typed (a customer's decline note, an inbound text, a driver's problem note), made safe
 * to put in an alert: tags and control characters out, spaces collapsed. An email carrying a <script> tag in its text
 * was accepted by the provider and then never delivered (issue 70).
 */
export const plainText = (s: string, max = 300) => {
  const t = s.replace(/<[^>]*>?/g, ' ').replace(/[\p{Cc}\p{Cf}]+/gu, ' ').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 3).trimEnd()}...` : t;
};

/**
 * Tells owners and dispatchers something needs a look. The subject is short and Flake's own words, when one is given; the
 * headline, which can quote what someone typed, goes in the body only.
 */
export async function notifyOffice(t: TenantRow, n: { headline: string; subject?: string; link: string; key: string; related?: Record<string, unknown> }) {
  const staff = (await alertStaff(t.id, { url: n.link, related: n.related })).filter((s): s is { user_id: string; email: string } => !!s.email);
  const headline = plainText(n.headline, 600);
  const subject = plainText(n.subject ?? n.headline, 120);
  const vars = { headline, link: n.link };
  await queuePush(t.id, { title: 'Flake', body: subject, url: new URL(n.link).pathname, key: n.key, related: n.related });
  // The team's own inboxes get this even while the company's sending is off (issue 244). The company phone is a text,
  // which stays behind the switch like every other text.
  for (const s of staff) await queueNotify(t.id, { email: s.email, staff: true }, { template: 'owner_alert', vars, subject, key: `${n.key}:${s.email}`, related: n.related });
  if (t.contact_phone) await queueNotify(t.id, { phone: t.contact_phone }, { template: 'owner_alert', vars, subject, key: `${n.key}:phone`, related: n.related });
}

/** Sends over each channel the recipient can get. Email is the always-available fallback. */
export async function notifyParty(t: TenantRow, party: Party, msg: {
  template: TemplateKey;
  vars: Record<string, string | number>;
  subject: string;
  key: string;
  related?: Record<string, unknown>;
  now?: Date;
  lang?: 'en' | 'es';
}) {
  const vars = { company: t.name, ...msg.vars };
  const now = msg.now ?? new Date();
  const sent = { sms: false, email: false };
  if (party.phone && party.wantsSms !== false) {
    if (msg.template === 'invoice' && !inInvoiceHours(localHm(now, t.timezone).hm)) {
      // Invoice texts go out 8 AM to 8 PM local. Storm and service notices have no quiet hours.
      await enqueue('notify.invoice_sms', { tenantId: t.id, to: party.phone, vars, key: msg.key, related: msg.related }, { dedupeKey: `invoice_sms:${t.id}:${msg.key}`, runAt: nextInvoiceWindow(now, t.timezone) });
    } else {
      sent.sms = await sendSms(t, { to: party.phone, template: msg.template, vars, key: msg.key, related: msg.related, lang: msg.lang });
    }
  }
  if (party.email && party.wantsEmail !== false) {
    sent.email = await sendEmail(t, { to: party.email, template: msg.template, subject: msg.subject, text: renderTemplate(msg.template, vars, msg.lang).replace(/\s*(Reply STOP to opt out|Responde STOP para no recibir más)\.?/i, ''), key: msg.key, related: msg.related, lang: msg.lang, staff: party.staff === true && msg.template === 'owner_alert' });
  }
  return sent;
}
