'use client';

import React from 'react';
import { useParams } from 'next/navigation';
import { SyncJobsView } from '@/components/features/SyncJobsView';

export default function StoreSyncJobsPage() {
  const params = useParams();
  const channelId = String(params?.channelId || '');
  return <SyncJobsView channelId={channelId} />;
}
