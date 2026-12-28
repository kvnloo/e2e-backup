package dev.e2e.android;

import android.app.UiAutomation;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.HandlerThread;
import android.util.SparseLongArray;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityWindowInfo;
import java.lang.reflect.Field;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

/**
 * Fetches nodes in as few questions to the app as it can. The app answers each between two frames, so while it scrolls one
 * question takes a whole frame.
 */
final class Nodes {
  private static final int PREFETCH =
      AccessibilityNodeInfo.FLAG_PREFETCH_DESCENDANTS_DEPTH_FIRST | AccessibilityNodeInfo.FLAG_PREFETCH_UNINTERRUPTIBLE;
  private static final int HELPERS = 8;
  /** Android gives an app 5 s to answer for one node, so a child that takes longer never comes. */
  private static final long CHILD_SECONDS = 10;
  /** The most a read of the whole screen takes. The server answers one request at a time, and one stuck would end it. */
  private static final long READ_SECONDS = 30;
  private static final String CLIENT = "android.view.accessibility.AccessibilityInteractionClient";

  private final UiAutomation ui;
  private final Handler events;
  /** When each window last scrolled. Android fetches nodes one by one for a while after that. */
  private final SparseLongArray scrolled;
  /** The client's own way to a node, which the public ones wrap. Null when this Android does not have it. */
  private Method find;
  /** A look into the client's cache that asks no app. Null when this Android does not have it. */
  private Method held;
  private Method childId;
  private Object cache;
  private int connection;
  private long rootId;
  private final ExecutorService helpers = Executors.newFixedThreadPool(HELPERS, task -> {
    Thread thread = new Thread(task, "e2e-nodes");
    thread.setDaemon(true);
    return thread;
  });

  Nodes(UiAutomation ui) {
    this.ui = ui;
    events = eventsOf(ui);
    scrolled = scrolledWindows();
    if (Build.VERSION.SDK_INT < 33) return;
    try {
      connection = (Integer) UiAutomation.class.getMethod("getConnectionId").invoke(ui);
      rootId = AccessibilityNodeInfo.class.getField("ROOT_NODE_ID").getLong(null);
      find = Class.forName(CLIENT)
          .getMethod("findAccessibilityNodeInfoByAccessibilityId", int.class, int.class, long.class, boolean.class, int.class, Bundle.class);
    } catch (ReflectiveOperationException missing) {
      find = null;
    }
    try {
      Object shared = Class.forName(CLIENT).getMethod("getCache", int.class).invoke(null, connection);
      childId = AccessibilityNodeInfo.class.getMethod("getChildId", int.class);
      held = shared.getClass().getMethod("getNode", int.class, long.class);
      cache = shared;
    } catch (ReflectiveOperationException | RuntimeException missing) {
      held = null;
    }
  }

  /**
   * Runs a read on the thread that takes accessibility events, so that none is handled meanwhile. An event drops what the
   * cache has of the view it is about, and a list that scrolls sends one with each frame.
   *
   * What was read does not stay in the cache. An event about a cached node has Android ask the app for it again, on the same
   * thread, and an app that was stopped in the meantime holds that thread, and the next read, for 5 s.
   */
  <T> T undisturbed(Callable<T> read) throws Exception {
    FutureTask<T> task = new FutureTask<>(() -> {
      try {
        return read.call();
      } finally {
        dropCache(ui);
      }
    });
    if (events == null || !events.postAtFrontOfQueue(task)) task.run();
    return result(task, READ_SECONDS);
  }

  /** The windows as they are now. What was fetched before is dropped. */
  List<AccessibilityWindowInfo> windows() {
    dropCache(ui);
    if (scrolled != null) {
      synchronized (scrolled) {
        scrolled.clear();
      }
    }
    return ui.getWindows();
  }

  /** The root of each window, in order, or null for one whose app does not answer. The apps are asked at the same time. */
  List<AccessibilityNodeInfo> roots(List<AccessibilityWindowInfo> windows) throws Exception {
    List<Future<AccessibilityNodeInfo>> asked = new ArrayList<>(windows.size());
    for (AccessibilityWindowInfo window : windows) asked.add(helpers.submit(() -> root(window)));
    List<AccessibilityNodeInfo> roots = new ArrayList<>(windows.size());
    for (Future<AccessibilityNodeInfo> root : asked) roots.add(result(root, CHILD_SECONDS));
    return roots;
  }

  /** The root and the nodes below it. A window's own `getRoot` goes around the cache, and so brings the root alone. */
  private AccessibilityNodeInfo root(AccessibilityWindowInfo window) {
    if (find != null) {
      try {
        Object client = Class.forName(CLIENT).getMethod("getInstance").invoke(null);
        return (AccessibilityNodeInfo) find.invoke(client, connection, window.getId(), rootId, false, PREFETCH, null);
      } catch (ClassNotFoundException | NoSuchMethodException | IllegalAccessException missing) {
        find = null;
      } catch (InvocationTargetException gone) {
        // The window closed during this one read, and the next has every use for the method.
      }
    }
    try {
      return Build.VERSION.SDK_INT >= 33 ? window.getRoot(PREFETCH) : window.getRoot();
    } catch (RuntimeException gone) {
      return null;
    }
  }

