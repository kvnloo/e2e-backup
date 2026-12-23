package dev.e2e.android;

import android.app.UiAutomation;
import android.graphics.Rect;
import android.graphics.Region;
import android.os.Build;
import android.os.SystemClock;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityNodeInfo.AccessibilityAction;
import android.view.accessibility.AccessibilityWindowInfo;
import java.io.IOException;
import java.util.ArrayList;
import java.util.List;

/** The accessibility tree of every window. `src/android/tree.rs` gives it its meaning. */
final class Tree {
  static final int CLICKABLE = 1, ENABLED = 1 << 1, FOCUSED = 1 << 2, CHECKABLE = 1 << 3, CHECKED = 1 << 4, SELECTED = 1 << 5, PASSWORD = 1 << 6;
  static final int EDITABLE = 1 << 7, VISIBLE = 1 << 8, SCROLLABLE = 1 << 9, LONG_CLICKABLE = 1 << 10, HEADING = 1 << 11, HINT_SHOWING = 1 << 12;
  static final int FOCUSABLE = 1 << 13, MORE_ABOVE = 1 << 14, MORE_BELOW = 1 << 15, PARTIAL = 1 << 16, EXTRAS = 1 << 17, MIXED = 1 << 18;

  private static final String ROLE_DESCRIPTION = "AccessibilityNodeInfo.roleDescription";
  /** Above the ids of the actions Android itself defines. */
  private static final int FIRST_APP_ACTION = 0x02000000;
  /** The first read after a launch or a connect can come before the window has content. */
  private static final long ROOT_MS = 500;
  /** Deeper than any layout, and shallow enough for the stack. */
  private static final int DEEPEST = 256;

  private final UiAutomation ui;
  private final Screen screen;
  private String protectedKey = "";
  private boolean contentHidden;

  Tree(UiAutomation ui, Screen screen) {
    this.ui = ui;
    this.screen = screen;
  }

  static void dropCache(UiAutomation ui) {
    if (Build.VERSION.SDK_INT >= 34) ui.clearCache();
    else ui.setServiceInfo(ui.getServiceInfo());
  }

  void write(Writer reply, int maxDepth, int maxChildren) throws Exception {
    long deadline = SystemClock.uptimeMillis() + ROOT_MS;
    List<AccessibilityWindowInfo> windows;
    List<AccessibilityNodeInfo> roots;
    while (true) {
      dropCache(ui);
      windows = ui.getWindows();
      roots = new ArrayList<>(windows.size());
      boolean ready = false;
      for (AccessibilityWindowInfo window : windows) {
        AccessibilityNodeInfo root = Build.VERSION.SDK_INT >= 33 ? window.getRoot(prefetch()) : window.getRoot();
        roots.add(root);
        ready |= root != null && window.isActive();
      }
      if (ready || SystemClock.uptimeMillis() >= deadline) break;
      SystemClock.sleep(16);
    }
    int quiet = screen.quietFor();
    Device.display(reply);
    reply.number(quiet).flag(contentHidden(windows));
    reply.out.writeShort(windows.size());
    for (int i = 0; i < windows.size(); i++) {
      AccessibilityWindowInfo window = windows.get(i);
      Rect bounds = new Rect();
      window.getBoundsInScreen(bounds);
      reply.number(window.getId());
      reply.out.writeByte(window.getType());
      reply.flag(window.isActive()).number(window.getLayer());
      reply.rect(bounds).rect(touchable(window, bounds)).text(window.getTitle());
      AccessibilityNodeInfo root = roots.get(i);
      reply.flag(root != null);
      if (root != null) node(reply, root, maxDepth < 0 ? DEEPEST : Math.min(maxDepth, DEEPEST), maxChildren < 0 ? Integer.MAX_VALUE : maxChildren, 0);
    }
  }

  private static int prefetch() {
    return AccessibilityNodeInfo.FLAG_PREFETCH_DESCENDANTS_DEPTH_FIRST | AccessibilityNodeInfo.FLAG_PREFETCH_UNINTERRUPTIBLE;
  }

  /** Asked again only when other windows are up, since the answer takes a capture. */
  private boolean contentHidden(List<AccessibilityWindowInfo> windows) {
    StringBuilder key = new StringBuilder();
    for (AccessibilityWindowInfo window : windows) key.append(window.getId()).append(',').append(window.getTitle()).append(';');
    if (!key.toString().equals(protectedKey)) {
      contentHidden = screen.hidesContent();
      protectedKey = key.toString();
    }
    return contentHidden;
  }

  private static Rect touchable(AccessibilityWindowInfo window, Rect bounds) {
    if (Build.VERSION.SDK_INT < 33) return bounds;
    Region region = new Region();
    window.getRegionInScreen(region);
    return region.getBounds();
  }

  boolean keyboardShown() throws Exception {
    Rect display = Device.displayBounds();
    dropCache(ui);
    for (AccessibilityWindowInfo window : ui.getWindows()) {
      if (window.getType() != AccessibilityWindowInfo.TYPE_INPUT_METHOD) continue;
      Rect bounds = new Rect();
      window.getBoundsInScreen(bounds);
      if (Rect.intersects(display, touchable(window, bounds))) return true;
    }
    return false;
  }

