/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  experimental: {
    // el system prompt del agente se lee del disco en tiempo de ejecución
    outputFileTracingIncludes: {
      "/api/agente": ["./lib/agent/system.md"],
    },
  },
};

export default nextConfig;
