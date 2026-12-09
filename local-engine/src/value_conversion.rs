//! Jackcess-compatible value conversion (Phase 4 spike).
//!
//! This ports `MdbFill.convert()` + `parseRow()` semantics from
//! `tools/mdb-fill/MdbFill.java` — the exact rules the Java writer applies to
//! each H/R pair — so converted values can be compared without writing any
//! MDB. Java is the reference; expectations in the unit tests below are
//! derived by hand from that source (no Java execution was used to produce
//! them), and the known approximation points are documented per function.

use crate::row_model::{FillRow, FillTable};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConvertKind {
    Boolean,
    Byte,
    Int,
    Long,
    Decimal,
    Double,
    Date,
    TextTruncate,
    TextVerbatim,
    DefaultString,
}

impl ConvertKind {
    pub fn for_type_name(type_name: &str) -> Self {
        match type_name {
            "Boolean" => ConvertKind::Boolean,
            "Byte" => ConvertKind::Byte,
            "Int" => ConvertKind::Int,
            "Long" => ConvertKind::Long,
            "Money" | "Numeric" | "BigInt" => ConvertKind::Decimal,
            "Float" | "Double" => ConvertKind::Double,
            "Timestamp" | "DateTimeExtended" => ConvertKind::Date,
            "Text" => ConvertKind::TextTruncate,
            "Memo" => ConvertKind::TextVerbatim,
            _ => ConvertKind::DefaultString,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum Converted {
    Null,
    Bool(bool),
    Byte(i8),
    Int(i32),
    Long(i64),
    /// Canonical Java `BigDecimal.toString()` form.
    Decimal(String),
    Double(f64),
    Text(String),
    /// Epoch milliseconds (UTC), as `java.util.Date` from the writer sees it.
    DateMs(i64),
}

/// `Long.parseLong`: optional sign, ASCII digits only, no whitespace, i64 range.
pub fn parse_long_java(raw: &str) -> Result<i64, String> {
    let bytes = raw.as_bytes();
    if bytes.is_empty() {
        return Err("invalid number".to_string());
    }
    let (negative, digits) = match bytes[0] {
        b'-' => (true, &bytes[1..]),
        b'+' => (false, &bytes[1..]),
        _ => (false, bytes),
    };
    if digits.is_empty() || !digits.iter().all(|b| b.is_ascii_digit()) {
        return Err(format!("invalid number: {raw}"));
    }
    let mut value: i128 = 0;
    for &d in digits {
        value = value * 10 + (d - b'0') as i128;
        if value > (i64::MAX as i128) + 1 {
            return Err(format!("number out of range: {raw}"));
        }
    }
    let signed = if negative { -value } else { value };
    if signed < i64::MIN as i128 || signed > i64::MAX as i128 {
        return Err(format!("number out of range: {raw}"));
    }
    Ok(signed as i64)
}

/// Java `BigDecimal(String)` grammar + `toString()` canonical form.
pub fn canonical_bigdecimal(raw: &str) -> Result<String, String> {
    let bytes = raw.as_bytes();
    let mut i = 0usize;
    let mut negative = false;
    if i < bytes.len() && (bytes[i] == b'-' || bytes[i] == b'+') {
        negative = bytes[i] == b'-';
        i += 1;
    }
    let int_start = i;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        i += 1;
    }
    let int_part = &raw[int_start..i];
    let mut frac_part = "";
    if i < bytes.len() && bytes[i] == b'.' {
        i += 1;
        let frac_start = i;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            i += 1;
        }
        frac_part = &raw[frac_start..i];
    }
    if int_part.is_empty() && frac_part.is_empty() {
        return Err(format!("invalid decimal: {raw}"));
    }
    let mut exponent: i64 = 0;
    if i < bytes.len() && (bytes[i] == b'e' || bytes[i] == b'E') {
        i += 1;
        let exp_sign_start = i;
        if i < bytes.len() && (bytes[i] == b'-' || bytes[i] == b'+') {
            i += 1;
        }
        let exp_digits_start = if exp_sign_start < i { exp_sign_start + 1 } else { exp_sign_start };
        let exp_start_digits = exp_digits_start;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            i += 1;
        }
        if exp_start_digits == i {
            return Err(format!("invalid decimal: {raw}"));
        }
        exponent = raw[exp_sign_start..i]
            .parse::<i64>()
            .map_err(|_| format!("decimal exponent out of range: {raw}"))?;
    }
    if i != bytes.len() {
        return Err(format!("invalid decimal: {raw}"));
    }

