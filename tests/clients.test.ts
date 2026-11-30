import { beforeEach, describe, it, expect, vi } from 'vitest';
const context = vi.hoisted(() => ({ user: null as null | { uid: string; getIdToken: () => Promise<string> } }));
vi.mock('../app/lib/firebase', () => ({ db: {}, auth: { get currentUser() { return context.user; } } }));
import { NextRequest } from 'next/server';
import { authenticatedFetch } from '../app/lib/apiClient';
import { clearLegacyClinicalStorage, saveRecord, updateRecord, getAllRecords } from '../app/lib/db';
import { getNearbyClinics, geocodeAreaFree } from '../app/actions/get-clinics';
import { GET as geolocateGet } from '../app/api/geolocate/route';
beforeEach(() => { context.user = { uid: 'synthetic-a', getIdToken: async () => 'synthetic-token' }; vi.unstubAllGlobals(); });
describe('client persistence and privacy', () => {
  it('attaches a verified ID token and exposes HTTP storage failures', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: 'Unavailable' }), { status: 503, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetch);
    await expect(saveRecord({ type: 'synthetic' })).rejects.toThrow('Unavailable');
    expect((fetch.mock.calls[0][1].headers as Headers).get('authorization')).toBe('Bearer synthetic-token');
  });
  it('rejects data received after account switching', async () => {
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => { context.user = { uid: 'synthetic-b', getIdToken: async () => 'token-b' }; return new Response('{}'); }));
    await expect(authenticatedFetch('/api/records')).rejects.toThrow('Sesi telah berubah');
  });
  it('feedback uses the persisted ID and current version, preserving clinical fields', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ records: [{ id: 'saved-id', version: 4 }] }))).mockResolvedValueOnce(new Response(JSON.stringify({ success: true, version: 5 })));
    vi.stubGlobal('fetch', fetch);
    await updateRecord('saved-id', { is_accurate: true });
    expect(fetch.mock.calls[0][0]).toBe('/api/records?id=saved-id');
    expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({ id: 'saved-id', is_accurate: true, expectedVersion: 4 });
  });
  it('feedback fails cleanly when target record is missing', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ records: [] }))));
    await expect(updateRecord('missing-id', { is_accurate: true })).rejects.toThrow('Rekam medis tidak ditemukan.');
  });
  it('removes unscoped legacy caches without reading or migrating another patient', async () => {
    const removeItem = vi.fn(); const getItem = vi.fn(); const setItem = vi.fn();
    vi.stubGlobal('window', {}); vi.stubGlobal('localStorage', { removeItem, getItem, setItem });
    context.user = null;
    clearLegacyClinicalStorage();
    expect(await getAllRecords()).toEqual([]);
    expect(removeItem).toHaveBeenCalledWith('drgigi_offline_records_v1');
    expect(getItem).not.toHaveBeenCalled(); expect(setItem).not.toHaveBeenCalled();
  });
});
describe('traceable clinic referrals', () => {
  it('returns empty error when provider is unavailable', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Unavailable')));
    const result = await getNearbyClinics(-6, 106);
    expect(result.success).toBe(false); expect(result.clinics).toEqual([]);
  });
  it('returns only sourced facilities, leaving unverified metadata unknown', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ elements: [{ id: 1, type: 'node', lat: -6, lon: 106, tags: { amenity: 'dentist', name: 'Synthetic OSM Fixture' } }] }))));
    const { clinics } = await getNearbyClinics(-6, 106);
    expect(clinics).toHaveLength(1);
    expect(clinics[0]).toMatchObject({ sourceUrl: 'https://www.openstreetmap.org/node/1', phone: '', rating: null, reviews: null, open: null });
    expect(clinics[0].tags).not.toContain('BPJS');
  });
  it('empty real results remain empty', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{"elements":[]}')));
    expect((await getNearbyClinics(-6, 106)).clinics).toEqual([]);
  });
  it('fails over across free Overpass mirrors and resolves free Nominatim area search', async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new Error('Primary mirror timeout'))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            elements: [{ id: 2, type: 'node', lat: -6.2, lon: 106.8, tags: { amenity: 'dentist', name: 'Klinik Gigi Gratis' } }],
          })
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify([{ display_name: 'Tebet, Jakarta Selatan, Indonesia', lat: '-6.2261', lon: '106.8583' }])
        )
      );
    vi.stubGlobal('fetch', fetchMock);
    const nearby = await getNearbyClinics(-6.2, 106.8);
    expect(nearby.success).toBe(true);
    expect(nearby.clinics).toHaveLength(1);

    const geo = await geocodeAreaFree('Tebet Jakarta');
    expect(geo.success).toBe(true);
    expect(geo.results[0].lat).toBeCloseTo(-6.2261);
  });
  it('resolves free zero-key geolocation from Vercel headers or GeoJS fallback', async () => {
    const vercelReq = new NextRequest('https://dentist.sociopreneur.online/api/geolocate', {
      headers: {
        'x-vercel-ip-latitude': '-6.2088',
        'x-vercel-ip-longitude': '106.8456',
        'x-vercel-ip-city': 'Jakarta',
      },
    });
    const res1 = await geolocateGet(vercelReq);
    expect(res1.status).toBe(200);
    expect(await res1.json()).toMatchObject({ success: true, source: 'vercel-edge-geo', city: 'Jakarta' });
  });
});
