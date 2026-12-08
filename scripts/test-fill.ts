/**
 * npm run test:fill - exercises the Java/Jackcess MDB writer end to end.
 *
 * Requires a JDK 17+ (javac) and a JRE 17+ (java) - CI installs Temurin 17. The script compiles
 * MdbFill.java from source, writes real rows with both the freshly compiled classes and the
 * shipped tools/mdb-fill/classes, and reads the result back with mdb-reader. It also verifies the
 * actionable missing/old-Java and missing-helper messages and cleans up its temp directory.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import MDBReader from "mdb-reader";
import {
  fillDatabase,
  javaMajorFromVersion,
  javaSpawnError,
  resolveJava,
  type FillSchema,
} from "../src/lib/fill";

const PROJ = path.join(__dirname, "..");
const TOOL = path.join(PROJ, "tools", "mdb-fill");
const JAR = path.join(TOOL, "jackcess-5.0.4.jar");
const SHIPPED_CLASSES = path.join(TOOL, "classes");
const SOURCE = path.join(TOOL, "MdbFill.java");
const FIXTURE = path.join(PROJ, "samples", "fixtures", "mdb-fill-test.mdb");
const SEP = process.platform === "win32" ? ";" : ":";

let pass = 0;
let fail = 0;

function assert(condition: boolean, label: string, detail = "") {
  if (condition) {
    pass++;
    console.log(`PASS  ${label}${detail ? " -> " + detail : ""}`);
  } else {
    fail++;
    console.log(`FAIL  ${label}${detail ? " -> " + detail : ""}`);
  }
}

function note(label: string, detail = "") {
  console.log(`SKIP  ${label}${detail ? " -> " + detail : ""}`);
}

function sha(file: string): string {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function tail(text: string | Buffer | null | undefined, lines = 3): string {
  return String(text ?? "").trim().split(/\r?\n/).slice(-lines).join(" ");
}

function runJava(java: string, classes: string, db: string, input: string) {
  return spawnSync(java, ["-Duser.timezone=UTC", "-cp", `${classes}${SEP}${JAR}`, "MdbFill", db], {
    input,
    encoding: "utf8",
    timeout: 60_000,
  });
}

function readRows(file: string): Record<string, unknown>[] {
  return new MDBReader(fs.readFileSync(file) as unknown as Buffer).getTable("Table1").getData() as unknown as Record<string, unknown>[];
}

function copyFixture(dest: string) {
  fs.copyFileSync(FIXTURE, dest);
  // Windows copyFile copies attributes; make sure the temp copy is writable for Jackcess.
  fs.chmodSync(dest, 0o666);
}

async function captureFillError(opts: { templatePath: string; outPath: string }): Promise<string> {
  const schema = {} as FillSchema;
  const xml = (async function* () {})();
  try {
    await fillDatabase({ ...opts, xml }, schema);
    return "";
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

async function main() {
  console.log("=== Testing Java MDB Fill helper ===\n");

  const java = resolveJava();
  const version = spawnSync(java, ["-version"], { encoding: "utf8", timeout: 15_000 });
  const major = javaMajorFromVersion(`${version.stderr ?? ""}${version.stdout ?? ""}`);
  assert(!version.error && version.status === 0, "Java runtime is available", `${java} (${major ?? "unknown"})`);
  assert(major !== null && major >= 17, "Java runtime is 17+", `major=${major ?? "unknown"}`);
  if (version.error || version.status !== 0 || major === null || major < 17) {
    console.log("\nInstall a JRE 17+ (or set JAVA_HOME / MDB_FILL_JAVA) and rerun npm run test:fill.");
    process.exit(1);
  }

  const javac = spawnSync("javac", ["-version"], { encoding: "utf8" });
  assert(!javac.error && javac.status === 0, "JDK compiler (javac) is available", tail(javac.stderr || javac.stdout, 1));
  if (javac.error || javac.status !== 0) {
    console.log("\nnpm run test:fill needs a JDK 17+ to compile tools/mdb-fill/MdbFill.java.");
    process.exit(1);
  }

  // Pure version parsing used by the runtime probe.
  assert(javaMajorFromVersion('openjdk version "17.0.21" 2026-11-17') === 17, "parses Java 17 version output");
  assert(javaMajorFromVersion('java version "1.8.0_402"') === 8, "parses legacy 1.x version output");
  assert(javaMajorFromVersion('openjdk version "21.0.1" 2024-01-16') === 21, "parses Java 21 version output");
  assert(javaMajorFromVersion("not a version") === null, "rejects unparseable version output");

  assert(fs.existsSync(SOURCE), "MdbFill.java source exists");
  assert(fs.existsSync(JAR), "Jackcess jar exists", JAR);
  assert(fs.existsSync(FIXTURE), "writable fill fixture exists", FIXTURE);

  const classBytes = fs.readFileSync(path.join(SHIPPED_CLASSES, "MdbFill.class"));
  assert(classBytes.readUInt16BE(6) === 61, "shipped MdbFill.class targets Java 17", `major=${classBytes.readUInt16BE(6)}`);

  const fixtureSha = sha(FIXTURE);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "netact-fill-test-"));
  try {
    const fresh = path.join(tmp, "classes");
    fs.mkdirSync(fresh);
    const compiled = spawnSync("javac", ["-cp", JAR, "-d", fresh, SOURCE], { encoding: "utf8", timeout: 120_000 });
    assert(compiled.status === 0, "MdbFill.java compiles from source", tail(compiled.stderr));
    assert(fs.existsSync(path.join(fresh, "MdbFill.class")), "fresh javac produced MdbFill.class");

    // 1) Freshly compiled classes: proves the source and JDK.
    const dbFresh = path.join(tmp, "fresh.mdb");
    copyFixture(dbFresh);
    const freshRun = runJava(java, fresh, dbFresh, "H\t1\tTable1\tA\tC\nR\t1\t0:fresh-write\t1:42\nE\n");
    assert(freshRun.status === 0, "fresh MdbFill exits 0", tail(freshRun.stderr));
    assert(/DONE 1 errors=0/.test(String(freshRun.stderr)), "fresh MdbFill wrote exactly one row", tail(freshRun.stderr));
    const freshRows = readRows(dbFresh);
    assert(
      freshRows.length === 2 && freshRows[1].A === "fresh-write" && freshRows[1].C === 42,
      "mdb-reader reads the freshly written row",
      JSON.stringify(freshRows),
    );

    // 2) Shipped classes: proves the artifact production actually spawns.
    assert(fs.existsSync(path.join(SHIPPED_CLASSES, "MdbFill.class")), "shipped MdbFill.class exists");
    const dbShipped = path.join(tmp, "shipped.mdb");
    copyFixture(dbShipped);
    const shippedRun = runJava(java, SHIPPED_CLASSES, dbShipped, "H\t1\tTable1\tA\tC\nR\t1\t0:shipped-write\t1:77\nE\n");
    assert(shippedRun.status === 0, "shipped MdbFill exits 0", tail(shippedRun.stderr));
    assert(/DONE 1 errors=0/.test(String(shippedRun.stderr)), "shipped MdbFill wrote exactly one row", tail(shippedRun.stderr));
    const shippedRows = readRows(dbShipped);
    assert(
      shippedRows.length === 2 && shippedRows[1].A === "shipped-write" && shippedRows[1].C === 77,
      "mdb-reader reads the shipped-classes row",
      JSON.stringify(shippedRows),
    );

    const savedJava = process.env.MDB_FILL_JAVA;
    const savedClasses = process.env.MDB_FILL_CLASSES;
    const savedJar = process.env.MDB_FILL_JAR;
    try {
      // 3) Missing Java through the real fillDatabase path.
      process.env.MDB_FILL_JAVA = path.join(tmp, "missing", process.platform === "win32" ? "java.exe" : "java");
      const missingJava = await captureFillError({ templatePath: dbShipped, outPath: dbShipped });
      assert(/Java 17\+ is required/.test(missingJava), "missing Java returns the actionable message", missingJava.slice(0, 180));
      assert(/MDB_FILL_JAVA/.test(missingJava), "missing-Java message names MDB_FILL_JAVA / JAVA_HOME");
      assert(/winget|brew|apt-get/.test(missingJava), "missing-Java message includes install commands");
      assert(!/at\s+.*fill\.ts/i.test(missingJava), "missing-Java message is not a raw stack trace");

      // 4) Missing helper classes.
      process.env.MDB_FILL_JAVA = savedJava ?? "";
      if (!savedJava) delete process.env.MDB_FILL_JAVA;
      process.env.MDB_FILL_CLASSES = path.join(tmp, "no-classes");
      const missingClasses = await captureFillError({ templatePath: dbShipped, outPath: dbShipped });
      assert(/dump helper is not built/.test(missingClasses), "missing classes return the helper message", missingClasses.slice(0, 180));
      assert(/build:fill/.test(missingClasses), "missing-helper message names npm run build:fill");

      // 5) Missing Jackcess jar.
      process.env.MDB_FILL_CLASSES = SHIPPED_CLASSES;
      process.env.MDB_FILL_JAR = path.join(tmp, "missing", "jackcess.jar");
      const missingJar = await captureFillError({ templatePath: dbShipped, outPath: dbShipped });
      assert(/dump helper is not built/.test(missingJar), "missing Jackcess jar returns the helper message");
      assert(/jackcess\.jar/.test(missingJar), "missing-jar message names the jar", missingJar.slice(0, 180));

      // 6) Old Java detection through the real probe (POSIX can fake a java executable).
      process.env.MDB_FILL_JAR = savedJar ?? JAR;
      if (!savedJar) delete process.env.MDB_FILL_JAR;
      if (process.platform !== "win32") {
        const fake = path.join(tmp, "fake-java");
        fs.writeFileSync(fake, '#!/bin/sh\necho \'openjdk version "11.0.2" 2024-01-16\' >&2\nexit 0\n');
        fs.chmodSync(fake, 0o755);
        process.env.MDB_FILL_JAVA = fake;
        const oldJava = await captureFillError({ templatePath: dbShipped, outPath: dbShipped });
        assert(/but Java 11 was found/.test(oldJava), "pre-17 Java is rejected with its version", oldJava.slice(0, 180));
      } else {
        note("pre-17 Java probe", "not simulated on Windows (POSIX fake-executable test)");
      }
    } finally {
      if (savedJava === undefined) delete process.env.MDB_FILL_JAVA;
      else process.env.MDB_FILL_JAVA = savedJava;
      if (savedClasses === undefined) delete process.env.MDB_FILL_CLASSES;
      else process.env.MDB_FILL_CLASSES = savedClasses;
      if (savedJar === undefined) delete process.env.MDB_FILL_JAR;
      else process.env.MDB_FILL_JAR = savedJar;
    }

    // 7) Shared spawn-error mapping used by both the sequential and parallel writer paths.
    const enoent = Object.assign(new Error("spawn java ENOENT"), { code: "ENOENT" }) as NodeJS.ErrnoException;
    assert(/no runnable Java/.test(javaSpawnError("java", enoent).message), "spawn ENOENT maps to the missing-Java message");
    const eacces = Object.assign(new Error("spawn java EACCES"), { code: "EACCES" }) as NodeJS.ErrnoException;
    assert(/permission denied/.test(javaSpawnError("java", eacces).message), "spawn EACCES maps to a permission message");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  assert(!fs.existsSync(tmp), "temporary test directory was removed");
  assert(sha(FIXTURE) === fixtureSha, "committed fill fixture was not modified");

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(2);
});
