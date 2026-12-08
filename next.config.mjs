/** @type {import('next').NextConfig} */
const nextConfig = {
  // node-unrar-js loads a .wasm file from disk, so it must not be bundled
  serverExternalPackages: ["node-unrar-js", "exceljs", "mdb-reader"],
  // Statically traced builds cannot see the optional Rust scanner (spawned by path, never
  // imported), so trace the shipped binaries explicitly. Keys are route globs, values are
  // project-root globs (Next.js `output` docs); `/*` covers every server route. A missing
  // binary simply matches nothing - the JavaScript scanner is the guaranteed fallback.
  outputFileTracingIncludes: {
    "/*": ["./bin/rust-scan/**/*", "./tools/mdb-fill/**/*", "./src/lib/fillWorker.ts"],
  },
  // The default Docker image runs `next start` with the full dependency tree (see Dockerfile).
  // Standalone output is opt-in so it can be verified in CI without changing that deployment:
  //   NETACT_STANDALONE=1 npm run build   ->   node .next/standalone/server.js
  ...(process.env.NETACT_STANDALONE === "1" ? { output: "standalone" } : {}),
};
export default nextConfig;