    let combined = format!("{int_part}{frac_part}");
    let scale: i64 = frac_part.len() as i64 - exponent;
    // Strip leading zeros (keep a single zero for an all-zero unscaled value).
    let stripped = combined.trim_start_matches('0');
    let owned_digits: String = if stripped.is_empty() { "0".to_string() } else { stripped.to_string() };
    let digits: &str = &owned_digits;
    let is_zero = digits == "0";
    let sign = if negative && !is_zero { "-" } else { "" };

    let adjusted_exp: i64 = digits.len() as i64 - 1 - scale;
    if scale >= 0 && adjusted_exp >= -6 {
        // Plain notation.
        if scale == 0 {
            return Ok(format!("{sign}{digits}"));
        }
        let scale_usize = scale as usize;
        if digits.len() > scale_usize {
            let split = digits.len() - scale_usize;
            return Ok(format!("{sign}{}.{}", &digits[..split], &digits[split..]));
        }
        let zeros = "0".repeat(scale_usize - digits.len());
        return Ok(format!("{sign}0.{zeros}{digits}"));
    }
    // Scientific notation (Java rules).
    let mantissa = if digits.len() == 1 {
        digits.to_string()
    } else {
        format!("{}.{}", &digits[..1], &digits[1..])
    };
    let exp_text = if adjusted_exp >= 0 {
        format!("E+{adjusted_exp}")
    } else {
        format!("E{adjusted_exp}")
    };
    Ok(format!("{sign}{mantissa}{exp_text}"))
}

/// Java `Double.parseDouble` subset: trims <=U+0020, accepts NaN/Infinity,
/// decimal forms, hex floats with `p` exponent, and one trailing f/F/d/D suffix.
pub fn parse_java_double(raw: &str) -> Result<f64, String> {
    let trimmed = raw.trim_matches(|c: char| (c as u32) <= 0x20);
    if trimmed.is_empty() {
        return Err(format!("invalid double: {raw}"));
    }
    let (negative, body) = match trimmed.strip_prefix('-') {
        Some(rest) => (true, rest),
        None => (false, trimmed.strip_prefix('+').unwrap_or(trimmed)),
    };
    if body == "NaN" {
        return Ok(f64::NAN);
    }
    if body == "Infinity" {
        return Ok(if negative { f64::NEG_INFINITY } else { f64::INFINITY });
    }
    // Hex float: 0x<hex>[.<hex>]p<dec>
    if let Some(hex) = body.strip_prefix("0x").or_else(|| body.strip_prefix("0X")) {
        return parse_hex_float(hex, negative, raw);
    }
    // Optional single trailing type suffix.
    let numeric = match body.chars().last() {
        Some(c @ ('f' | 'F' | 'd' | 'D')) => {
            let cut = &body[..body.len() - c.len_utf8()];
            if cut.is_empty() { body } else { cut }
        }
        _ => body,
    };
    if !valid_java_decimal(numeric) {
        return Err(format!("invalid double: {raw}"));
    }
    let signed = if negative { format!("-{numeric}") } else { numeric.to_string() };
    signed
        .parse::<f64>()
        .map_err(|_| format!("invalid double: {raw}"))
}

fn valid_java_decimal(s: &str) -> bool {
    // digits [.digits] [eE[+-]digits] with at least one mantissa digit.
    let bytes = s.as_bytes();
    let mut i = 0usize;
    let mut mantissa_digits = 0usize;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        i += 1;
        mantissa_digits += 1;
    }
    if i < bytes.len() && bytes[i] == b'.' {
        i += 1;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            i += 1;
            mantissa_digits += 1;
        }
    }
    if mantissa_digits == 0 {
        return false;
    }
    if i < bytes.len() && (bytes[i] == b'e' || bytes[i] == b'E') {
        i += 1;
        if i < bytes.len() && (bytes[i] == b'-' || bytes[i] == b'+') {
            i += 1;
        }
        let exp_start = i;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            i += 1;
        }
        if i == exp_start {
            return false;
        }
    }
    i == bytes.len()
}

