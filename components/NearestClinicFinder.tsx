'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { MapPin, Navigation, Search } from 'lucide-react';

type Status = 'idle' | 'loading' | 'success' | 'error';

export default function NearestClinicFinder({ className = '' }: { className?: string }) {
  const router = useRouter();
  const [status, setStatus] = useState<Status>('idle');
  const [location, setLocation] = useState<{ lat: number; lng: number; label?: string } | null>(null);
  const [quickArea, setQuickArea] = useState('');

  const fallbackNetworkGeolocate = async () => {
    try {
      const res = await fetch('/api/geolocate', { cache: 'no-store' });
      const data = await res.json();
      if (res.ok && data?.success && Number.isFinite(data.lat) && Number.isFinite(data.lng)) {
        setLocation({ lat: data.lat, lng: data.lng, label: data.city });
        setStatus('success');
        return;
      }
    } catch {
      // Ignore network fallback failure and display inline city search
    }
    setStatus('error');
  };

  const requestLocation = () => {
    setStatus('loading');
    if (typeof window !== 'undefined' && 'geolocation' in navigator) {
      try {
        navigator.geolocation.getCurrentPosition(
          (position) => {
            setLocation({
              lat: Number(position.coords.latitude.toFixed(6)),
              lng: Number(position.coords.longitude.toFixed(6)),
              label: 'GPS Perangkat',
            });
            setStatus('success');
          },
          () => {
            // Browser GPS blocked (e.g. webview/iframe or OS permission off) -> free network geo fallback
            void fallbackNetworkGeolocate();
          },
          { enableHighAccuracy: false, timeout: 5000, maximumAge: 60000 }
        );
      } catch {
        void fallbackNetworkGeolocate();
      }
    } else {
      void fallbackNetworkGeolocate();
    }
  };

  return (
    <div
      className={`bg-emerald-50 rounded-2xl p-6 border border-emerald-100 flex flex-col md:flex-row items-center justify-between gap-6 overflow-hidden relative ${className}`}
    >
      <div className="absolute -right-6 -top-6 text-emerald-200/50 rotate-12 pointer-events-none">
        <MapPin size={120} />
      </div>

      <div className="text-left relative z-10 flex-1">
        <h2 className="text-xl md:text-2xl font-bold text-emerald-900 flex items-center gap-2 mb-2">
          <MapPin className="text-emerald-500" size={24} />
          Cari Dental Clinic, Dental &amp; Rumah Sakit Terdekat
        </h2>
        <p className="text-emerald-700/80 mb-0">
          Temukan rekomendasi dental clinic, dokter gigi dental care, dan rumah sakit terdekat di sekitar Anda.
        </p>
      </div>

      <div className="relative z-10 w-full md:w-auto flex flex-col gap-2">
        {status === 'idle' && (
          <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
            <button
              onClick={requestLocation}
              className="bg-emerald-600 hover:bg-emerald-700 text-white px-5 py-3 rounded-xl font-bold transition-all shadow-md flex items-center justify-center gap-2 text-sm whitespace-nowrap"
            >
              <Navigation size={17} />
              Deteksi Lokasi Saya
            </button>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                const q = quickArea.trim();
                router.push(q ? `/clinics?area=${encodeURIComponent(q)}` : '/clinics');
              }}
              className="flex items-center bg-white rounded-xl border border-emerald-200 overflow-hidden shadow-sm"
            >
              <input
                type="text"
                value={quickArea}
                onChange={(e) => setQuickArea(e.target.value)}
                placeholder="Atau ketik kota/daerah..."
                className="px-3 py-2.5 text-sm text-slate-800 focus:outline-none w-44"
              />
              <button
                type="submit"
                className="px-3 py-2.5 bg-emerald-100 hover:bg-emerald-200 text-emerald-900 font-semibold text-xs flex items-center gap-1"
              >
                <Search size={14} /> Cari
              </button>
            </form>
          </div>
        )}
        {status === 'loading' && (
          <button
            disabled
            className="w-full md:w-auto bg-emerald-200 text-emerald-800 px-6 py-3 rounded-xl font-bold flex items-center justify-center gap-2 text-sm"
          >
            <div className="animate-spin rounded-full h-4 w-4 border-b-2 border-emerald-800"></div>
            Mendeteksi Lokasi Gratis...
          </button>
        )}
        {status === 'success' && location && (
          <div className="flex flex-col items-end gap-1">
            <Link
              href={`/clinics?lat=${location.lat}&lng=${location.lng}`}
              className="w-full md:w-auto bg-indigo-600 hover:bg-indigo-700 text-white px-6 py-3 rounded-xl font-bold transition-all shadow-md flex items-center justify-center gap-2 text-sm"
            >
              Lihat Faskes Terdekat {location.label ? `(${location.label})` : ''} &rarr;
            </Link>
          </div>
        )}
        {status === 'error' && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const q = quickArea.trim();
              router.push(q ? `/clinics?area=${encodeURIComponent(q)}` : '/clinics');
            }}
            className="flex flex-col sm:flex-row items-center gap-2 bg-white border border-emerald-200 p-2.5 rounded-xl shadow-sm"
          >
            <input
              type="text"
              value={quickArea}
              onChange={(e) => setQuickArea(e.target.value)}
              placeholder="Ketik kota / kecamatan (mis. Jakarta)..."
              className="px-3 py-2 text-sm border rounded-lg text-slate-800 w-56"
            />
            <button
              type="submit"
              className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-xs font-bold whitespace-nowrap"
            >
              Cari Faskes Gratis
            </button>
          </form>
        )}
      </div>
    </div>
  );
}
