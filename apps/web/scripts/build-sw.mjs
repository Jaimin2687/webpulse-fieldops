import {build} from 'esbuild'

await build({
  entryPoints: ['src/engine/sw-source.ts'],
  outfile: 'public/sw.js',
  bundle: true,
  platform: 'browser',
  target: ['es2022'],
})

await build({
  entryPoints: {
    'compute-worker': 'src/engine/compute.worker.ts',
    'telemetry-worker': 'src/engine/telemetry.worker.ts',
  },
  outdir: 'public/workers',
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: ['es2022'],
})