  /** The text fields of the window that has the input focus, in the order of the tree. */
  List<AccessibilityNodeInfo> fields() throws Exception {
    return undisturbed(() -> {
      List<AccessibilityWindowInfo> focused = new ArrayList<>();
      for (AccessibilityWindowInfo window : windows()) if (window.isFocused()) focused.add(window);
      List<AccessibilityNodeInfo> fields = new ArrayList<>();
      for (Branch tree : trees(roots(focused), Tree.DEEPEST, Integer.MAX_VALUE)) addFields(tree, fields);
      return fields;
    });
  }

  private static void addFields(Branch branch, List<AccessibilityNodeInfo> fields) {
    if (branch == null) return;
    if (branch.node.isEditable()) fields.add(branch.node);
    for (Branch child : branch.children) addFields(child, fields);
  }

  /** Runs `work` next to a read. */
  <T> Future<T> aside(Callable<T> work) {
    return helpers.submit(work);
  }

  /** A node and the children it was read with, which are null where the app did not give one. */
  static final class Branch {
    final AccessibilityNodeInfo node;
    final Branch[] children;

    Branch(AccessibilityNodeInfo node, int wanted) {
      this.node = node;
      children = new Branch[wanted];
    }
  }

  /** A child the app was asked for. */
  private static final class Gap {
    final Branch parent;
    final int at, depth;
    final Future<AccessibilityNodeInfo> answer;

    Gap(Branch parent, int at, int depth, Future<AccessibilityNodeInfo> answer) {
      this.parent = parent;
      this.at = at;
      this.depth = depth;
      this.answer = answer;
    }
  }

  /** One tree for each root, which is null where the root is. */
  List<Branch> trees(List<AccessibilityNodeInfo> roots, int maxDepth, int maxChildren) throws Exception {
    ArrayDeque<Gap> gaps = new ArrayDeque<>();
    List<Branch> trees = new ArrayList<>(roots.size());
    for (AccessibilityNodeInfo root : roots) trees.add(root == null ? null : grow(root, 0, maxDepth, maxChildren, gaps));
    for (Gap gap; (gap = gaps.poll()) != null; ) {
      AccessibilityNodeInfo node = result(gap.answer, CHILD_SECONDS);
      if (node != null) gap.parent.children[gap.at] = grow(node, gap.depth, maxDepth, maxChildren, gaps);
    }
    return trees;
  }

  /**
   * The part of a tree that is here already. What is missing is asked for on the way, all of it at once: an answer brings the
   * nodes below the one it is for, and not the ones beside it.
   */
  private Branch grow(AccessibilityNodeInfo node, int depth, int maxDepth, int maxChildren, ArrayDeque<Gap> gaps) throws ReflectiveOperationException {
    Branch branch = new Branch(node, depth >= maxDepth ? 0 : Math.min(node.getChildCount(), maxChildren));
    for (int i = 0; i < branch.children.length; i++) {
      int at = i;
      AccessibilityNodeInfo child = held == null ? null : (AccessibilityNodeInfo) held.invoke(cache, node.getWindowId(), childId.invoke(node, at));
      if (child != null) branch.children[at] = grow(child, depth + 1, maxDepth, maxChildren, gaps);
      else gaps.add(new Gap(branch, at, depth + 1, helpers.submit(() -> child(node, at))));
    }
    return branch;
  }

  /** Null for a child that is gone. Android throws instead when the window closes while it answers. */
  private static AccessibilityNodeInfo child(AccessibilityNodeInfo node, int at) {
    try {
      return Build.VERSION.SDK_INT >= 33 ? node.getChild(at, PREFETCH) : node.getChild(at);
    } catch (RuntimeException gone) {
      return null;
    }
  }

  static void dropCache(UiAutomation ui) {
    if (Build.VERSION.SDK_INT >= 34) ui.clearCache();
    else ui.setServiceInfo(ui.getServiceInfo());
  }

  static <T> T result(Future<T> future, long seconds) throws Exception {
    try {
      return future.get(seconds, TimeUnit.SECONDS);
    } catch (TimeoutException stuck) {
      future.cancel(true);
      throw new IllegalStateException("the app in front did not answer within " + seconds + " s", stuck);
    } catch (ExecutionException failed) {
      if (failed.getCause() instanceof Exception) throw (Exception) failed.getCause();
      throw failed;
    }
  }

  /** Null when this Android has it elsewhere. A read is then only slower while something scrolls. */
  private static Handler eventsOf(UiAutomation ui) {
    try {
      Field thread = UiAutomation.class.getDeclaredField("mRemoteCallbackThread");
      thread.setAccessible(true);
      return new Handler(((HandlerThread) thread.get(ui)).getLooper());
    } catch (ReflectiveOperationException | RuntimeException missing) {
      return null;
    }
  }

  /** Null before Android 11, which fetches nodes the same way at all times, or when this Android has it elsewhere. */
  private static SparseLongArray scrolledWindows() {
    try {
      Field windows = Class.forName(CLIENT).getDeclaredField("sScrollingWindows");
      windows.setAccessible(true);
      return (SparseLongArray) windows.get(null);
    } catch (ReflectiveOperationException | RuntimeException missing) {
      return null;
    }
  }
}
