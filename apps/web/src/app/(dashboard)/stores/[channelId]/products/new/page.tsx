'use client';

import React from 'react';
import { useParams } from 'next/navigation';
import { AddProductView } from '@/components/features/AddProductView';

export default function StoreAddProductPage() {
  const params = useParams();
  const channelId = String(params?.channelId || '');
  return <AddProductView channelId={channelId} />;
}
