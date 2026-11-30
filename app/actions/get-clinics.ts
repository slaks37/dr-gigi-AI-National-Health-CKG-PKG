'use server';

function calculateDistance(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371; // Earth radius in km
  const dLat = (lat2 - lat1) * (Math.PI / 180);
  const dLon = (lon2 - lon1) * (Math.PI / 180);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * (Math.PI / 180)) *
      Math.cos(lat2 * (Math.PI / 180)) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

const OVERPASS_MIRRORS = [
  'https://lz4.overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
];

/**
 * 100% Free (Rp0, Zero API Key) Place / City / Kecamatan Geocoding via OpenStreetMap Nominatim
 * with automatic Photon OpenStreetMap fallback.
 */
export async function geocodeAreaFree(query: string): Promise<{
  success: boolean;
  results: Array<{ displayName: string; lat: number; lng: number }>;
  error?: string;
}> {
  const clean = query?.trim();
  if (!clean || clean.length < 2 || clean.length > 120) {
    return { success: false, results: [], error: 'Masukkan minimal 2 karakter nama kota/kecamatan.' };
  }

  // 1. Primary: OpenStreetMap Nominatim
  try {
    const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=5&countrycodes=id&q=${encodeURIComponent(clean)}`;
    const response = await fetch(url, {
      headers: {
        'Accept-Language': 'id,en',
        'User-Agent': 'drGigiAI-NationalHealth-Directory/1.0 (https://dentist.sociopreneur.online)',
      },
      signal: AbortSignal.timeout(5000),
      cache: 'no-store',
    });

    if (response.ok) {
      const raw = (await response.json()) as Array<{ display_name?: string; lat?: string; lon?: string }>;
      const results = (Array.isArray(raw) ? raw : [])
        .map((item) => ({
          displayName: String(item.display_name || ''),
          lat: Number.parseFloat(String(item.lat ?? '')),
          lng: Number.parseFloat(String(item.lon ?? '')),
        }))
        .filter((r) => r.displayName && Number.isFinite(r.lat) && Number.isFinite(r.lng));

      if (results.length > 0) {
        return { success: true, results };
      }
    }
  } catch {
    // Fall through to Photon OSM
  }

  // 2. Fallback: Photon Komoot OpenStreetMap Geocoder (Rp0, zero API key)
  try {
    const photonUrl = `https://photon.komoot.io/api/?q=${encodeURIComponent(`${clean} Indonesia`)}&limit=5`;
    const response = await fetch(photonUrl, {
      headers: { 'User-Agent': 'drGigiAI-NationalHealth-Directory/1.0' },
      signal: AbortSignal.timeout(4500),
      cache: 'no-store',
    });
    if (response.ok) {
      const data = (await response.json()) as {
        features?: Array<{
          geometry?: { coordinates?: [number, number] };
          properties?: { name?: string; city?: string; state?: string; country?: string };
        }>;
      };
      const results = (Array.isArray(data?.features) ? data.features : [])
        .map((f) => {
          const coords = f.geometry?.coordinates;
          const p = f.properties || {};
          const displayName = [p.name, p.city, p.state, p.country].filter(Boolean).join(', ');
          return {
            displayName,
            lat: Number(coords?.[1]),
            lng: Number(coords?.[0]),
          };
        })
        .filter((r) => r.displayName && Number.isFinite(r.lat) && Number.isFinite(r.lng));

      if (results.length > 0) {
        return { success: true, results };
      }
    }
  } catch {
    // Ignore
  }

  return {
    success: false,
    results: [],
    error: `Daerah "${clean}" tidak ditemukan. Coba tulis nama kota atau kecamatan lain.`,
  };
}

