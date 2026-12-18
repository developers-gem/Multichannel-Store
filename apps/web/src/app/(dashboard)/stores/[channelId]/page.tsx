'use client';

import React from 'react';
import { useParams } from 'next/navigation';
import { DashboardView } from '@/components/features/DashboardView';

export default function StoreDashboardPage() {
  const params = useParams();
  const channelId = String(params?.channelId || '');
  return <DashboardView channelId={channelId} />;
}