fn parse_hex_float(hex: &str, negative: bool, raw: &str) -> Result<f64, String> {
    // Split mantissa and binary exponent at p/P.
    let (mantissa, exp_text) = match hex.find(['p', 'P']) {
        Some(at) => (&hex[..at], &hex[at + 1..]),
        None => return Err(format!("invalid double: {raw}")),
    };
    let exponent: i32 = exp_text.parse().map_err(|_| format!("invalid double: {raw}"))?;
    let (int_part, frac_part) = match mantissa.split_once('.') {
        Some((a, b)) => (a, b),
        None => (mantissa, ""),
    };
    if int_part.is_empty() && frac_part.is_empty() {
        return Err(format!("invalid double: {raw}"));
    }
    let mut value: f64 = 0.0;
    for c in int_part.chars() {
        let d = c.to_digit(16).ok_or_else(|| format!("invalid double: {raw}"))? as f64;
        value = value * 16.0 + d;
    }
    let mut scale = 1.0f64 / 16.0;
    for c in frac_part.chars() {
        let d = c.to_digit(16).ok_or_else(|| format!("invalid double: {raw}"))? as f64;
        value += d * scale;
        scale /= 16.0;
    }
    let _ = exponent;
    let result = value * (2.0f64).powi(exponent);
    Ok(if negative { -result } else { result })
}

/// Days from civil date (Howard Hinnant's algorithm), epoch 1970-01-01 = 0.
pub fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = if month > 2 { month - 3 } else { month + 9 } as i64;
    let doy = (153 * mp + 2) / 5 + day as i64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

fn days_in_month(year: i64, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            let leap = (year % 4 == 0 && year % 100 != 0) || year % 400 == 0;
            if leap { 29 } else { 28 }
        }
        _ => 0,
    }
}

/// Java date conversion (`MdbFill.parseDate`): epoch-ms long, ISO offset
/// date-time, or local date-time (space allowed) in the writer's zone (UTC
/// because the JVM is started with `-Duser.timezone=UTC`).
/// Sub-millisecond fractions are truncated to ms (documented divergence:
/// Java keeps nanoseconds; the spike compares at ms precision).
pub fn parse_date_java(raw: &str) -> Result<i64, String> {
    if let Ok(ms) = parse_long_java(raw) {
        return Ok(ms);
    }
    let bytes = raw.as_bytes();
    // Find date/time separator: 'T' or space (Java fallback replaces ' ' with 'T').
    let sep = bytes
        .iter()
        .position(|b| *b == b'T' || *b == b' ')
        .ok_or_else(|| format!("invalid date: {raw}"))?;
    let date_part = &raw[..sep];
    let mut time_part = &raw[sep + 1..];

    let dparts: Vec<&str> = date_part.split('-').collect();
    if dparts.len() != 3 || dparts[0].len() != 4 || dparts[1].len() != 2 || dparts[2].len() != 2 {
        return Err(format!("invalid date: {raw}"));
    }
    let year: i64 = dparts[0].parse().map_err(|_| format!("invalid date: {raw}"))?;
    let month: u32 = dparts[1].parse().map_err(|_| format!("invalid date: {raw}"))?;
    let day: u32 = dparts[2].parse().map_err(|_| format!("invalid date: {raw}"))?;
    if !(1..=12).contains(&month) || day < 1 || day > days_in_month(year, month) {
        return Err(format!("invalid date: {raw}"));
    }

    // Extract optional zone offset suffix: Z or ±HH:MM[:SS] / ±HHMM / ±HH.
    let mut offset_ms: i64 = 0;
    let mut offset_seen = false;
    if let Some(stripped) = time_part.strip_suffix('Z') {
        time_part = stripped;
        offset_seen = true;
    } else if let Some(pos) = time_part.rfind(['+', '-']) {
        let (head, tail) = time_part.split_at(pos);
        if let Ok(parsed) = parse_zone_offset(tail) {
            offset_ms = parsed;
            time_part = head;
            offset_seen = true;
        }
    }
    let _ = offset_seen; // LocalDateTime fallback is UTC in the writer JVM either way.

    let tparts: Vec<&str> = time_part.split(':').collect();
    if tparts.len() < 2 || tparts.len() > 3 {
        return Err(format!("invalid date: {raw}"));
    }
    let hour: i64 = tparts[0].parse().map_err(|_| format!("invalid date: {raw}"))?;
    let minute: i64 = tparts[1].parse().map_err(|_| format!("invalid date: {raw}"))?;
    let (second, frac_ms): (i64, i64) = if tparts.len() == 3 {
        match tparts[2].split_once('.') {
            Some((sec, frac)) => {
                if frac.is_empty() || !frac.bytes().all(|b| b.is_ascii_digit()) {
                    return Err(format!("invalid date: {raw}"));
                }
                let ms_text: String = format!("{:0<3}", &frac[..frac.len().min(3)]).chars().take(3).collect();
                (sec.parse().map_err(|_| format!("invalid date: {raw}"))?, ms_text.parse().unwrap_or(0))
            }
            None => (tparts[2].parse().map_err(|_| format!("invalid date: {raw}"))?, 0),
        }
    } else {
        (0, 0)
    };
    if hour > 23 || minute > 59 || second > 60 {
        return Err(format!("invalid date: {raw}"));
    }
    let days = days_from_civil(year, month, day);
    Ok(days * 86_400_000 + ((hour * 3600 + minute * 60 + second) * 1000 + frac_ms) - offset_ms)
}