function mapOsmElementToClinic(el: any, idx: number, userLat: number, userLng: number) {
  const itemLat = Number(el.lat ?? el.center?.lat);
  const itemLng = Number(el.lon ?? el.center?.lon);
  const distNum = calculateDistance(userLat, userLng, itemLat, itemLng);

  const tags = el.tags || {};
  const name = tags.name || tags['name:id'] || tags['name:en'] || 'Klinik / Faskes Terdaftar (OSM)';
  const street = tags['addr:street'] ? `${tags['addr:street']} ${tags['addr:housenumber'] || ''}`.trim() : '';
  const city = tags['addr:city'] || tags['addr:subdistrict'] || tags['addr:district'] || '';
  const address = [street, city].filter(Boolean).join(', ') || tags['addr:full'] || 'Lokasi terdaftar di OpenStreetMap';

  const phone = tags.phone || tags['contact:phone'] || '';
  const openingHours = tags.opening_hours ? [tags.opening_hours] : ['Belum diketahui'];

  const lowerName = String(name).toLowerCase();
  const detectedTags: string[] = [];

  const isHospital =
    tags.amenity === 'hospital' ||
    tags.healthcare === 'hospital' ||
    lowerName.includes('rumah sakit') ||
    lowerName.includes('rsud') ||
    lowerName.includes('rsia') ||
    lowerName.includes('rsgm') ||
    lowerName.includes('hospital');

  const isDentalClinic =
    lowerName.includes('dental clinic') ||
    (tags.amenity === 'clinic' && (lowerName.includes('gigi') || lowerName.includes('dental'))) ||
    tags['healthcare:speciality'] === 'dentistry';

  const isDental =
    tags.amenity === 'dentist' ||
    tags.healthcare === 'dentist' ||
    lowerName.includes('dental') ||
    lowerName.includes('gigi') ||
    lowerName.includes('dentist');

  if (isHospital) detectedTags.push('Rumah Sakit');
  if (isDentalClinic) detectedTags.push('Dental Clinic');
  if (isDental) detectedTags.push('Dental');
  if (detectedTags.length === 0) detectedTags.push('Faskes Terdaftar', 'Klinik Pratama');

  const osmType = el.type === 'way' || el.type === 'relation' ? el.type : 'node';
  return {
    id: `osm-${osmType}-${el.id}`,
    sourceUrl: `https://www.openstreetmap.org/${osmType}/${el.id}`,
    name,
    address,
    lat: itemLat,
    lng: itemLng,
    distanceNum: distNum,
    distance: `${distNum.toFixed(1)} km`,
    rating: null,
    reviews: null,
    open: null,
    openingHoursText: openingHours,
    phone,
    tags: Array.from(new Set(detectedTags)),
    isHospital,
    isDental: isDental || isDentalClinic,
    imageUrl: `/template-clinic-${(idx % 3) + 1}.svg`,
  };
}

/**
 * Fallback to Photon Komoot OpenStreetMap API (100% Free, Zero Key, <300ms response)
 * used ONLY when all Overpass mirrors time out or rate-limit shared serverless IPs.
 */
async function fetchOsmPhotonFallback(lat: number, lng: number): Promise<any[] | null> {
  try {
    const queries = ['dental', 'klinik gigi', 'rumah sakit'];
    const responses = await Promise.allSettled(
      queries.map((q) =>
        fetch(
          `https://photon.komoot.io/api/?q=${encodeURIComponent(q)}&lat=${lat}&lon=${lng}&limit=15`,
          {
            headers: { 'User-Agent': 'drGigiAI-NationalHealth-Directory/1.0' },
            signal: AbortSignal.timeout(4000),
            cache: 'no-store',
          }
        )
      )
    );

    let anyOk = false;
    const seen = new Set<string>();
    const elements: any[] = [];

    for (const r of responses) {
      if (r.status !== 'fulfilled' || !r.value.ok) continue;
      anyOk = true;
      const body = (await r.value.json()) as {
        features?: Array<{
          geometry?: { coordinates?: [number, number] };
          properties?: {
            osm_id?: number;
            osm_type?: string;
            osm_key?: string;
            osm_value?: string;
            name?: string;
            street?: string;
            housenumber?: string;
            city?: string;
            district?: string;
          };
        }>;
      };
      for (const f of body.features || []) {
        const p = f.properties || {};
        const coords = f.geometry?.coordinates;
        const fLng = Number(coords?.[0]);
        const fLat = Number(coords?.[1]);
        if (!p.osm_id || !p.name || !Number.isFinite(fLat) || !Number.isFinite(fLng)) continue;
        // Keep facilities within 15 km of requested location
        if (calculateDistance(lat, lng, fLat, fLng) > 15) continue;

        const osmType = p.osm_type === 'W' ? 'way' : p.osm_type === 'R' ? 'relation' : 'node';
        const dedupeKey = `${osmType}-${p.osm_id}`;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);

        elements.push({
          id: p.osm_id,
          type: osmType,
          lat: fLat,
          lon: fLng,
          tags: {
            name: p.name,
            amenity: p.osm_key === 'amenity' ? p.osm_value : undefined,
            healthcare: p.osm_key === 'healthcare' ? p.osm_value : undefined,
            'addr:street': p.street,
            'addr:housenumber': p.housenumber,
            'addr:city': p.city || p.district,
          },
        });
      }
    }

    return anyOk ? elements : null;
  } catch {
    return null;
  }
}

