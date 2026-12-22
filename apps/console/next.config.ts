import type { NextConfig } from 'next'

export default {
  devIndicators: false,
  transpilePackages: ['@bloatato/contracts', '@bloatato/domain', '@bloatato/instagram'],
  async rewrites() {
    return [{ source: '/api/:path*', destination: `http://127.0.0.1:${process.env.API_PORT || 3001}/api/:path*` }]
  },
} satisfies NextConfig
