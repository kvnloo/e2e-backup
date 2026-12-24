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
import java.lang.reflect.Method;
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
  /** A node of the cache comes well under this, and one the app is asked for well over it. */
  private static final long ASKED_NANOS = 1_000_000;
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
  }

  /**
   * Runs a read on the thread that takes accessibility events, so that none is handled meanwhile. An event drops what the
   * cache has of the view it is about, and a list that scrolls sends one with each frame.
   */
  void undisturbed(Callable<Void> read) throws Exception {
    FutureTask<Void> task = new FutureTask<>(read);
    if (events == null || !events.postAtFrontOfQueue(task)) task.run();
    result(task, READ_SECONDS);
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

  /** The root and the nodes below it. A window's own `getRoot` goes around the cache, and so brings the root alone. */
  AccessibilityNodeInfo root(AccessibilityWindowInfo window) {
    if (find != null) {
      try {
        Object client = Class.forName(CLIENT).getMethod("getInstance").invoke(null);
        return (AccessibilityNodeInfo) find.invoke(client, connection, window.getId(), rootId, false, PREFETCH, null);
      } catch (ReflectiveOperationException missing) {
        find = null;
      }
    }
    return Build.VERSION.SDK_INT >= 33 ? window.getRoot(PREFETCH) : window.getRoot();
  }

  /**
   * The first `wanted` children. A fetch brings the nodes below the one it is for, and not the ones beside it. So once the app
   * had to be asked for a child, it is asked for the rest at once.
   */
  List<AccessibilityNodeInfo> children(AccessibilityNodeInfo node, int wanted) throws Exception {
    List<AccessibilityNodeInfo> children = new ArrayList<>(wanted);
    int next = 0;
    for (boolean asked = false; next < wanted && !asked; next++) {
      long started = System.nanoTime();
      keep(children, child(node, next));
      asked = System.nanoTime() - started > ASKED_NANOS;
    }
    List<Future<AccessibilityNodeInfo>> rest = new ArrayList<>(wanted - next);
    for (; next < wanted; next++) {
      int at = next;
      rest.add(helpers.submit(() -> child(node, at)));
    }
    for (Future<AccessibilityNodeInfo> child : rest) keep(children, result(child, CHILD_SECONDS));
    return children;
  }

  private static void keep(List<AccessibilityNodeInfo> children, AccessibilityNodeInfo child) {
    if (child != null) children.add(child);
  }

  private static AccessibilityNodeInfo child(AccessibilityNodeInfo node, int at) {
    return Build.VERSION.SDK_INT >= 33 ? node.getChild(at, PREFETCH) : node.getChild(at);
  }

  static void dropCache(UiAutomation ui) {
    if (Build.VERSION.SDK_INT >= 34) ui.clearCache();
    else ui.setServiceInfo(ui.getServiceInfo());
  }

  private static <T> T result(Future<T> future, long seconds) throws Exception {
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
