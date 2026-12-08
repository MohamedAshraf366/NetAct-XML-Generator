# Java runtime for `/fill` (MDB dump writer)

The converter (`/`, `/create-xml`) and the MDB **reader** are pure JavaScript. Only `/fill` — the
NetAct dump writer — needs Java: `src/lib/fill.ts` spawns the Jackcess helper
`tools/mdb-fill/MdbFill.java` once per job and streams rows to it over stdin.

This document is the single setup/operations reference for Windows, macOS, Linux, GitHub Actions,
Docker, standalone builds, and production.

## Runtime vs build requirement

| Need | Requirement | Why |
|---|---|---|
| Running `/fill` | **JRE 17+** | `tools/mdb-fill/classes/MdbFill.class` is precompiled Java 17 bytecode (major 61). Jackcess 5.0.4 itself is Java 11 bytecode (major 55). |
| Rebuilding the helper | **JDK 17+** | `javac` is only needed for `npm run build:fill` / the Docker build. |
| MDB reading (`/api/convert`, `/api/inspect`, `test:mdb`) | none | `mdb-reader` is JavaScript/wasm. |

A JRE is enough in production. The JDK is a build-time tool.

## Detection order and configuration

`resolveJava()` checks, in order:

1. `MDB_FILL_JAVA` — explicit executable path (or `java`).
2. `JAVA_HOME` — standard JDK/JRE directory (`$JAVA_HOME/bin/java`).
3. `./tools/jre` — portable runtime next to the project.
4. Common installer locations (Windows: Program Files / Local AppData / `.jdks`; macOS:
   `/Library/Java/JavaVirtualMachines`; Linux: `/usr/bin`, `/usr/local/bin`, `/opt/java/openjdk`).
5. `java` on `PATH`.

Before starting a writer, the app probes `java -version` once (cached per binary) and rejects a
runtime older than 17 with an explicit message. It also verifies that `tools/mdb-fill/classes/MdbFill.class`
and `tools/mdb-fill/jackcess-5.0.4.jar` exist. The same actionable errors are used for the sequential
and parallel (≥64 MB) writer paths.

| Variable | Default | Meaning |
|---|---|---|
| `MDB_FILL_JAVA` | auto-detect | Java executable used by the dump writer |
| `JAVA_HOME` | auto-detect | Standard Java runtime directory |
| `MDB_FILL_CLASSES` | `tools/mdb-fill/classes` | Compiled `MdbFill.class` directory |
| `MDB_FILL_JAR` | `tools/mdb-fill/jackcess-5.0.4.jar` | Jackcess classpath |
| `MDB_FILL_HEAP` | `-Xmx448m` | Writer heap |
| `MDB_FILL_WORKERS` | `max(2, min(4, CPUs - 1))` | Parallel XML parser workers (large files) |
| `NETACT_TMP_DIR` | OS temp dir | Upload/job/ZIP scratch space (writable) |

No secrets are involved; do not put credentials in `MDB_FILL_JAVA` or any of these variables.

## Platform setup

Install commands are examples — do not change system environment variables on a machine unless you
own it. `MDB_FILL_JAVA` is the no-install/no-PATH option (point it at an existing `java`).

### Windows

```powershell
# Runtime only (recommended for the app):
winget install --id EclipseAdoptium.Temurin.17.JRE -e
# Build tool (only if rebuilding tools/mdb-fill/classes):
winget install --id EclipseAdoptium.Temurin.17.JDK -e
```

Or run with an explicit runtime, without changing `PATH`/`JAVA_HOME`:

```powershell
$env:MDB_FILL_JAVA = "C:\Program Files\Eclipse Adoptium\jdk-17...\bin\java.exe"
npm start
```

### macOS

```bash
brew install --cask temurin@17          # JDK (includes a runtime)
# runtime-only alternative: install a Temurin JRE package, or:
export MDB_FILL_JAVA="$(/usr/libexec/java_home -v 17)/bin/java"
```

### Debian/Ubuntu

```bash
sudo apt-get update
sudo apt-get install -y openjdk-17-jre-headless   # runtime
# sudo apt-get install -y openjdk-17-jdk-headless # only to compile
```

### Portable runtime

