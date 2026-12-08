# mdb-fill (Jackcess helper)

`MdbFill.java` is the small writer process used by `/fill` (`src/lib/fill.ts`). It reads a simple tab-separated
protocol from stdin and inserts rows into the Access dump with [Jackcess](https://jackcess.sourceforge.io/):

```
H<TAB>id<TAB>table<TAB>col1<TAB>col2...    declare the column order once per table
R<TAB>id<TAB>idx:value<TAB>idx:value...   one row; "idx" is the column index
E                                        end of input
```

Values are raw UTF-8. Tabs, newlines, carriage returns and backslashes are escaped with a backslash; `!` means an empty
string and a literal `!` is sent as `\!`. Columns without a value are omitted. Progress and per-value errors are
written to stderr (`ROWS ...`, `ERR <table> <reason>`, `DONE`, plus optional timing counters).

## Build

A **JDK 17+** is needed to compile (the runtime only needs a **JRE 17+**). From the project root:

```bash
npm run build:fill
```

The equivalent command is:

```bash
javac -cp tools/mdb-fill/jackcess-5.0.4.jar -d tools/mdb-fill/classes tools/mdb-fill/MdbFill.java
```

The Docker image compiles the helper during the build and ships only a Temurin JRE 17 plus `classes/`.
Next.js standalone builds trace `tools/mdb-fill/**/*` and `src/lib/fillWorker.ts`.

`npm run test:fill` needs a JDK 17+: it compiles `MdbFill.java`, writes a real row into
`samples/fixtures/mdb-fill-test.mdb` with both freshly compiled and shipped classes, reads it back
with `mdb-reader`, checks the missing/old-Java and missing-helper messages, and removes its temp
files. GitHub Actions installs Temurin 17 and runs it alongside `npm run test:mdb`.

## Usage

```bash
java -Xmx448m -Duser.timezone=UTC -cp "classes;jackcess-5.0.4.jar" MdbFill path/to/dump.mdb
```

Use `:` instead of `;` on Linux/macOS. `src/lib/fill.ts` passes the heap, classpath and UTC timezone itself, and
finds Java through `MDB_FILL_JAVA`, `JAVA_HOME`, a portable `tools/jre`, common install locations, or `PATH`. It
probes `java -version` once per binary (cached) and rejects pre-17 runtimes with an actionable message. Set
`MDB_FILL_CLASSES` / `MDB_FILL_JAR` only when the defaults do not fit. The writer heap defaults to `-Xmx448m`; rows are
inserted in batches of 500 (`MDB_FILL_BATCH`, also `MDB_FILL_GLOBAL_BATCH`).

## Third-party

`jackcess-5.0.4.jar` is Jackcess 5.0.4, licensed under the Apache License 2.0 (see the `LICENSE`/`NOTICE` files in the
Jackcess distribution).