export async function getNearbyClinics(lat: number, lng: number, keyword?: string) {
  try {
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
      throw new Error('Invalid coordinates');
    }

    // Fast indexed Overpass QL query (uses primary amenity/healthcare tag index -> <0.8s instead of full-table regex scan)
    const overpassQuery = `
      [out:json][timeout:5];
      (
        nwr["amenity"="dentist"](around:6000, ${lat}, ${lng});
        nwr["healthcare"="dentist"](around:6000, ${lat}, ${lng});
        nwr["amenity"="clinic"](around:4500, ${lat}, ${lng});
        nwr["amenity"="hospital"](around:5500, ${lat}, ${lng});
        nwr["healthcare"="hospital"](around:5500, ${lat}, ${lng});
      );
      out center 45;
    `;

    let osmPlaces: any[] | null = null;
    for (const mirrorUrl of OVERPASS_MIRRORS) {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 2200);
      try {
        const response = await fetch(mirrorUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'User-Agent': 'drGigiAI-NationalHealth-Directory/1.0',
          },
          body: `data=${encodeURIComponent(overpassQuery)}`,
          signal: controller.signal,
          cache: 'no-store',
        });
        clearTimeout(timeoutId);
        if (!response.ok) continue;
        const data = await response.json();
        osmPlaces = Array.isArray(data?.elements) ? data.elements : [];
        break;
      } catch {
        clearTimeout(timeoutId);
      }
    }

    // Automatic Rp0 OpenStreetMap Photon fallback if Overpass mirrors timed out or rate-limited Vercel IP
    if (osmPlaces === null) {
      osmPlaces = await fetchOsmPhotonFallback(lat, lng);
    }

    if (osmPlaces === null) {
      return { success: false, error: 'Pencarian fasilitas tidak tersedia. Coba lagi.', clinics: [] };
    }

    let clinics: any[] = [];

    if (osmPlaces.length > 0) {
      clinics = osmPlaces
        .filter((el: any) => Number.isFinite(el.lat ?? el.center?.lat) && Number.isFinite(el.lon ?? el.center?.lon))
        .map((el: any, idx: number) => mapOsmElementToClinic(el, idx, lat, lng));

      // Prioritize dental facilities first when distance is close, then sort by distance
      clinics.sort((a, b) => a.distanceNum - b.distanceNum);
    }

    if (keyword && keyword.trim()) {
      const q = keyword.trim().toLowerCase();
      clinics = clinics.filter((c) => {
        const inName = c.name.toLowerCase().includes(q);
        const inTags = c.tags?.some((t: string) => t.toLowerCase().includes(q));
        const inAddress = c.address.toLowerCase().includes(q);
        return inName || inTags || inAddress;
      });
    }

    return {
      success: true,
      provider: 'OpenStreetMap (OSM)',
      clinics,
    };
  } catch (error) {
    console.error('Error fetching clinics from OSM:', error);
    return {
      success: false,
      error: 'Gagal mengambil data lokasi dari OpenStreetMap.',
      clinics: [],
    };
  }
}
