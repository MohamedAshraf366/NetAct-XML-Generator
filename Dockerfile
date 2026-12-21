# Deploy target for hosts without a request-body size limit (Railway, Render, Fly.io, a VPS, ...).
# Using `next start` with the full dependency tree keeps the WASM/external packages
# (node-unrar-js, exceljs, mdb-reader) intact - no relying on outputFileTracing.
FROM node:22-slim AS base
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1

# Native unrar (RARLAB 7.x) - multi-GB RARs are then streamed straight into the scanner
# instead of being unpacked in memory by the WASM fallback (which is size-capped).
FROM base AS unrar
RUN apt-get update \
 && apt-get install -y --no-install-recommends curl ca-certificates \
 && curl -fL -o /tmp/rar.tgz https://www.rarlab.com/rar/rarlinux-x64-723.tar.gz \
 && tar -xzf /tmp/rar.tgz -C /tmp \
 && install -m 755 /tmp/rar/unrar /unrar

# Optional Rust XML scanner (src/lib/scanEngine.ts). Built with the locked dependencies and
# shipped as a single stripped binary; the app runs with RUST_SCAN_MODE=off unless an operator
# opts in, and falls back to JavaScript whenever the binary is missing or unhealthy.
FROM rust:1-slim AS rustscan
WORKDIR /src
COPY poc/rust-scan/Cargo.toml poc/rust-scan/Cargo.lock ./
COPY poc/rust-scan/src ./src
RUN cargo build --release --locked \
 && install -m 755 target/release/rust-scan /rust-scan \
 && /rust-scan --version

FROM base AS build
COPY package.json package-lock.json ./
RUN npm ci
# copy only the build inputs - edits to README/scripts/samples then don't invalidate the build layers
COPY tsconfig.json next.config.mjs postcss.config.mjs tailwind.config.ts ./
COPY src ./src
# Present at build time so Next.js output-file tracing (standalone builds) includes it.
COPY --from=rustscan /rust-scan ./bin/rust-scan/linux-x64/rust-scan
RUN chmod 755 ./bin/rust-scan/linux-x64/rust-scan \
 && mkdir -p public && npm run build \
 && rm -rf .next/cache \
 && npm prune --omit=dev

# Jackcess helper used by /fill (src/lib/fill.ts spawns it once per fill job).
# Compile with a JDK, ship only the small class files plus a JRE in the runtime image.
FROM eclipse-temurin:17-jdk AS filljava
WORKDIR /fill
COPY tools/mdb-fill/MdbFill.java tools/mdb-fill/jackcess-5.0.4.jar ./
RUN mkdir -p classes \
 && javac -cp jackcess-5.0.4.jar -d classes MdbFill.java \
 && test -f classes/MdbFill.class

FROM eclipse-temurin:17-jre AS jre

FROM base AS run
ENV NODE_ENV=production
# Public deployments must never let a visitor read arbitrary server files.
ENV ALLOW_LOCAL_FILES=false
# Small-CPU hosts (e.g. Altare free: 1.25 shared cores): cap fill workers and Java heap.
ENV MDB_FILL_WORKERS=2
ENV MDB_FILL_HEAP=-Xmx768m
COPY --from=unrar /unrar /usr/local/bin/unrar
COPY --chown=node:node --from=build /app/node_modules ./node_modules
COPY --chown=node:node --from=build /app/.next ./.next
# The fill worker is spawned with tsx at runtime (seekable XML file -> parallel parse).
COPY --chown=node:node --from=build /app/src ./src
COPY --chown=node:node --from=build /app/public ./public
COPY --chown=node:node --from=build /app/package.json ./package.json
COPY --chown=node:node --from=build /app/next.config.mjs ./next.config.mjs
# Optional Rust scanner: deployed disabled (RUST_SCAN_MODE=off is the permanent default) and
# verified at image build time so a glibc/executable mismatch fails the build, not a request.
COPY --from=rustscan /rust-scan ./bin/rust-scan/linux-x64/rust-scan
ENV RUST_SCAN_BIN=/app/bin/rust-scan/linux-x64/rust-scan
ENV RUST_SCAN_MODE=off
RUN chmod 755 /app/bin/rust-scan/linux-x64/rust-scan \
 && /app/bin/rust-scan/linux-x64/rust-scan --version
# /fill needs a Java 17 runtime, the compiled helper and its Jackcess jar.
COPY --from=jre /opt/java/openjdk /opt/java/openjdk
COPY --chown=node:node --from=filljava /fill/classes ./tools/mdb-fill/classes
COPY --chown=node:node tools/mdb-fill/jackcess-5.0.4.jar ./tools/mdb-fill/jackcess-5.0.4.jar
ENV JAVA_HOME=/opt/java/openjdk
ENV PATH="/opt/java/openjdk/bin:$PATH"
# Fail the image build if the JRE or the compiled helper/jar are missing.
RUN java -version \
 && test -f /app/tools/mdb-fill/classes/MdbFill.class \
 && test -f /app/tools/mdb-fill/jackcess-5.0.4.jar
# Writable scratch volume for remote backend jobs (downloaded inputs + generated ZIP).
RUN mkdir -p /data/tmp && chown node:node /data/tmp
# The build stages run as root; the server itself does not.
USER node
EXPOSE 3000
# Bind to all interfaces so the platform's proxy can reach the server.
ENV HOSTNAME=0.0.0.0
CMD ["sh", "-c", "exec node --expose-gc node_modules/next/dist/bin/next start -H 0.0.0.0 -p ${PORT:-3000}"]
