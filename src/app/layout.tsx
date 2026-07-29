import type { Metadata } from 'next';
import { Providers } from './providers';
import './globals.css';

export const metadata: Metadata = {
  // Deliberately generic. The page title reaches browser history, the OS task
  // switcher, and screen-sharing software — no patient detail belongs in it.
  title: 'Session Review Console — Lakeside Behavioral Health',
  description: 'Clinical session and progress note review.',
  robots: { index: false, follow: false },
};

export const viewport = {
  width: 'device-width',
  initialScale: 1,
  // Not maximum-scale=1: pinch-zoom is an accessibility need, not a nuisance.
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
