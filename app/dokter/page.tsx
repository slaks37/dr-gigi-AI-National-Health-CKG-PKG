'use client';

import Link from 'next/link';
import {
  Activity,
  ArrowLeft,
  BarChart3,
  BookOpenCheck,
  ClipboardCheck,
  Cpu,
  Database,
  FileSpreadsheet,
  FlaskConical,
  Settings,
  ShieldCheck,
  Stethoscope,
} from 'lucide-react';
import { useAuth } from '@/components/AuthProvider';
import LoginButton from '@/components/LoginButton';
import NearestClinicFinder from '@/components/NearestClinicFinder';

const PORTAL_MODULES = [
  {
    title: 'RL Studio & Evaluasi Model',
    href: '/rl-studio',
    badge: 'ONNX + PPO RL + Neon/R2',
    badgeColor: 'bg-indigo-100 text-indigo-800',
    description:
      'Pantau grafik pelatihan 4 model ONNX + PPO Actor-Critic, beri reward feedback deteksi AI, dan ekspor dataset YOLO / RLHF.',
    icon: BarChart3,
  },
  {
    title: 'Ruang Pemeriksaan SONRI',
    href: '/sonri',
    badge: 'Workspace Klinis',
    badgeColor: 'bg-emerald-100 text-emerald-800',
    description:
      'Ruang kerja klinis terintegrasi untuk alur skrining terstruktur, pemeriksaan langsung, tinjauan dokter, dan cakupan bukti.',
    icon: Stethoscope,
  },
  {
    title: 'Tinjauan & Verifikasi Dokter Gigi',
    href: '/clinical-review',
    badge: 'Dokter / Admin',
    badgeColor: 'bg-amber-100 text-amber-800',
    description:
      'Tinjau kasus skrining pasien, tugaskan dokter gigi independen, catat bukti pemeriksaan klinis, dan konfirmasi kode ICD-10 WHO.',
    icon: ClipboardCheck,
  },
  {
    title: 'Odontogram & Pemeriksaan Fisik',
    href: '/examinations',
    badge: 'Rekam Encounter',
    badgeColor: 'bg-teal-100 text-teal-800',
    description:
      'Input odontogram interaktif FDI, pemeriksaan jaringan keras/periodontal/mukosa, dan cetak laporan klinis.',
    icon: Activity,
  },
  {
    title: 'Review Dataset & Anotasi',
    href: '/dataset-review',
    badge: 'Kurasi Data',
    badgeColor: 'bg-purple-100 text-purple-800',
    description:
      'Audit kelayakan sampel dataset, anotasi independen, serta pemisahan grup pasien bebas kebocoran split.',
    icon: Database,
  },
  {
    title: 'Cakupan Bukti ICD-10 (K00–K14)',
    href: '/evidence-coverage',
    badge: '108 Kode WHO',
    badgeColor: 'bg-sky-100 text-sky-800',
    description:
      'Matriks transparansi 108 kode terminal ICD-10 WHO 2010 beserta syarat bukti klinis dan status validasi AI.',
    icon: BookOpenCheck,
  },
  {
    title: 'Model Lab & Browser Vision Lab',
    href: '/admin/vision-lab',
    badge: 'WebGPU / WASM',
    badgeColor: 'bg-rose-100 text-rose-800',
    description:
      'Eksperimen runtime ONNX WebGPU/WASM terisolasi, benchmark latensi perangkat, dan verifikasi artefak model.',
    icon: FlaskConical,
  },
  {
    title: 'Dashboard Rekam Medis & Pengaturan',
    href: '/dashboard',
    badge: 'RME & Integrasi',
    badgeColor: 'bg-slate-200 text-slate-800',
    description:
      'Kelola rekam medis elektronik (RME), antrean janji temu pasien, statistik klinik, dan pengaturan sistem.',
    icon: FileSpreadsheet,
  },
];