Extract a JRE 17+ into `tools/jre/` (git-ignored). `tools/jre/bin/java` is picked up automatically.
Docker ignores `tools/jre` because the image ships its own runtime.

## Local development

```bash
npm ci
npm run build:fill     # JDK 17+; rebuilds tools/mdb-fill/classes from source
npm run test:fill      # JDK 17+; real write + read, error paths, cleanup
npm run test:mdb       # reader-only (no Java)
npm start              # or: npm run dev
```

`test:mdb` does **not** exercise Java. `test:fill` does: it compiles the helper, inserts real rows
with both freshly compiled and shipped classes, reads them back with `mdb-reader`, checks the
missing/old-Java and missing-helper messages, and removes its temp directory.

The writable fixture `samples/fixtures/mdb-fill-test.mdb` is a tiny Jackcess database used only by
`test:fill`; the committed `mdb-reader-test.mdb` is write-protected, so it is not used for writing.

## GitHub Actions

`.github/workflows/scan-ci.yml` installs Temurin 17 in the scanner matrix, runs `npm run test:mdb`
and `npm run test:fill`, checks the standalone-traced helper files, and runs a Java `MdbFill` smoke
test inside the Docker image. `tools/**` changes trigger the workflow.

## Docker

The image is the recommended production target because it contains everything `/fill` needs:

- `eclipse-temurin:17-jdk` compiles `MdbFill.java` into `classes/` during the build.
- The runtime keeps the **full Eclipse Temurin JRE 17** (jlink is intentionally not used in this
  release) with `JAVA_HOME=/opt/java/openjdk` and Java on `PATH`.
- `tools/mdb-fill/classes` + `jackcess-5.0.4.jar` are copied into `/app/tools/mdb-fill`.
- The build fails early if the JRE or helper files are missing (`java -version` + `test -f`).
- The server runs as the non-root `node` user. `RUST_SCAN_MODE=off` is unchanged.

```bash
docker build -t netact .
docker run --rm -p 3000:3000 netact
# /fill works out of the box; no Java installation on the host is required.
```

## Standalone builds

`NETACT_STANDALONE=1 npm run build` traces `tools/mdb-fill/**/*` and `src/lib/fillWorker.ts` into
`.next/standalone`. The standalone server still needs a JRE 17+ from the host (or `MDB_FILL_JAVA`);
it does not bundle a runtime. Either install Java on the host, point `MDB_FILL_JAVA` at one, or ship
a portable runtime separately (for example copy it next to the standalone server and set
`MDB_FILL_JAVA=/path/to/java`).

## Production checklist

1. `/fill` host has JRE 17+ reachable through `MDB_FILL_JAVA` / `JAVA_HOME` / `tools/jre` / `PATH`,
   **or** deploy the Docker image (recommended).
2. `NETACT_TMP_DIR` (if set) is writable and has room for the XML + template copy + ZIP.
3. `unrar` is on `PATH` only for `.rar` exports.
4. Leave `MDB_FILL_HEAP` / `MDB_FILL_WORKERS` defaults unless the host is small.
5. Do not set `RUST_SCAN_MODE=shadow`/`auto` for production; it remains `off`.
6. Serverless platforms without Java or writable disk cannot run `/fill`; use Docker or a VPS.

## Troubleshooting

| Message | Fix |
|---|---|
| `Java 17+ is required ... but no runnable Java was found` | Install a JRE 17+ or set `MDB_FILL_JAVA`/`JAVA_HOME`. Docker users should use the image. |
| `... but Java 11 was found` | Point `MDB_FILL_JAVA`/`JAVA_HOME` at Java 17+. |
| `The NetAct dump helper is not built` | Run `npm run build:fill` (JDK 17+) or use the Docker image; for standalone, ship `tools/mdb-fill` or set `MDB_FILL_CLASSES`/`MDB_FILL_JAR`. |
| `permission denied` starting Java | Make the executable readable/executable for the server user; check container mounts. |
| Java starts but cannot write the dump | Check free disk, template writability, and `NETACT_TMP_DIR`. |

## Verification commands

```bash
npm run typecheck
npm run test:fill
npm run test:mdb
npm run verify
npm run test:scan
npm run scan:parity
npm run build
```

Docker image and GitHub Actions results must be reported as **NOT RUN** until those environments
actually execute them.
