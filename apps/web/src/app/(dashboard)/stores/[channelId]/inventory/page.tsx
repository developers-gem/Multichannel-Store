'use client';

import React from 'react';
import { useParams } from 'next/navigation';
import { InventoryView } from '@/components/features/InventoryView';

export default function StoreInventoryPage() {
  const params = useParams();
  const channelId = String(params?.channelId || '');
  return <InventoryView channelId={channelId} />;
}