export default function DokterAdminPortalPage() {
  const { user, role } = useAuth();
  const isAuthorizedStaff = role === 'admin' || role === 'doctor';

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900">
      <header className="bg-white border-b border-slate-200 sticky top-0 z-30">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 h-16 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <Link
              href="/"
              className="inline-flex items-center gap-1.5 text-sm font-medium text-slate-600 hover:text-emerald-700"
            >
              <ArrowLeft size={16} /> Beranda Pasien
            </Link>
            <span className="text-slate-300">|</span>
            <div className="flex items-center gap-2">
              <div className="w-8 h-8 rounded-lg bg-emerald-700 text-white flex items-center justify-center">
                <ShieldCheck size={18} />
              </div>
              <span className="font-bold text-slate-900 text-base sm:text-lg">
                Portal Dokter &amp; Admin
              </span>
            </div>
          </div>

          <div className="flex items-center gap-3">
            <Link
              href="/rl-studio"
              className="hidden sm:inline-block text-sm font-semibold text-indigo-700 hover:text-indigo-900"
            >
              RL Studio
            </Link>
            <Link
              href="/sonri"
              className="hidden sm:inline-block text-sm font-semibold text-emerald-700 hover:text-emerald-900"
            >
              Ruang SONRI
            </Link>
            {user && (
              <span
                className={`px-2.5 py-1 rounded-full text-xs font-bold uppercase ${
                  isAuthorizedStaff
                    ? 'bg-emerald-100 text-emerald-800 border border-emerald-200'
                    : 'bg-amber-100 text-amber-800 border border-amber-200'
                }`}
              >
                Role: {role || 'patient'}
              </span>
            )}
            <LoginButton />
            <Link
              href="/settings"
              className="p-2 rounded-lg border border-slate-200 bg-slate-50 hover:bg-slate-100 text-slate-700"
              title="Pengaturan Sistem"
            >
              <Settings size={18} />
            </Link>
          </div>
        </div>
      </header>

      <main className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8 space-y-6">
        {/* Hero Status Banner */}
        <section className="rounded-2xl bg-gradient-to-r from-slate-900 via-slate-800 to-emerald-950 text-white p-6 md:p-8 shadow-md">
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-6">
            <div className="space-y-2 max-w-3xl">
              <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-emerald-500/20 border border-emerald-400/30 text-emerald-200 text-xs font-semibold">
                <Cpu size={14} /> dentist.sociopreneur.online/dokter · Ruang Kendali Klinis &amp; AI
              </div>
              <h1 className="text-2xl sm:text-3xl font-extrabold tracking-tight">
                Pusat Kendali Dokter Gigi, SONRI &amp; Reinforcement Learning
              </h1>
              <p className="text-sm text-slate-300 leading-relaxed">
                Seluruh fitur internal yang sebelumnya tampil di halaman pasien (<strong>RL Studio</strong> &amp; <strong>Ruang SONRI</strong>) kini dipusatkan di halaman khusus <code>/dokter</code> ini agar tampilan publik pasien tetap bersih.
              </p>
            </div>

            <div className="flex flex-wrap gap-2.5 shrink-0">
              <Link
                href="/rl-studio"
                className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-indigo-500 hover:bg-indigo-600 text-white font-bold text-sm shadow-sm transition-colors"
              >
                <BarChart3 size={16} /> Buka RL Studio
              </Link>
              <Link
                href="/sonri"
                className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-sm shadow-sm transition-colors"
              >
                <Stethoscope size={16} /> Buka Ruang SONRI
              </Link>
            </div>
          </div>
        </section>

        {!user && (
          <div className="rounded-2xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900 flex flex-wrap items-center justify-between gap-3">
            <span>
              Masuk menggunakan akun <strong>Dokter Gigi</strong> atau <strong>Administrator</strong> melalui tombol masuk di kanan atas untuk mengakses antrean tinjauan klinis dan ekspor dataset RL.
            </span>
          </div>
        )}

        {/* Modules Grid */}
        <section className="grid sm:grid-cols-2 lg:grid-cols-4 gap-5">
          {PORTAL_MODULES.map((mod) => {
            const Icon = mod.icon;
            return (
              <Link
                key={mod.href}
                href={mod.href}
                className="group rounded-2xl border border-slate-200 bg-white p-5 shadow-sm hover:shadow-md hover:border-emerald-300 transition-all flex flex-col justify-between gap-4"
              >
                <div className="space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <div className="w-10 h-10 rounded-xl bg-emerald-50 text-emerald-700 flex items-center justify-center group-hover:bg-emerald-600 group-hover:text-white transition-colors">
                      <Icon size={20} />
                    </div>
                    <span className={`px-2.5 py-0.5 rounded-full text-[11px] font-bold ${mod.badgeColor}`}>
                      {mod.badge}
                    </span>
                  </div>
                  <h2 className="font-bold text-base text-slate-900 group-hover:text-emerald-700 transition-colors">
                    {mod.title}
                  </h2>
                  <p className="text-xs text-slate-600 leading-relaxed">{mod.description}</p>
                </div>
                <span className="text-xs font-bold text-emerald-700 group-hover:translate-x-0.5 transition-transform">
                  Buka Modul &rarr;
                </span>
              </Link>
            );
          })}
        </section>

        {/* Referral Clinic Lookup */}
        <NearestClinicFinder />
      </main>
    </div>
  );
}
