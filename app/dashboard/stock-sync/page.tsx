'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { Loader2 } from 'lucide-react';

// This page used to be a demo with hardcoded suppliers ('1'..'10') and fake
// extracted products ('p1'..'p60') that never matched the database — syncing
// from it corrupted the offline queue with operations doomed to fail.
// The real supplier-invoice upload flow (AI extraction + review + atomic
// receiveInvoice) lives at /dashboard/invoices, so we redirect there.
export default function StockSyncRedirect() {
  const router = useRouter();

  useEffect(() => {
    router.replace('/dashboard/invoices');
  }, [router]);

  return (
    <div className="flex flex-col items-center justify-center min-h-[60vh] gap-4">
      <Loader2 className="animate-spin" size={32} style={{ color: '#0D9E6E' }} />
      <p className="text-sm font-medium" style={{ color: 'var(--muted, #64748B)' }}>
        Supplier invoice upload has moved to Invoices — redirecting…
      </p>
    </div>
  );
}
