package dev.e2e.android;

/** An operation the device or the app turned down, with the status its reply carries. */
final class Refusal extends Exception {
  static final int FAILED = 1, NOT_INSTALLED = 2, NO_FIELD = 3, TEXT_REFUSED = 4, UNSPELLABLE = 5;

  final int status;

  Refusal(int status, String message) {
    super(message);
    this.status = status;
  }
}
