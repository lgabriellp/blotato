import type { NextConfig } from 'next'

export default {
  devIndicators: false,
  transpilePackages: ['@blotato/contracts', '@blotato/domain', '@blotato/instagram'],
  async rewrites() {
    return [{ source: '/api/:path*', destination: `http://127.0.0.1:${process.env.API_PORT || 3001}/api/:path*` }]
  },
} satisfies NextConfig
