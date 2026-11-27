import type { MetadataRoute } from "next";

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "ClinPrime CRM",
    short_name: "ClinPrime",
    description: "CRM inteligente para clínicas — WhatsApp, Funil, Agenda e IA",
    start_url: "/",
    display: "standalone",
    background_color: "#0b0d17",
    theme_color: "#6366f1",
    lang: "pt-BR",
    icons: [
      {
        src: "/favicon.ico",
        sizes: "any",
        type: "image/x-icon",
      },
    ],
  };
}
