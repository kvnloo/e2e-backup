package dev.e2e.android;

import java.io.ByteArrayOutputStream;
import java.io.DataOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;

/** The body of a reply. `src/android/protocol.rs` reads what this writes. */
final class Writer {
  private static final int NULL = 0xffff, NEW = 0xfffe, MOST_STRINGS = 0xfff0;

  private final ByteArrayOutputStream bytes = new ByteArrayOutputStream(1 << 15);
  private final HashMap<String, Integer> strings = new HashMap<>();
  final DataOutputStream out = new DataOutputStream(bytes);

  /** A string that was already sent is its two-byte index. */
  Writer text(CharSequence value) throws IOException {
    if (value == null) {
      out.writeShort(NULL);
      return this;
    }
    String key = value.toString();
    Integer index = strings.get(key);
    if (index != null) {
      out.writeShort(index);
      return this;
    }
    if (strings.size() < MOST_STRINGS) strings.put(key, strings.size());
    byte[] utf8 = key.getBytes(StandardCharsets.UTF_8);
    out.writeShort(NEW);
    out.writeInt(utf8.length);
    out.write(utf8);
    return this;
  }

  Writer flag(boolean value) throws IOException {
    out.writeByte(value ? 1 : 0);
    return this;
  }

  Writer number(int value) throws IOException {
    out.writeInt(value);
    return this;
  }

  Writer rect(android.graphics.Rect rect) throws IOException {
    return number(rect.left).number(rect.top).number(rect.right).number(rect.bottom);
  }

  byte[] done() {
    return bytes.toByteArray();
  }
}
