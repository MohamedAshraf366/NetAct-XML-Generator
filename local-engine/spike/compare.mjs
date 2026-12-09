// Comparator: Rust jetdb spike dump vs Jackcess dump (spike tooling, not shipped code).
// Generate inputs first, e.g.:
//   mdb-schema-spike samples/fixtures/mdb-fill-test.mdb --out rust-fill-test.json
//   java -cp "<classes>;tools/mdb-fill/jackcess-5.0.4.jar" SchemaDump <copy.mdb> > java-fill-test.json
//   node compare.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const dir = path.dirname(fileURLToPath(import.meta.url));
const pairs = [
  ["mdb-fill-test.mdb", "rust-fill-test.json", "java-fill-test.json"],
  ["mdb-reader-test.mdb", "rust-reader-test.json", "java-reader-test.json"],
];

let failures = 0;
const check = (cond, label, extra = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${extra ? ` -> ${extra}` : ""}`);
  if (!cond) failures++;
};

for (const [fixture, rustFile, javaFile] of pairs) {
  console.log(`\n=== ${fixture} ===`);
  const rust = JSON.parse(fs.readFileSync(path.join(dir, rustFile), "utf8").replace(/^\uFEFF/, ""));
  const java = JSON.parse(fs.readFileSync(path.join(dir, javaFile), "utf8").replace(/^\uFEFF/, ""));

  const rustTables = new Map(rust.tables.map((t) => [t.name, t]));
  const javaTables = new Map(java.tables.map((t) => [t.name, t]));
  const rustUser = [...rustTables.keys()].filter((n) => !n.startsWith("MSys"));
  const javaUser = [...javaTables.keys()].filter((n) => !n.startsWith("MSys"));
  const rustSys = [...rustTables.keys()].filter((n) => n.startsWith("MSys"));
  console.log(`tables: rust=${rustTables.size} (user=${rustUser.length}, MSys=${rustSys.length}) java=${javaTables.size} (user=${javaUser.length})`);
  check(
    JSON.stringify([...rustUser].sort()) === JSON.stringify([...javaUser].sort()),
    "user table name sets equal",
    `rust-only=${rustUser.filter((n) => !javaTables.has(n)).join(",")} java-only=${javaUser.filter((n) => !rustTables.has(n)).join(",")}`,
  );

  const typePairs = new Map();
  let columnProblems = 0;
  let indexProblems = 0;
  for (const name of rustUser) {
    const rt = rustTables.get(name);
    const jt = javaTables.get(name);
    if (!jt) continue;
    const rCols = rt.columns.map((c) => c.name);
    const jCols = jt.columns.map((c) => c.name);
    if (JSON.stringify(rCols) !== JSON.stringify(jCols)) {
      columnProblems++;
      console.log(`  COLUMN ORDER/SET differ ${name}: rust=[${rCols.join(",")}] java=[${jCols.join(",")}]`);
    }
    const jByName = new Map(jt.columns.map((c) => [c.name, c]));
    for (const rc of rt.columns) {
      const jc = jByName.get(rc.name);
      if (!jc) continue;
      const key = `${rc.type}(${rc.typeByte}) <-> ${jc.type}(${jc.typeByte})`;
      typePairs.set(key, (typePairs.get(key) ?? 0) + 1);
      const rustSize = rc.type === "Text" ? rc.shownSize : rc.colSizeBytes;
      const javaSize = jc.type === "TEXT" ? jc.lengthInUnits : jc.length;
      if (rustSize !== javaSize) {
        columnProblems++;
        console.log(`  SIZE differ ${name}.${rc.name}: rust=${rustSize} (${rc.type}${rc.type === "Text" ? " shown" : " bytes"}) java=${javaSize} (${jc.type})`);
      }
      if (rc.isVariableLength !== jc.isVariableLength) {
        columnProblems++;
        console.log(`  VARLEN differ ${name}.${rc.name}: rust=${rc.isVariableLength} java=${jc.isVariableLength}`);
      }
      if (rc.autoNumber !== jc.autoNumber) {
        columnProblems++;
        console.log(`  AUTONUMBER differ ${name}.${rc.name}: rust=${rc.autoNumber} java=${jc.autoNumber}`);
      }
    }
    // indexes by name (user tables)
    const rIdx = new Map((rt.indexes ?? []).map((i) => [i.name, i]));
    const jIdx = new Map((jt.indexes ?? []).map((i) => [i.name, i]));
    const idxNames = new Set([...rIdx.keys(), ...jIdx.keys()]);
    for (const iname of idxNames) {
      const ri = rIdx.get(iname);
      const ji = jIdx.get(iname);
      if (!ri || !ji) {
        indexProblems++;
        console.log(`  INDEX presence differ ${name}.${iname}: rust=${Boolean(ri)} java=${Boolean(ji)}`);
        continue;
      }
      const rCols2 = (ri.columns ?? []).map((c) => c.column);
      const jCols2 = (ji.columns ?? []).map((c) => c.column);
      if (JSON.stringify(rCols2) !== JSON.stringify(jCols2)) {
        indexProblems++;
        console.log(`  INDEX columns differ ${name}.${iname}: rust=[${rCols2}] java=[${jCols2}]`);
      }
      if (ri.primaryKey !== ji.primaryKey) {
        indexProblems++;
        console.log(`  INDEX pk differ ${name}.${iname}: rust type=${ri.indexType} java=${ji.primaryKey}`);
      }
      const rOrd = (ri.columns ?? []).map((c) => String(c.order).toLowerCase().startsWith("desc") ? "DESCENDING" : "ASCENDING");
      const jOrd = (ji.columns ?? []).map((c) => c.order);
      if (JSON.stringify(rOrd) !== JSON.stringify(jOrd)) {
        indexProblems++;
        console.log(`  INDEX order differ ${name}.${iname}: rust=[${rOrd}] java=[${jOrd}] (raw rust=${JSON.stringify((ri.columns ?? []).map((c) => c.order))})`);
      }
    }
  }
  console.log("type pairs (rust <-> jackcess):");
  for (const [k, v] of [...typePairs.entries()].sort()) console.log(`  ${k}  x${v}`);
  check(columnProblems === 0, "columns (order, sizes, varlen, autonumber) exact", `${columnProblems} problems`);
  check(indexProblems === 0, "indexes (names, columns, pk, order) exact", `${indexProblems} problems`);
  console.log(`relationships: rust=${rust.relationships?.length ?? 0} (java dump exposes none)`);
  if ((rust.relationships?.length ?? 0) > 0) console.log("  rust relationships:", JSON.stringify(rust.relationships).slice(0, 400));
}

console.log(`\n${failures ? `${failures} FAILING checks` : "ALL COMPARISON CHECKS PASSED"}`);
process.exit(failures ? 1 : 0);
