import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import './styles.css';

export const metadata: Metadata = {
  title: { default: 'ProfitGuard AI', template: '%s | ProfitGuard AI' },
  description: 'ProfitGuard AI checks supplier invoices for price increases and possible duplicates, and shows the line behind every finding.',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return <html lang="en"><body>{children}</body></html>;
}
