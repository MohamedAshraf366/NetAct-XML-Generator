import com.healthmarketscience.jackcess.ColumnBuilder;
import com.healthmarketscience.jackcess.DataType;
import com.healthmarketscience.jackcess.Database;
import com.healthmarketscience.jackcess.DatabaseBuilder;
import com.healthmarketscience.jackcess.Table;
import com.healthmarketscience.jackcess.TableBuilder;

import java.io.File;
import java.nio.file.Files;

/**
 * Spike-only generator for a synthetic NetAct-like fill template MDB.
 * Creates IMPORT_CLASS_FILTER / IMPORT_LIST_MAPPING / IMPORT_PARAMETER_FILTER
 * plus A_* tables exercising parent/child/flat/block/scalar rules and the
 * PLMN-offset + %5d%d DN formats. Never used by production code.
 *
 * Usage: java -cp "<classes>;tools/mdb-fill/jackcess-5.0.4.jar" MakeFillTemplate <out.mdb>
 */
public final class MakeFillTemplate {
  private static ColumnBuilder col(String name, DataType type) {
    return new ColumnBuilder(name, type);
  }

  private static ColumnBuilder text(String name, int units) {
    return new ColumnBuilder(name, DataType.TEXT).setLengthInUnits(units);
  }

  private static TableBuilder meta(TableBuilder b) {
    return b.addColumn(text("status", 20))
      .addColumn(col("last_modified", DataType.SHORT_DATE_TIME))
      .addColumn(col("last_actual_import", DataType.SHORT_DATE_TIME));
  }

  public static void main(String[] args) throws Exception {
    if (args.length < 1) {
      System.err.println("usage: MakeFillTemplate <out.mdb>");
      System.exit(2);
    }
    File out = new File(args[0]);
    Files.deleteIfExists(out.toPath());

    try (Database db = DatabaseBuilder.create(Database.FileFormat.V2000, out)) {
      Table filters = new TableBuilder("IMPORT_CLASS_FILTER")
        .addColumn(text("class_filter_name", 50))
        .addColumn(text("class", 100))
        .addColumn(text("raml2_dn_format", 255))
        .addColumn(text("raml2_dn_parameters", 255))
        .toTable(db);
      String lncelFormat = "PLMN-PLMN/MRBTS-%d/LNBTS-%d/LNCEL-%d";
      String lncelParams = "mrbtsId,lnBtsId,lnCelId";
      filters.addRow("OSS", "LTE_MRBTS", "PLMN-%s/MRBTS-%d", ",mrbtsId");
      filters.addRow("OSS", "LTE_LNCEL", lncelFormat, lncelParams);
      filters.addRow("OSS", "LTE_LNCEL_HC", lncelFormat, lncelParams);
      filters.addRow("OSS", "LTE_LNCEL_SCH", lncelFormat, lncelParams);
      filters.addRow("OSS", "LTE_ADCE", "PLMN-PLMN-%d/MRBTS-%d/ADCE-%5d%d", ",mrbtsId,sectorId,subId");
      // Generic fallback row with wrong id order: OSS must win in schema building.
      filters.addRow("Generic", "LTE_LNCEL", lncelFormat, "lnCelId,mrbtsId,lnBtsId");

      Table mappings = new TableBuilder("IMPORT_LIST_MAPPING")
        .addColumn(text("list_mapping_name", 50))
        .addColumn(text("class", 100))
        .addColumn(text("list", 100))
        .addColumn(text("child_class", 100))
        .addColumn(col("mapping_type", DataType.LONG))
        .addColumn(text("parameter_prefix_list", 255))
        .toTable(db);
      mappings.addRow("OSS", "LTE_LNCEL", "fddParams", "LTE_LNCEL_FDD", 1L, "");
      mappings.addRow("OSS", "LTE_LNCEL", "tags", "LTE_LNCEL_TAG", 1L, "");
      mappings.addRow("OSS", "LTE_LNCEL_SCH", "schParams", "", 2L, "schGain,schOffset");

      Table paramFilters = new TableBuilder("IMPORT_PARAMETER_FILTER")
        .addColumn(text("parameter_filter_name", 50))
        .addColumn(text("class", 100))
        .addColumn(text("parameter", 100))
        .addColumn(text("external_name", 100))
        .toTable(db);
      paramFilters.addRow("OSS", "LTE_LNCEL_HC", "a3Offset", "a3Offset");

      meta(new TableBuilder("A_LTE_MRBTS")
          .addColumn(col("mrbtsId", DataType.LONG))
          .addColumn(text("name", 50))
          .addColumn(col("nms_id", DataType.LONG)))
        .toTable(db);
      // NOTE: meta() appends status/dates after nms_id here only for MRBTS table shape
      // variance; column order is whatever we declare. Rebuild MRBTS explicitly below
      // is unnecessary — schema logic is name-based, not position-based.

      meta(new TableBuilder("A_LTE_LNCEL")
          .addColumn(col("mrbtsId", DataType.LONG))
          .addColumn(col("lnBtsId", DataType.LONG))
          .addColumn(col("lnCelId", DataType.LONG))
          .addColumn(col("angle", DataType.LONG))
          .addColumn(col("pMax", DataType.LONG))
          .addColumn(col("nms_id", DataType.LONG)))
        .toTable(db);

      meta(new TableBuilder("A_LTE_LNCEL_HC")
          .addColumn(col("mrbtsId", DataType.LONG))
          .addColumn(col("lnBtsId", DataType.LONG))
          .addColumn(col("lnCelId", DataType.LONG))
          .addColumn(col("a3Offset", DataType.LONG)))
        .toTable(db);

      meta(new TableBuilder("A_LTE_LNCEL_SCH")
          .addColumn(col("mrbtsId", DataType.LONG))
          .addColumn(col("lnBtsId", DataType.LONG))
          .addColumn(col("lnCelId", DataType.LONG))
          .addColumn(col("schGain", DataType.LONG))
          .addColumn(col("schOffset", DataType.LONG)))
        .toTable(db);

      meta(new TableBuilder("A_LTE_LNCEL_FDD")
          .addColumn(col("mrbtsId", DataType.LONG))
          .addColumn(col("lnBtsId", DataType.LONG))
          .addColumn(col("lnCelId", DataType.LONG))
          .addColumn(col("listId", DataType.LONG))
          .addColumn(col("prachCS", DataType.LONG))
          .addColumn(col("flag", DataType.BOOLEAN))
          .addColumn(col("weight", DataType.DOUBLE))
          .addColumn(col("cost", DataType.MONEY)))
        .toTable(db);

      meta(new TableBuilder("A_LTE_LNCEL_TAG")
          .addColumn(col("mrbtsId", DataType.LONG))
          .addColumn(col("lnBtsId", DataType.LONG))
          .addColumn(col("lnCelId", DataType.LONG))
          .addColumn(col("listId", DataType.LONG))
          .addColumn(text("tagValue", 100)))
        .toTable(db);

      meta(new TableBuilder("A_LTE_ADCE")
          .addColumn(col("mrbtsId", DataType.LONG))
          .addColumn(col("sectorId", DataType.LONG))
          .addColumn(col("subId", DataType.LONG))
          .addColumn(text("label", 100)))
        .toTable(db);
    }
    System.out.println("created " + out.getPath());
  }
}
