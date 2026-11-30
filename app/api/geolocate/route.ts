import { NextRequest, NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

/**
 * 100% Free (Rp0, Zero API Key) Geolocation Fallback Endpoint.
 * 1. Uses Vercel's built-in free Edge/Serverless geolocation headers (`x-vercel-ip-latitude`, `x-vercel-ip-longitude`, `x-vercel-ip-city`)
 *    when deployed on dentist.sociopreneur.online / drgigi-ai.vercel.app (zero external request, zero latency!).
 * 2. Falls back to free keyless GeoJS / ipwho.is when accessed on localhost or behind proxies without geo headers.
 */
export async function GET(req: NextRequest) {
  const vLat = req.headers.get('x-vercel-ip-latitude');
  const vLng = req.headers.get('x-vercel-ip-longitude');
  const vCity = req.headers.get('x-vercel-ip-city');
  const vRegion = req.headers.get('x-vercel-ip-country-region');

  if (vLat && vLng) {
    const lat = Number.parseFloat(vLat);
    const lng = Number.parseFloat(vLng);
    if (Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180) {
      const cityLabel = [
        vCity ? decodeURIComponent(vCity) : '',
        vRegion || '',
      ]
        .filter(Boolean)
        .join(', ');
      return NextResponse.json(
        {
          success: true,
          source: 'vercel-edge-geo',
          lat: Number(lat.toFixed(6)),
          lng: Number(lng.toFixed(6)),
          city: cityLabel || 'Lokasi Jaringan Anda',
        },
        { headers: { 'Cache-Control': 'no-store' } }
      );
    }
  }

  // Fallback 1: GeoJS (100% free, open, no API key, unlimited)
  const forwarded = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || '';
  const isPublicIp =
    forwarded &&
    forwarded !== '127.0.0.1' &&
    forwarded !== '::1' &&
    !forwarded.startsWith('192.168.') &&
    !forwarded.startsWith('10.');

  const geoJsUrl = isPublicIp
    ? `https://get.geojs.io/v1/ip/geo/${encodeURIComponent(forwarded)}.json`
    : 'https://get.geojs.io/v1/ip/geo.json';

  try {
    const res = await fetch(geoJsUrl, { signal: AbortSignal.timeout(4500), cache: 'no-store' });
    if (res.ok) {
      const data = (await res.json()) as { latitude?: string; longitude?: string; city?: string; region?: string };
      const lat = Number.parseFloat(String(data.latitude ?? ''));
      const lng = Number.parseFloat(String(data.longitude ?? ''));
      if (Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180) {
        return NextResponse.json(
          {
            success: true,
            source: 'geojs-free',
            lat: Number(lat.toFixed(6)),
            lng: Number(lng.toFixed(6)),
            city: [data.city, data.region].filter(Boolean).join(', ') || 'Lokasi Jaringan Anda',
          },
          { headers: { 'Cache-Control': 'no-store' } }
        );
      }
    }
  } catch {
    // Try secondary free provider
  }

  // Fallback 2: ipwho.is (100% free, no API key)
  try {
    const ipWhoUrl = isPublicIp ? `https://ipwho.is/${encodeURIComponent(forwarded)}` : 'https://ipwho.is/';
    const res = await fetch(ipWhoUrl, { signal: AbortSignal.timeout(4500), cache: 'no-store' });
    if (res.ok) {
      const data = (await res.json()) as { success?: boolean; latitude?: number; longitude?: number; city?: string; region?: string };
      if (data.success !== false && typeof data.latitude === 'number' && typeof data.longitude === 'number') {
        return NextResponse.json(
          {
            success: true,
            source: 'ipwhois-free',
            lat: Number(data.latitude.toFixed(6)),
            lng: Number(data.longitude.toFixed(6)),
            city: [data.city, data.region].filter(Boolean).join(', ') || 'Lokasi Jaringan Anda',
          },
          { headers: { 'Cache-Control': 'no-store' } }
        );
      }
    }
  } catch {
    // Both network fallbacks unreachable
  }

  return NextResponse.json(
    { success: false, error: 'Lokasi jaringan tidak dapat dideteksi otomatis. Pilih kota atau cari nama daerah.' },
    { status: 503, headers: { 'Cache-Control': 'no-store' } }
  );
}
