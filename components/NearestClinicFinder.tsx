'use client';

import Link from 'next/link';
import { useState } from 'react';
import { MapPin, Navigation } from 'lucide-react';

type Status = 'idle' | 'loading' | 'success' | 'error';

export default function NearestClinicFinder() {
  const [status, setStatus] = useState<Status>('idle');
  const [location, setLocation] = useState<{ lat: number; lng: number } | null>(null);

  const requestLocation = () => {
    setStatus('loading');
    if (typeof window === 'undefined' || !('geolocation' in navigator)) {
      setStatus('error');
      return;
    }
    try {
      navigator.geolocation.getCurrentPosition(
        (position) => {
          setLocation({ lat: position.coords.latitude, lng: position.coords.longitude });
          setStatus('success');
        },
        (error) => {
          console.warn('Location not accessible in current environment:', error?.message || 'Access denied or unavailable');
          setStatus('error');
        },
        { enableHighAccuracy: false, timeout: 8000, maximumAge: 60000 }
      );
    } catch (err) {
      console.warn('Geolocation exception:', err);
      setStatus('error');
    }
  };

  return (
    <div className="bg-emerald-50 rounded-2xl p-6 border border-emerald-100 flex flex-col md:flex-row items-center justify-between gap-6 overflow-hidden relative">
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

      <div className="relative z-10 w-full md:w-auto">
        {status === 'idle' && (
          <button
            onClick={requestLocation}
            className="w-full md:w-auto bg-emerald-600 hover:bg-emerald-700 text-white px-6 py-3 rounded-xl font-bold transition-all shadow-md flex items-center justify-center gap-2"
          >
            <Navigation size={18} />
            Akses Lokasi Saya
          </button>
        )}
        {status === 'loading' && (
          <button
            disabled
            className="w-full md:w-auto bg-emerald-200 text-emerald-800 px-6 py-3 rounded-xl font-bold flex items-center justify-center gap-2"
          >
            <div className="animate-spin rounded-full h-5 w-5 border-b-2 border-emerald-800"></div>
            Mencari Lokasi...
          </button>
        )}
        {status === 'success' && location && (
          <Link
            href={`/clinics?lat=${location.lat}&lng=${location.lng}`}
            className="w-full md:w-auto bg-indigo-600 hover:bg-indigo-700 text-white px-6 py-3 rounded-xl font-bold transition-all shadow-md flex items-center justify-center gap-2"
          >
            Lihat Faskes Terdekat &rarr;
          </Link>
        )}
        {status === 'error' && (
          <div className="flex flex-col items-center gap-2 border border-rose-200 bg-rose-50 p-3 rounded-xl text-rose-600 text-sm">
            <span>Gagal mengakses lokasi.</span>
            <div className="flex gap-3">
              <button onClick={requestLocation} className="font-bold underline hover:text-rose-800">Coba Lagi</button>
              <Link href="/clinics" className="font-bold underline hover:text-rose-800">Cari Manual Saja</Link>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
