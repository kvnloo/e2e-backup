package dev.e2e.android;

import android.app.Instrumentation;
import android.app.UiAutomation;
import android.content.Context;
import android.net.LocalServerSocket;
import android.os.Build;
import android.os.Bundle;
import android.util.Log;

/** Runs the same server under `am instrument`, for a device that refuses it under `app_process`. */
public final class EngineInstrumentation extends Instrumentation {
  private String socket;

  @Override
  public void onCreate(Bundle arguments) {
    super.onCreate(arguments);
    socket = arguments.getString("socket");
    start();
  }

  @Override
  public void onStart() {
    Bundle result = new Bundle();
    int code = 0;
    try {
      LocalServerSocket server = new LocalServerSocket(socket);
      UiAutomation ui = getUiAutomation(UiAutomation.FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES);
      if (Build.VERSION.SDK_INT >= 29) ui.adoptShellPermissionIdentity();
      Core core = new Core(ui, new Host() {
        @Override
        public Context context() {
          return getContext();
        }

        @Override
        public String name() {
          return "instrumentation";
        }
      });
      Bundle ready = new Bundle();
      ready.putString("e2e-ready", "true");
      sendStatus(1, ready);
      core.serve(server, () -> finish(1, new Bundle()));
    } catch (Throwable failure) {
      result.putString("error", Log.getStackTraceString(failure));
      code = 1;
    }
    finish(code, result);
  }
}
