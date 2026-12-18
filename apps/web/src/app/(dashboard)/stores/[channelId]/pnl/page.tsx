'use client';

import React from 'react';
import { useParams } from 'next/navigation';
import { PnLView } from '@/components/features/PnLView';

export default function StorePnLPage() {
  const params = useParams();
  const channelId = String(params?.channelId || '');
  return <PnLView channelId={channelId} />;
}
