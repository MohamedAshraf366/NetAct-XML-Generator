import com.healthmarketscience.jackcess.Column;
import com.healthmarketscience.jackcess.Database;
import com.healthmarketscience.jackcess.DatabaseBuilder;
import com.healthmarketscience.jackcess.Index;
import com.healthmarketscience.jackcess.Table;

import java.io.File;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

/** Spike-only reference dump: schema JSON via Jackcess (read-only). Not part of the product. */
public final class SchemaDump {
  private static String esc(String s) {
    StringBuilder b = new StringBuilder();
    for (int i = 0; i < s.length(); i++) {
      char c = s.charAt(i);
      switch (c) {
        case '"': b.append("\\\""); break;
        case '\\': b.append("\\\\"); break;
        case '\n': b.append("\\n"); break;
        case '\r': b.append("\\r"); break;
        case '\t': b.append("\\t"); break;
        default:
          if (c < 0x20) b.append(String.format("\\u%04x", (int) c));
          else b.append(c);
      }
    }
    return b.toString();
  }

  private static String q(String s) { return "\"" + esc(s) + "\""; }

  public static void main(String[] args) throws Exception {
    if (args.length < 1) {
      System.err.println("usage: SchemaDump <file.mdb>");
      System.exit(2);
    }
    File file = new File(args[0]);
    StringBuilder out = new StringBuilder();
    try (Database db = new DatabaseBuilder(file).setReadOnly(true).open()) {
      List<String> names = new ArrayList<>(db.getTableNames());
      Collections.sort(names);
      out.append("{\"file\":").append(q(file.getName())).append(",\"tables\":[");
      boolean firstTable = true;
      for (String name : names) {
        Table table = db.getTable(name);
        if (!firstTable) out.append(",");
        firstTable = false;
        out.append("{\"name\":").append(q(name)).append(",\"columns\":[");
        boolean firstCol = true;
        for (Column col : table.getColumns()) {
          if (!firstCol) out.append(",");
          firstCol = false;
          out.append("{")
            .append("\"name\":").append(q(col.getName()))
            .append(",\"type\":").append(q(col.getType() == null ? "null" : col.getType().name()))
            .append(",\"typeByte\":").append(col.getType() == null ? "null" : String.valueOf(col.getType().getValue()))
            .append(",\"length\":").append(col.getLength())
            .append(",\"lengthInUnits\":").append(col.getLengthInUnits())
            .append(",\"isVariableLength\":").append(col.isVariableLength())
            .append(",\"autoNumber\":").append(col.isAutoNumber())
            .append("}");
        }
        out.append("],\"indexes\":[");
        List<Index> indexes = new ArrayList<>(table.getIndexes());
        indexes.sort((a, b) -> a.getName().compareTo(b.getName()));
        boolean firstIdx = true;
        for (Index idx : indexes) {
          if (!firstIdx) out.append(",");
          firstIdx = false;
          out.append("{\"name\":").append(q(idx.getName()))
            .append(",\"primaryKey\":").append(idx.isPrimaryKey())
            .append(",\"foreignKey\":").append(idx.isForeignKey())
            .append(",\"unique\":").append(idx.isUnique())
            .append(",\"columns\":[");
          boolean firstIC = true;
          for (Index.Column ic : idx.getColumns()) {
            if (!firstIC) out.append(",");
            firstIC = false;
            out.append("{\"column\":").append(q(ic.getColumn().getName()))
              .append(",\"order\":").append(q(ic.isAscending() ? "ASCENDING" : "DESCENDING"))
              .append("}");
          }
          out.append("]}");
        }
        out.append("]}");
      }
      out.append("],\"relationships\":[]}");
    }
    System.out.println(out.toString());
  }
}
