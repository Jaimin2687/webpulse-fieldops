import process from "node:process"

if (process.env.VERCEL && !process.env.API_ORIGIN) {
  throw new Error('Set API_ORIGIN to the deployed Fastify service before deploying the frontend.')
}
const backend = process.env.API_ORIGIN ?? 'http://127.0.0.1:4000'

export default {
  transpilePackages: ['@webpulse/pulse-core', '@webpulse/chaos-engine'],
  async rewrites() {
    return [{source: '/api/:path*', destination: backend + '/api/:path*'}]
  },
  async headers() {
    return [{source: '/sw.js', headers: [{key: 'Cache-Control', value: 'no-cache'}]}]
  },
}