  /** The package that owns the active window, or null. */
  String activePackage() {
    dropCache(ui);
    AccessibilityNodeInfo root = ui.getRootInActiveWindow();
    return root == null || root.getPackageName() == null ? null : root.getPackageName().toString();
  }

  private static void node(Writer reply, AccessibilityNodeInfo node, int maxDepth, int maxChildren, int depth) throws IOException {
    int all = node.getChildCount();
    int wanted = depth >= maxDepth ? 0 : Math.min(all, maxChildren);
    List<AccessibilityNodeInfo> children = new ArrayList<>(wanted);
    for (int i = 0; i < wanted; i++) {
      AccessibilityNodeInfo child = Build.VERSION.SDK_INT >= 33 ? node.getChild(i, prefetch()) : node.getChild(i);
      if (child != null) children.add(child);
    }
    boolean password = node.isPassword();
    CharSequence role = node.getExtras().getCharSequence(ROLE_DESCRIPTION);
    CharSequence state = state(node);
    List<CharSequence> actions = new ArrayList<>();
    int bits = bits(node, actions) | (children.size() < all ? PARTIAL : 0);
    if (role != null || state != null || !actions.isEmpty()) bits |= EXTRAS;
    Rect bounds = new Rect();
    node.getBoundsInScreen(bounds);
    reply.number(bits).rect(bounds);
    reply.out.writeShort(node.getDrawingOrder());
    reply.text(node.getClassName()).text(node.getPackageName()).text(node.getViewIdResourceName());
    // A password never leaves the device, not even as the dots that give its length away.
    reply.text(password && !node.isShowingHintText() ? null : node.getText());
    reply.text(node.getContentDescription()).text(node.getHintText());
    if ((bits & EXTRAS) != 0) {
      reply.text(role).text(state);
      reply.out.writeByte(Math.min(actions.size(), 255));
      for (int i = 0; i < Math.min(actions.size(), 255); i++) reply.text(actions.get(i));
    }
    reply.out.writeShort(children.size());
    for (AccessibilityNodeInfo child : children) node(reply, child, maxDepth, maxChildren, depth + 1);
  }

  private static CharSequence state(AccessibilityNodeInfo node) {
    AccessibilityNodeInfo.RangeInfo range = node.getRangeInfo();
    CharSequence state = Build.VERSION.SDK_INT >= 30 && !node.isCheckable() ? node.getStateDescription() : null;
    if (state != null || range == null) return state;
    float current = range.getCurrent();
    return current == Math.rint(current) ? String.valueOf((long) current) : String.valueOf(current);
  }

  private static int bits(AccessibilityNodeInfo node, List<CharSequence> actions) {
    int bits = 0;
    if (node.isClickable()) bits |= CLICKABLE;
    if (node.isEnabled()) bits |= ENABLED;
    if (node.isFocused()) bits |= FOCUSED;
    if (node.isCheckable()) bits |= CHECKABLE;
    if (node.isChecked()) bits |= CHECKED;
    if (Build.VERSION.SDK_INT >= 36 && node.getChecked() == AccessibilityNodeInfo.CHECKED_STATE_PARTIAL) bits |= MIXED;
    if (node.isSelected()) bits |= SELECTED;
    if (node.isPassword()) bits |= PASSWORD;
    if (node.isEditable()) bits |= EDITABLE;
    if (node.isVisibleToUser()) bits |= VISIBLE;
    if (node.isScrollable()) bits |= SCROLLABLE;
    if (node.isLongClickable()) bits |= LONG_CLICKABLE;
    if (Build.VERSION.SDK_INT >= 28 && node.isHeading()) bits |= HEADING;
    if (node.isShowingHintText()) bits |= HINT_SHOWING;
    if (node.isFocusable()) bits |= FOCUSABLE;
    boolean forward = false, backward = false, sideways = false;
    for (AccessibilityAction action : node.getActionList()) {
      int id = action.getId();
      if (id == AccessibilityNodeInfo.ACTION_SCROLL_FORWARD) forward = true;
      else if (id == AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD) backward = true;
      else if (id == AccessibilityAction.ACTION_SCROLL_UP.getId()) bits |= MORE_ABOVE;
      else if (id == AccessibilityAction.ACTION_SCROLL_DOWN.getId()) bits |= MORE_BELOW;
      else if (id == AccessibilityAction.ACTION_SCROLL_LEFT.getId() || id == AccessibilityAction.ACTION_SCROLL_RIGHT.getId()) sideways = true;
      else if (id >= FIRST_APP_ACTION && action.getLabel() != null) actions.add(action.getLabel());
    }
    AccessibilityNodeInfo.CollectionInfo grid = node.getCollectionInfo();
    sideways |= grid != null && grid.getRowCount() == 1 && grid.getColumnCount() > 1;
    if (!sideways) bits |= (backward ? MORE_ABOVE : 0) | (forward ? MORE_BELOW : 0);
    return bits;
  }
}
