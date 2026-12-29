'use client';

import { useRouter } from 'next/navigation';
import { useEffect } from 'react';

export function Refresh({ pauseMs }: { pauseMs: number }) {
  const router = useRouter();

  useEffect(() => {
    let timer: number | undefined;

    function schedule() {
      window.clearInterval(timer);
      if (!document.hidden) timer = window.setInterval(() => router.refresh(), pauseMs);
    }

    function visibilityChanged() {
      schedule();
      if (!document.hidden) router.refresh();
    }

    schedule();
    document.addEventListener('visibilitychange', visibilityChanged);
    return () => {
      document.removeEventListener('visibilitychange', visibilityChanged);
      window.clearInterval(timer);
    };
  }, [router, pauseMs]);

  return null;
}