fn parse_zone_offset(text: &str) -> Result<i64, String> {
    let sign: i64 = if text.starts_with('-') { -1 } else { 1 };
    let body = &text[1..];
    let parts: Vec<&str> = body.split(':').collect();
    let (hours, minutes, seconds): (i64, i64, i64) = match parts.as_slice() {
        [h, m] => (h.parse().map_err(|_| "bad offset".to_string())?, m.parse().map_err(|_| "bad offset".to_string())?, 0),
        [h, m, s] => (
            h.parse().map_err(|_| "bad offset".to_string())?,
            m.parse().map_err(|_| "bad offset".to_string())?,
            s.parse().map_err(|_| "bad offset".to_string())?,
        ),
        [single] if single.len() == 2 => (single.parse().map_err(|_| "bad offset".to_string())?, 0, 0),
        [single] if single.len() == 4 => (
            single[..2].parse().map_err(|_| "bad offset".to_string())?,
            single[2..].parse().map_err(|_| "bad offset".to_string())?,
            0,
        ),
        _ => return Err("bad offset".to_string()),
    };
    Ok(sign * ((hours * 3600 + minutes * 60 + seconds) * 1000))
}

/// Truncates to `max_units` UTF-16 code units (Java `String.substring` units).
/// A character straddling the limit is dropped whole (documented divergence
/// from Java, which would emit a lone surrogate; BMP text is unaffected).
pub fn truncate_utf16_units(text: &str, max_units: u16) -> String {
    let max = max_units as usize;
    let mut units = 0usize;
    let mut out = String::new();
    for ch in text.chars() {
        let len = ch.len_utf16();
        if units + len > max {
            break;
        }
        units += len;
        out.push(ch);
    }
    out
}

/// Port of `MdbFill.convert`: empty string → `Ok(None)` (Java null).
pub fn convert_value(kind: ConvertKind, shown_size: u16, raw: &str) -> Result<Option<Converted>, String> {
    if raw.is_empty() {
        return Ok(None);
    }
    let converted = match kind {
        ConvertKind::Boolean => Converted::Bool(
            raw == "1" || raw.eq_ignore_ascii_case("true") || raw.eq_ignore_ascii_case("yes"),
        ),
        ConvertKind::Byte => Converted::Byte(parse_long_java(raw)? as i8),
        ConvertKind::Int => Converted::Int(parse_long_java(raw)? as i32),
        ConvertKind::Long => Converted::Long(parse_long_java(raw)?),
        ConvertKind::Decimal => Converted::Decimal(canonical_bigdecimal(raw)?),
        ConvertKind::Double => Converted::Double(parse_java_double(raw)?),
        ConvertKind::Date => Converted::DateMs(parse_date_java(raw)?),
        ConvertKind::TextTruncate => Converted::Text(truncate_utf16_units(raw, shown_size)),
        ConvertKind::TextVerbatim | ConvertKind::DefaultString => Converted::Text(raw.to_string()),
    };
    Ok(Some(converted))
}

pub struct ConvertOutcome {
    /// `None` when Java would drop the row (no converted values).
    pub cells: Option<Vec<Option<Converted>>>,
    pub errors: Vec<String>,
}

