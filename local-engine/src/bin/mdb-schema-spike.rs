//! SPIKE (Phase 3): deterministic MDB schema dump using the `jetdb` crate.
//!
//! Read-only by construction: this program opens the database through
//! `PageReader` (jetdb is a read-only library), reads the system catalog and
//! each table's TDEF page, and prints schema JSON. It never reads table data
//! rows and never writes anything to the database file.
//!
//! Usage: mdb-schema-spike <file.mdb|file.accdb> [--out <file.json>] [--hold-ms <n>]
//! (`--hold-ms` is a measurement aid: sleep after dumping so an external
//! sampler can read the process peak working set before exit.)
//! Output is deterministic: tables, indexes and relationships are sorted by
//! name; columns are sorted by (display_index, col_num) — the design-time
//! field order Access/Jackcess present.
//!
//! Exit codes: 0 ok · 2 usage · 3 open/format error (message on stderr).

use jetdb::{read_catalog, read_relationships, read_table_def, ObjectType, PageReader};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::process::ExitCode;

fn usage() -> ! {
    eprintln!("usage: mdb-schema-spike <database.mdb|database.accdb> [--out <file.json>]");
    std::process::exit(2);
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let mut path: Option<String> = None;
    let mut out: Option<String> = None;
    let mut hold_ms: u64 = 0;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--out" => {
                out = args.get(i + 1).cloned();
                i += 2;
            }
            "--hold-ms" => {
                hold_ms = args
                    .get(i + 1)
                    .and_then(|v| v.parse::<u64>().ok())
                    .filter(|n| *n <= 60_000)
                    .unwrap_or_else(|| usage());
                i += 2;
            }
            "-h" | "--help" => {
                println!("usage: mdb-schema-spike <database.mdb|database.accdb> [--out <file.json>] [--hold-ms <n>]");
                return ExitCode::SUCCESS;
            }
            other if other.starts_with('-') => {
                eprintln!("unknown argument: {other}");
                usage();
            }
            other => {
                if path.is_some() {
                    eprintln!("unexpected extra argument: {other}");
                    usage();
                }
                path = Some(other.to_string());
                i += 1;
            }
        }
    }
    let Some(path) = path else { usage() };

    let result = dump_schema(&path);
    if hold_ms > 0 {
        std::thread::sleep(std::time::Duration::from_millis(hold_ms));
    }
    match result {
        Ok(text) => {
            match &out {
                Some(dest) => {
                    if let Err(e) = std::fs::write(dest, format!("{text}\n")) {
                        eprintln!("error: cannot write {dest}: {e}");
                        return ExitCode::from(3);
                    }
                    eprintln!("wrote {dest}");
                }
                None => println!("{text}"),
            }
            ExitCode::SUCCESS
        }
        Err(message) => {
            eprintln!("error: {message}");
            ExitCode::from(3)
        }
    }
}

fn dump_schema(path: &str) -> Result<String, String> {
    let metadata = std::fs::metadata(path).map_err(|e| format!("cannot open {path}: {e}"))?;
    let file_name = std::path::Path::new(path)
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.to_string());

    let mut reader = PageReader::open(path).map_err(|e| format!("invalid or unsupported MDB {path}: {e}"))?;
    let catalog = read_catalog(&mut reader).map_err(|e| format!("cannot read catalog of {path}: {e}"))?;

    // Table objects only (system tables included, flagged), sorted by name.
    let mut entries: Vec<_> = catalog.iter().filter(|e| e.object_type == ObjectType::Table).collect();
    entries.sort_by(|a, b| a.name.cmp(&b.name));

    let mut tables: Vec<Value> = Vec::with_capacity(entries.len());
    for entry in &entries {
        match read_table_def(&mut reader, &entry.name, entry.table_page) {
            Ok(def) => {
                let mut columns: Vec<_> = def.columns.iter().collect();
                columns.sort_by_key(|c| (c.display_index, c.col_num));
                let name_by_col_num: HashMap<u16, &str> =
                    def.columns.iter().map(|c| (c.col_num, c.name.as_str())).collect();

                let column_json: Vec<Value> = columns
                    .iter()
                    .map(|col| {
                        json!({
                            "name": col.name,
                            "type": format!("{}", col.col_type),
                            "typeByte": col.col_type.to_byte(),
                            "colSizeBytes": col.col_size,
                            "shownSize": def.shown_size(col),
                            "isFixed": col.is_fixed,
                            "isVariableLength": col.col_type.is_variable_length(),
                            "autoNumber": col.is_auto_number(),
                            "precision": col.precision,
                            "scale": col.scale,
                            "colNum": col.col_num,
                            "displayIndex": col.display_index,
                        })
                    })
                    .collect();

                let mut indexes: Vec<Value> = def
                    .indexes
                    .iter()
                    .map(|idx| {
                        let cols: Vec<Value> = idx
                            .columns
                            .iter()
                            .map(|ic| {
                                json!({
                                    "column": name_by_col_num.get(&ic.col_num).copied().unwrap_or(""),
                                    "colNum": ic.col_num,
                                    "order": format!("{:?}", ic.order),
                                })
                            })
                            .collect();
                        json!({
                            "name": idx.name,
                            "indexNum": idx.index_num,
                            "indexType": idx.index_type,
                            "primaryKey": idx.index_type == 1,
                            "flags": idx.flags,
                            "columns": cols,
                        })
                    })
                    .collect();
                indexes.sort_by(|a, b| a["name"].as_str().cmp(&b["name"].as_str()));

                tables.push(json!({
                    "name": def.name,
                    "system": entry.is_system(),
                    "tablePage": entry.table_page,
                    "numRows": def.num_rows,
                    "columns": column_json,
                    "indexes": indexes,
                }));
            }
            Err(e) => {
                // Fail-soft per table: keep the dump complete and explicit.
                tables.push(json!({
                    "name": entry.name,
                    "system": entry.is_system(),
                    "tablePage": entry.table_page,
                    "numRows": null,
                    "columns": [],
                    "indexes": [],
                    "defError": format!("{e}"),
                }));
            }
        }
    }

    let (relationships, relationships_error) = match read_relationships(&mut reader) {
        Ok(rels) => {
            let mut list: Vec<Value> = rels
                .iter()
                .map(|rel| {
                    json!({
                        "name": rel.name,
                        "fromTable": rel.from_table,
                        "toTable": rel.to_table,
                        "referentialIntegrity": rel.has_referential_integrity(),
                        "flags": rel.flags,
                        "columns": rel.columns.iter().map(|c| json!({
                            "fromColumn": c.from_column,
                            "toColumn": c.to_column,
                        })).collect::<Vec<_>>(),
                    })
                })
                .collect();
            list.sort_by(|a, b| a["name"].as_str().cmp(&b["name"].as_str()));
            (list, None)
        }
        Err(e) => (Vec::new(), Some(format!("{e}"))),
    };

    let mut root = json!({
        "tool": "mdb-schema-spike",
        "crate": "jetdb 0.4.0",
        "file": file_name,
        "fileSizeBytes": metadata.len(),
        "readOnly": true,
        "tables": tables,
        "relationships": relationships,
        "counts": {
            "tables": entries.len(),
        },
    });
    if let Some(message) = relationships_error {
        root["relationshipsError"] = json!(message);
    }
    serde_json::to_string_pretty(&root).map_err(|e| format!("serialization failed: {e}"))
}
