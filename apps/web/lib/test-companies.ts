import { sql } from '@flake/db';

/**
 * Companies made for QA and tests are named "QA ..." or "Test Co..." (issue 257). The demo company, "(Demo)" in its
 * name, is not one of them here: it is used for live demos and keeps live weather.
 */
export const QA_COMPANY_NAME = '^(QA |Test Co)';
export const isQaCompany = (name: string) => new RegExp(QA_COMPANY_NAME).test(name);

/**
 * For a query with the company as `t`: weather is worth pulling for it. Every real company and the demo always; a QA or
 * test company only while it has a running storm or someone on it signed in within 48 hours, so STAR can still test
 * alerts on one it is using.
 */
export const weatherWanted = sql`(t.name !~ ${QA_COMPANY_NAME}
  or exists (select 1 from storm ws where ws.tenant_id = t.id and ws.status = 'active')
  or exists (select 1 from membership wm join auth.users wu on wu.id = wm.user_id where wm.tenant_id = t.id and wu.last_sign_in_at > now() - interval '48 hours'))`;
