import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Mirro — Realtime Collaborative Whiteboard & AI Facilitator",
  description: "Infinite canvas with CRDT realtime sync, offline merge, and AI facilitator",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className="bg-slate-50 text-slate-900 antialiased">{children}</body>
    </html>
  );
}
