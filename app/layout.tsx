import type { Metadata } from "next";
import Link from "next/link";
import Script from "next/script";
import NavLinks from "./NavLinks.tsx";
import ThemeToggle from "./ThemeToggle.tsx";
import "./globals.css";

export const metadata: Metadata = {
  title: "HaxenMed Restock Agent",
  description: "An agent that restocks a pharmacy and pays its suppliers in their own currency on Celo, inside limits the owner sets.",
};

const REPO = "https://github.com/vin-doh/haxen-restock-agent";
// Runs before the page paints, so a theme picked with the switch never flashes the other one first.
const themeScript = `try{var t=localStorage.getItem("theme");if(t==="light"||t==="dark")document.documentElement.dataset.theme=t}catch(e){}`;

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <body>
        <Script id="theme" strategy="beforeInteractive">{themeScript}</Script>
        <header className="top">
          <div className="wrap">
            <Link href="/" className="brand">
              <img src="/logo.png" alt="" width={30} height={30} />
              HaxenMed Restock Agent
            </Link>
            <NavLinks />
            <ThemeToggle />
          </div>
        </header>
        <main className="wrap">{children}</main>
        <footer>
          <div className="wrap">
            Built by HaxenTech for Agents Open for Business (Celo × Loops House), with Altana and Mento. Source:{" "}
            <a href={REPO}>github.com/vin-doh/haxen-restock-agent</a>.
          </div>
        </footer>
      </body>
    </html>
  );
}
