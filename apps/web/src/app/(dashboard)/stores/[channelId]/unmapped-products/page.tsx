'use client';

import React from 'react';
import { useParams } from 'next/navigation';
import { UnmappedProductsView } from '@/components/features/UnmappedProductsView';

export default function StoreUnmappedProductsPage() {
  const params = useParams();
  const channelId = String(params?.channelId || '');
  return <UnmappedProductsView channelId={channelId} />;
}