/// Port of the H/R pair application in `MdbFill.parseRow`, starting from the
/// same pair stream the RowWriter emits (nms_id default, values in order with
/// empties omitted, then status/last_modified/last_actual_import meta pairs).
pub fn convert_fill_row(row: &FillRow, export_ms: i64) -> ConvertOutcome {
    let table: &FillTable = &row.table;
    let mut pairs: Vec<(usize, String)> = Vec::new();
    if let Some(nms) = table.col_index("nms_id") {
        if !row.values.has(nms) {
            pairs.push((nms, "1".to_string()));
        }
    }
    for (idx, value) in row.values.iter() {
        if value.is_empty_text() {
            continue;
        }
        pairs.push((*idx, value.as_text()));
    }
    if let Some(status) = row.meta.status {
        pairs.push((status, "ACTUAL".to_string()));
    }
    if let Some(modified) = row.meta.modified {
        pairs.push((modified, export_ms.to_string()));
    }
    if let Some(imported) = row.meta.imported {
        pairs.push((imported, export_ms.to_string()));
    }

    let mut cells: Vec<Option<Converted>> = vec![None; table.cols.len()];
    let mut errors: Vec<String> = Vec::new();
    let mut any = false;
    for (idx, raw) in pairs {
        let Some(col) = table.cols.get(idx) else { continue };
        match convert_value(col.convert_kind(), col.shown_size, &raw) {
            Ok(Some(converted)) => {
                cells[idx] = Some(converted);
                any = true;
            }
            Ok(None) => {}
            Err(message) => errors.push(format!("ERR {} {} {}", table.name, col.name, message)),
        }
    }
    ConvertOutcome {
        cells: if any { Some(cells) } else { None },
        errors,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::row_model::{CellValue, FillCol, FillTable, MetaCols, OrderedValues};
    use std::collections::HashMap;
    use std::sync::Arc;

    fn col(name: &str, ty: &str, shown: u16) -> FillCol {
        FillCol {
            name: name.to_string(),
            type_name: ty.to_string(),
            type_byte: 0,
            size_bytes: shown,
            shown_size: shown,
        }
    }

    #[test]
    fn long_parsing_and_wrapping() {
        assert_eq!(parse_long_java("+42"), Ok(42));
        assert_eq!(parse_long_java("-7"), Ok(-7));
        assert!(parse_long_java(" 42").is_err(), "Java does not trim");
        assert!(parse_long_java("4.2").is_err());
        assert!(parse_long_java("").is_err());
        assert!(parse_long_java("99999999999999999999").is_err());
        // BYTE/INT narrowing casts wrap exactly like Java.
        assert_eq!(convert_value(ConvertKind::Byte, 0, "300").unwrap(), Some(Converted::Byte(44)));
        assert_eq!(convert_value(ConvertKind::Byte, 0, "-129").unwrap(), Some(Converted::Byte(127)));
        assert_eq!(
            convert_value(ConvertKind::Int, 0, "3000000000").unwrap(),
            Some(Converted::Int(-1294967296))
        );
    }

    #[test]
    fn boolean_semantics() {
        let c = |s: &str| convert_value(ConvertKind::Boolean, 0, s).unwrap();
        assert_eq!(c("1"), Some(Converted::Bool(true)));
        assert_eq!(c("true"), Some(Converted::Bool(true)));
        assert_eq!(c("YES"), Some(Converted::Bool(true)));
        assert_eq!(c("0"), Some(Converted::Bool(false)));
        assert_eq!(c("anything"), Some(Converted::Bool(false)), "non-empty non-matching is false, still present");
        assert_eq!(c(""), None, "empty converts to null");
    }

    #[test]
    fn decimal_canonical_forms() {
        let d = |s: &str| canonical_bigdecimal(s).unwrap();
        assert_eq!(d("1.2300"), "1.2300");
        assert_eq!(d("-2.50"), "-2.50");
        assert_eq!(d("1E+2"), "1E+2");
        assert_eq!(d("0.000001"), "0.000001");
        assert_eq!(d("0.0000001"), "1E-7");
        assert_eq!(d("123.4500e2"), "12345.00");
        assert_eq!(d("0.00"), "0.00");
        assert_eq!(d("-0.00"), "0.00", "Java drops the sign of zero");
        assert_eq!(d(".5"), "0.5");
        assert_eq!(d("5."), "5");
        assert!(canonical_bigdecimal("1.2.3").is_err());
        assert!(canonical_bigdecimal("").is_err());
        assert!(canonical_bigdecimal("e5").is_err());
    }

    #[test]
    fn double_parsing() {
        let f = |s: &str| parse_java_double(s).unwrap();
        assert_eq!(f("1.5"), 1.5);
        assert_eq!(f(" 2.5 "), 2.5, "Java trims");
        assert_eq!(f("1e3"), 1000.0);
        assert_eq!(f("2.5f"), 2.5, "type suffix accepted");
        assert_eq!(f("0x1.8p3"), 12.0);
        assert!(f("NaN").is_nan());
        assert_eq!(f("-Infinity"), f64::NEG_INFINITY);
        assert!(parse_java_double("1.2.3").is_err());
        assert!(parse_java_double("").is_err());
    }

    #[test]
    fn date_parsing() {
        // Epoch-ms passthrough.
        assert_eq!(parse_date_java("1735689600000"), Ok(1735689600000));
        // 2025-01-01T00:00:00Z
        assert_eq!(parse_date_java("2025-01-01T00:00:00Z"), Ok(1735689600000));
        // Space separator = LocalDateTime in writer zone (UTC).
        assert_eq!(parse_date_java("2025-01-01 00:00:00"), Ok(1735689600000));
        // +02:00 offset shifts back two hours.
        assert_eq!(parse_date_java("2025-01-01T02:00:00+02:00"), Ok(1735689600000));
        // Fractional truncation to ms.
        assert_eq!(parse_date_java("2025-01-01T00:00:00.9999Z"), Ok(1735689600999));
        assert!(parse_date_java("2025-13-01T00:00:00Z").is_err());
        assert!(parse_date_java("not-a-date").is_err());
    }

    #[test]
    fn text_truncation_utf16_units() {
        assert_eq!(truncate_utf16_units("héllo!", 5), "héllo");
        assert_eq!(truncate_utf16_units("short", 50), "short");
        // Astral char (2 UTF-16 units) straddling the limit is dropped whole.
        assert_eq!(truncate_utf16_units("ab\u{1F600}c", 3), "ab");
        assert_eq!(truncate_utf16_units("ab\u{1F600}c", 4), "ab\u{1F600}");
    }

    #[test]
    fn convert_row_drops_and_errors() {
        let table = Arc::new(FillTable {
            name: "A_X".to_string(),
            cols: vec![col("id", "Long", 4), col("n", "Long", 4), col("label", "Text", 5), col("status", "Text", 20)],
            index: HashMap::from([
                ("id".to_string(), 0),
                ("n".to_string(), 1),
                ("label".to_string(), 2),
                ("status".to_string(), 3),
            ]),
        });
        let meta = MetaCols {
            status: Some(3),
            modified: None,
            imported: None,
        };
        // Invalid number: value dropped + ERR counted, row kept via id.
        let mut values = OrderedValues::new();
        values.set(0, CellValue::Text("7".to_string()));
        values.set(1, CellValue::Text("not-a-number".to_string()));
        values.set(2, CellValue::Text("héllo!".to_string()));
        let row = FillRow {
            table: table.clone(),
            values,
            meta,
        };
        let out = convert_fill_row(&row, 1735689600000);
        let cells = out.cells.expect("row kept");
        assert_eq!(cells[0], Some(Converted::Long(7)));
        assert_eq!(cells[1], None, "invalid value dropped");
        assert_eq!(cells[2], Some(Converted::Text("héllo".to_string())), "truncated to shown size");
        assert_eq!(cells[3], Some(Converted::Text("ACTUAL".to_string())), "status meta applied");
        assert_eq!(out.errors.len(), 1);
        assert!(out.errors[0].starts_with("ERR A_X n "), "error line shape: {}", out.errors[0]);

        // Row with only an (empty) value converts to nothing -> dropped.
        let mut values2 = OrderedValues::new();
        values2.set(1, CellValue::Text(String::new()));
        let row2 = FillRow {
            table: table.clone(),
            values: values2,
            meta: MetaCols::default(),
        };
        let out2 = convert_fill_row(&row2, 0);
        assert!(out2.cells.is_none(), "row with no converted values is dropped");
    }
}
