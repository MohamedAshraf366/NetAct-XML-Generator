//! Row-production data model (Phase 4 spike).
//!
//! These types mirror the JS shapes in `src/lib/fill.ts`:
//! `FillCol`/`FillTable` (catalog order + lower-case index), `MetaCols`
//! (status/last_modified/last_actual_import positions), `FillRow`
//! (table + sparse ordered values + meta), and `IdCol` (distName id columns).

use crate::value_conversion::ConvertKind;
use std::collections::HashMap;
use std::sync::Arc;

#[derive(Debug, Clone)]
pub struct FillCol {
    pub name: String,
    /// jetdb `ColumnType` display name (e.g. "Text", "Long", "Timestamp").
    pub type_name: String,
    /// Access type code byte (`ColumnType::to_byte`).
    pub type_byte: u8,
    /// Stored column size in bytes (`ColumnDef.col_size`).
    pub size_bytes: u16,
    /// Size as Access shows it: characters for TEXT, bytes otherwise
    /// (`TableDef::shown_size`) — the TEXT truncation limit in the Java writer.
    pub shown_size: u16,
}

impl FillCol {
    pub fn convert_kind(&self) -> ConvertKind {
        ConvertKind::for_type_name(&self.type_name)
    }
}

#[derive(Debug, Clone)]
pub struct FillTable {
    pub name: String,
    /// Columns in ordinal (display) position order, like `mdb-reader`/`getColumns()`.
    pub cols: Vec<FillCol>,
    /// lower-case column name -> position in `cols` (JS `FillTable.index`).
    pub index: HashMap<String, usize>,
}

impl FillTable {
    pub fn col_index(&self, lower_name: &str) -> Option<usize> {
        self.index.get(lower_name).copied()
    }
}

/// Positions of the NetAct meta columns in a table (absent = `None`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct MetaCols {
    pub status: Option<usize>,
    pub modified: Option<usize>,
    pub imported: Option<usize>,
}

pub fn meta_of(table: &FillTable) -> MetaCols {
    MetaCols {
        status: table.col_index("status"),
        modified: table.col_index("last_modified"),
        imported: table.col_index("last_actual_import"),
    }
}

/// The two JS value shapes a `FillRow` can carry (`string | number`).
/// Numbers only arise for generated `listId` values in practice.
#[derive(Debug, Clone, PartialEq)]
pub enum CellValue {
    Text(String),
    Int(i64),
}

impl CellValue {
    pub fn as_text(&self) -> String {
        match self {
            CellValue::Text(s) => s.clone(),
            CellValue::Int(n) => n.to_string(),
        }
    }
    pub fn is_empty_text(&self) -> bool {
        matches!(self, CellValue::Text(s) if s.is_empty())
    }
}

/// Insertion-ordered sparse values, mirroring JS `Map<number, string|number>`
/// (setting an existing key replaces the value but keeps its position).
#[derive(Debug, Clone, Default)]
pub struct OrderedValues {
    pairs: Vec<(usize, CellValue)>,
}

impl OrderedValues {
    pub fn new() -> Self {
        OrderedValues { pairs: Vec::new() }
    }
    pub fn set(&mut self, col: usize, value: CellValue) {
        if let Some(existing) = self.pairs.iter_mut().find(|(c, _)| *c == col) {
            existing.1 = value;
        } else {
            self.pairs.push((col, value));
        }
    }
    pub fn get(&self, col: usize) -> Option<&CellValue> {
        self.pairs.iter().find(|(c, _)| *c == col).map(|(_, v)| v)
    }
    pub fn has(&self, col: usize) -> bool {
        self.pairs.iter().any(|(c, _)| *c == col)
    }
    pub fn iter(&self) -> impl Iterator<Item = &(usize, CellValue)> {
        self.pairs.iter()
    }
    pub fn len(&self) -> usize {
        self.pairs.len()
    }
    pub fn is_empty(&self) -> bool {
        self.pairs.is_empty()
    }
}

/// One table-id column reference: target column position + distName id key.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IdCol {
    pub col: usize,
    pub key: String,
}

/// One produced row: destination table, sparse values, meta positions.
#[derive(Debug, Clone)]
pub struct FillRow {
    pub table: Arc<FillTable>,
    pub values: OrderedValues,
    pub meta: MetaCols,
}
