'use client';

import React from 'react';
import { useParams } from 'next/navigation';
import { MappingsView } from '@/components/features/MappingsView';

export default function StoreMappingsPage() {
  const params = useParams();
  const channelId = String(params?.channelId || '');
  return <MappingsView channelId={channelId} />;
}
