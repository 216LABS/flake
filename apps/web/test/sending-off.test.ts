import { afterAll, describe, expect, it } from 'vitest';
import { closeDb } from '@flake/db';
import { notifyCustomers } from '@/lib/storms';
import { createStorm, ctxOf, makeWorld } from './helpers';

/** With a company's sending off (D19), a storm notice says nothing went out instead of "Sending to N customers". */
afterAll(() => closeDb());

describe('storm customer notices and the sending switch', () => {
  it('reports sending_off when the company cannot send yet', async () => {
    const w = await makeWorld({ outboundOff: true });
    const st = await createStorm(ctxOf(w), { name: 'Off', routeIds: [w.routeId], crewAssignments: {} });
    const out = await notifyCustomers(ctxOf(w), st.storm.id, { siteIds: [w.siteIds[0]!], template: 'on_the_way' });
    expect(out.sending_off).toBe(true);
  });

  it('does not when sending is on', async () => {
    const w = await makeWorld();
    const st = await createStorm(ctxOf(w), { name: 'On', routeIds: [w.routeId], crewAssignments: {} });
    const out = await notifyCustomers(ctxOf(w), st.storm.id, { siteIds: [w.siteIds[0]!], template: 'on_the_way' });
    expect(out.sending_off).toBe(false);
  });
});
