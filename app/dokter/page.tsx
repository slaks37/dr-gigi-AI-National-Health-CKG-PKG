'use client';

import Link from 'next/link';
import { Smile, Database, Microscope, ShieldCheck, ArrowLeft } from 'lucide-react';
import { useAuth } from '@/components/AuthProvider';
import LoginButton from '@/components/LoginButton';
import NearestClinicFinder from '@/components/NearestClinicFinder';

export default function DokterAdminPage() {
  const { user, role, loading } = useAuth();
  const allowed = !!user && (role === 'admin' || role === 'doctor');

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 font-sans">
      <header className="sticky top-0 w-full bg-white/80 backdrop-blur-md border-b border-slate-200 z-50">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 h-16 flex items-center justify-between">
          <Link href="/" className="flex items-center gap-2">
            <div className="w-8 h-8 bg-emerald-600 rounded-lg flex items-center justify-center text-white">
              <Smile size={20} />
            </div>
            <span className="font-bold text-lg tracking-tight text-slate-800">Admin Dokter</span>
          </Link>
          <div className="flex items-center gap-4">
            {allowed && (
              <>
                <Link href="/rl-studio" className="text-sm font-semibold text-indigo-700">RL Studio</Link>
                <Link href="/sonri" className="text-sm font-semibold text-emerald-700">Ruang SONRI</Link>
              </>
            )}
            <LoginButton />
          </div>
        </div>
      </header>

      <main className="max-w-5xl mx-auto px-4 sm:px-6 lg:px-8 py-10 space-y-8">
        <Link href="/" className="inline-flex items-center gap-1 text-sm text-slate-500 hover:text-emerald-700">
          <ArrowLeft size={14} /> Kembali ke beranda
        </Link>

        {loading ? (
          <p>Memeriksa akses…</p>
        ) : !user ? (
          <div className="bg-white border border-slate-200 rounded-2xl p-8 text-center space-y-3">
            <ShieldCheck className="mx-auto text-emerald-600" size={32} />
            <h1 className="text-2xl font-bold">Area Dokter &amp; Admin</h1>
            <p className="text-slate-600">Silakan login dengan akun dokter atau admin untuk melanjutkan.</p>
          </div>
        ) : !allowed ? (
          <div className="bg-white border border-rose-200 rounded-2xl p-8 text-center space-y-2">
            <h1 className="text-2xl font-bold">Akses ditolak</h1>
            <p className="text-slate-600">Halaman ini hanya untuk akun dengan peran dokter atau admin.</p>
          </div>
        ) : (
          <>
            <div>
              <h1 className="text-3xl font-extrabold tracking-tight">Area Dokter &amp; Admin</h1>
              <p className="text-slate-600 mt-1">Alat kerja klinis, riset model, dan pencarian fasilitas kesehatan.</p>
            </div>

            <div className="grid sm:grid-cols-2 gap-4">
              <Link href="/rl-studio" className="bg-white border border-slate-200 rounded-2xl p-6 hover:border-indigo-300 hover:shadow-md transition">
                <Database className="text-indigo-600 mb-3" size={24} />
                <h2 className="text-lg font-bold text-indigo-800">RL Studio</h2>
                <p className="text-sm text-slate-600">Kelola model RL, deteksi, dan feedback klinis.</p>
              </Link>
              <Link href="/sonri" className="bg-white border border-slate-200 rounded-2xl p-6 hover:border-emerald-300 hover:shadow-md transition">
                <Microscope className="text-emerald-600 mb-3" size={24} />
                <h2 className="text-lg font-bold text-emerald-800">Ruang SONRI</h2>
                <p className="text-sm text-slate-600">Ruang kerja klinis SONRI untuk dokter gigi.</p>
              </Link>
            </div>

            <NearestClinicFinder />
          </>
        )}
      </main>
    </div>
  );
}
