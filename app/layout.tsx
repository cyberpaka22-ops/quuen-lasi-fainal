import type { Metadata } from 'next';
import './globals.css';

export const metadata: Metadata = {
  title: 'Queen Lasii Mini — WhatsApp Multi-Bot Studio',
  description:
    'Create up to 100 isolated WhatsApp bots on Queen Lasii Mini with private PIN access, per-session settings, command controls, and status auto reply.',
  openGraph: {
    title: 'Queen Lasii Mini — WhatsApp Multi-Bot Studio',
    description:
      'Create up to 100 isolated WhatsApp bots on Queen Lasii Mini with private PIN access, per-session settings, command controls, and status auto reply.',
    type: 'website'
  },
  twitter: {
    card: 'summary_large_image',
    title: 'Queen Lasii Mini — WhatsApp Multi-Bot Studio',
    description:
      'Create up to 100 isolated WhatsApp bots on Queen Lasii Mini with private PIN access, per-session settings, command controls, and status auto reply.'
  }
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className="min-h-screen bg-[#f6f6f6] text-[#0a0a0a] antialiased" suppressHydrationWarning>
        {children}
      </body>
    </html>
  );
}
