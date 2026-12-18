'use client';

import React from 'react';
import { useParams } from 'next/navigation';
import { OrdersView } from '@/components/features/OrdersView';

export default function StoreOrdersPage() {
  const params = useParams();
  const channelId = String(params?.channelId || '');
  return <OrdersView channelId={channelId} />;
}
