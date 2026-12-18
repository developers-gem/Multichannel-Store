'use client';

import React, { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Sidebar } from '@/components/layout/Sidebar';
import { TopNav } from '@/components/layout/TopNav';
import { useAuthStore, SEVEN_DAYS_MS } from '@/lib/store';
import { api } from '@/lib/api';
import { useCurrencyStore } from '@/lib/currency';

export default function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const router = useRouter();
  const { initialize, setAuth } = useAuthStore();
  const initializeCurrency = useCurrencyStore((s) => s.initializeCurrency);
  const [authChecked, setAuthChecked] = useState(false);

  useEffect(() => {
    let active = true;
    initialize();
    const token = typeof window !== 'undefined' ? localStorage.getItem('auth_access_token') : null;
    const refreshToken = typeof window !== 'undefined' ? localStorage.getItem('auth_refresh_token') : null;
    const lastActiveStr = typeof window !== 'undefined' ? localStorage.getItem('auth_last_active_at') : null;
    const lastActive = lastActiveStr ? parseInt(lastActiveStr, 10) : NaN;
    const isExpired = !isNaN(lastActive) && Date.now() - lastActive > SEVEN_DAYS_MS;

    if (!token || isExpired) {
      router.replace('/login');
      return;
    }

    const cachedUser = useAuthStore.getState().user;
    if (cachedUser) {
      initializeCurrency(useAuthStore.getState().organization?.defaultCurrency);
      setAuthChecked(true);
    }

    api
      .get('/auth/me')
      .then((res: any) => {
        if (!active) return;
        const payload = res?.data;
        if (payload?.user && payload?.organization) {
          const org = payload.organization;
          setAuth(
            {
              id: payload.user.id || payload.user._id,
              email: payload.user.email,
              firstName: payload.user.firstName,
              lastName: payload.user.lastName,
            },
            {
              id: org.id || org._id,
              name: org.name,
              slug: org.slug,
              role: payload.role || org.role || 'MEMBER',
              defaultCurrency: org.defaultCurrency,
            },
            localStorage.getItem('auth_access_token') || token,
            localStorage.getItem('auth_refresh_token') || refreshToken || undefined
          );
          initializeCurrency(org.defaultCurrency);
        }
        setAuthChecked(true);
      })
      .catch(() => {
        if (!active) return;
        if (!cachedUser) {
          router.replace('/login');
        }
      });

    return () => {
      active = false;
    };
  }, [initialize, setAuth, initializeCurrency, router]);

  if (!authChecked) {
    return (
      <div className="min-h-screen bg-slate-950 flex items-center justify-center text-xs text-slate-400">
        Verifying session...
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-slate-950 flex flex-col">
      <Sidebar />
      <TopNav />
      <main className="ml-64 flex-1 p-8 overflow-y-auto">
        <div className="max-w-7xl mx-auto space-y-6">
          {children}
        </div>
      </main>
    </div>
  );
}
