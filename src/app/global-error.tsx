"use client";

import { useEffect } from "react";
import { Geist, Geist_Mono } from "next/font/google";
import { Button } from "@/components/ui/button";
import { reportBrowserError } from "@/components/BrowserErrorRecorder";
import "./globals.css";

const geistSans = Geist({ variable: "--font-geist-sans", subsets: ["latin"] });
const geistMono = Geist_Mono({ variable: "--font-geist-mono", subsets: ["latin"] });

/**
 * A throw in the root layout (AFK-2873): afk's own app error page in place of
 * Next's default. It replaces the root layout, so there is no rail, status
 * bar or provider, and it brings its own document, fonts, `globals.css` and
 * dark theme, since Next gives it none (Next 16's `error.md`). One bare
 * centred card, in the UX standard's words (*A page that throws shows afk's
 * error page, with Reload*), titled *afk* as the not-found page is (AFK-867).
 *
 * It reports what it caught to the browser error record (AFK-2872) as kind
 * `app`, and shows neither the message nor the digest. Reload loads the page
 * afresh.
 */
export default function AppError({ error }: { error: Error & { digest?: string } }) {
  useEffect(() => {
    reportBrowserError("app", error, error.digest);
  }, [error]);

  return (
    <html lang="en" className={`${geistSans.variable} ${geistMono.variable} dark h-full antialiased`}>
      <body className="h-dvh">
        <title>afk</title>
        <main className="flex h-full items-center justify-center p-6">
          <div className="flex w-full max-w-sm flex-col items-center gap-4 rounded-xl border border-border bg-card p-6 text-center">
            <h1 className="text-lg font-semibold tracking-tight">afk hit an error</h1>
            <p className="text-muted-foreground text-sm">Reload to try again.</p>
            <Button onClick={() => window.location.reload()}>Reload</Button>
          </div>
        </main>
      </body>
    </html>
  );
}
