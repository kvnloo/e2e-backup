package dev.e2e.android;

import android.content.Context;

/** What differs between a server that `app_process` hosts and one that `am instrument` does. */
interface Host {
  /** A context whose package may use the clipboard and read other packages. */
  Context context() throws Exception;

  String name();
}
