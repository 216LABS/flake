import { describe, expect, it } from 'vitest';
import { LiveGeocoder } from '../src/live/geo';
import { preferState, typedState } from '../src/live/state-first';

describe('issue 279: a new company with no yard sees Ohio first', () => {
  it('reads the state from what was typed', () => {
    for (const q of ['100 S Main St, Findlay', '100 S Main St, Findlay, OH', '100 main st findlay oh', '20 E William St, Delaware', '5 Elm Ct', '9 Oak St, Lakewood, Ohio 44107']) expect(typedState(q), q).toBe('OH');
    expect(typedState('8 Main St, Butler, PA')).toBe('PA');
    expect(typedState('8 main st butler pa 16001')).toBe('PA');
    expect(typedState('1 State St, Dover, Delaware')).toBe('DE');
    expect(typedState('1 State St, Hartford, CT')).toBe('CT');
    expect(typedState('8 Main St 16001')).toBeNull();
  });
  it('drops other states only when the wanted one is there', () => {
    const hits = ['100 S MAIN ST, FINDLAY, IL, 62534', '100 S MAIN ST, FINDLAY, OH, 45840', '100 South Main Street, Findlay, Illinois 62534'].map((label) => ({ label }));
    expect(preferState(hits, '100 S Main St, Findlay')).toEqual([hits[1]]);
    expect(preferState(hits, '100 S Main St, Findlay, IL')).toEqual([hits[0], hits[2]]);
    expect(preferState(hits, '100 S Main St 62534')).toEqual(hits);
    expect(preferState([hits[0]!], '100 S Main St, Findlay')).toEqual([hits[0]]);
  });
  it('the geocoder does it, and leaves a company with a yard alone', async () => {
    const asked: string[] = [];
    const m = (matchedAddress: string, x: number, y: number) => ({ matchedAddress, coordinates: { x, y } });
    const fake = (async (url: string) => {
      asked.push(String(url));
      return Response.json(String(url).includes('census') ? { result: { addressMatches: [m('100 S MAIN ST, FINDLAY, IL, 62534', -88.7, 39.5), m('100 S MAIN ST, FINDLAY, OH, 45840', -83.65, 41.04)] } } : { features: [] });
    }) as unknown as typeof fetch;
    const labels = async (o?: object) => (await new LiveGeocoder(fake).suggest('100 S Main St, Findlay', o)).map((h) => h.label);
    expect(await labels()).toEqual(['100 S MAIN ST, FINDLAY, OH, 45840']);
    expect(asked.find((u) => u.includes('photon'))).toContain('lat=40.3');
    expect(await labels({ near: { lat: 39.5, lon: -88.7 } })).toEqual(['100 S MAIN ST, FINDLAY, IL, 62534']);
  });
});
