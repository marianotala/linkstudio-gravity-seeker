import type { Metadata } from "next";
import { Montserrat } from "next/font/google";
import "./globals.css";

// TIPOGRAFÍA ÚNICA: Montserrat para TODO (brandbook GRAVITI p.7:
// cuerpo 400, titulares 500, acciones/cifras/énfasis 600). Un solo
// token --font-sans del que cuelga toda la app; las columnas numéricas
// alinean con font-variant-numeric: tabular-nums.
const montserrat = Montserrat({
  subsets: ["latin"],
  weight: ["400", "500", "600"],
  variable: "--font-sans",
});

export const metadata: Metadata = {
  title: "Seeker — GRAVITI",
  description: "Seeker — point of interest intelligence · GRAVITI",
};

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="es-MX">
      <body
        className={`${montserrat.variable} font-body bg-fondo text-texto-primario antialiased`}
      >
        {children}
      </body>
    </html>
  );
}
