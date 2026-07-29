'use client';

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { ApiError, NetworkError } from '@/lib/api';

export function Providers({ children }: { children: React.ReactNode }) {
  const router = useRouter();

  const [client] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            staleTime: 15_000,
            // Retry transport failures — a phone moving between cells drops a
            // request and gets it back a second later. Never retry a 4xx: the
            // answer will not change, and retrying a 401 just delays the
            // redirect to sign-in.
            retry: (failureCount, error) => {
              if (error instanceof ApiError) return false;
              if (error instanceof NetworkError) return failureCount < 3;
              return failureCount < 2;
            },
            retryDelay: (attempt) => Math.min(1000 * 2 ** attempt, 8000),
            refetchOnWindowFocus: true,
          },
          mutations: { retry: false },
        },
      }),
  );

  // A 401 anywhere means the session is gone — including the server-side idle
  // timeout, which the client cannot predict. Route to sign-in and say why.
  useEffect(() => {
    const unsubscribe = client.getQueryCache().subscribe((event) => {
      const error = event.query.state.error;
      if (error instanceof ApiError && error.isAuth) {
        router.replace(error.isIdleTimeout ? '/login?reason=idle' : '/login?reason=expired');
      }
    });
    return unsubscribe;
  }, [client, router]);

  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}
