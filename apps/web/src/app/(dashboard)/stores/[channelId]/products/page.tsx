'use client';

import React from 'react';
import { useParams } from 'next/navigation';
import { ProductsView } from '@/components/features/ProductsView';

export default function StoreProductsPage() {
  const params = useParams();
  const channelId = String(params?.channelId || '');
  return <ProductsView channelId={channelId} />;
}
