import { build } from 'esbuild'
import { mkdir } from 'node:fs/promises'

// ssh2's npm package runs an install script that tries to compile an optional
// native crypto binding. pnpm therefore asks the profile owner to approve build
// scripts for this plugin. Bundling ssh2 (and its pure-JS dependencies) into one
// file we ship removes that install-time build: the bundle uses the same
// pure-JavaScript fallback ssh2 uses when the optional native binding is absent.
const banner = `/*!
 * Bundled third-party code for dsh-remote-workspace (pure JavaScript, no native bindings).
 * ssh2 1.17.0, asn1 0.2.6, bcrypt-pbkdf 1.0.2, tweetnacl 0.14.5, safer-buffer 2.1.2.
 * License texts: THIRD-PARTY-NOTICES.md in the source repository.
 */`

await mkdir('lib/vendor', { recursive: true })
await build({
  entryPoints: ['node_modules/ssh2/lib/index.js'],
  bundle: true,
  write: true,
  format: 'cjs',
  platform: 'node',
  target: ['node22'],
  outfile: 'lib/vendor/ssh2.cjs',
  // Optional native acceleration is not bundled; ssh2 falls back to pure JS.
  external: ['cpu-features', 'nan'],
  charset: 'utf8',
  legalComments: 'inline',
  logLevel: 'warning',
})
console.log('ssh2 bundle written: lib/vendor/ssh2.cjs')
