import 'package:flutter/foundation.dart';

/// Installs global error handlers for builds that run without Sentry.
///
/// Flutter routes errors two ways: errors inside framework callbacks (build,
/// layout, paint) reach [FlutterError.onError]; everything else — async
/// errors, plugin calls — reaches [PlatformDispatcher.onError].
///
/// This is console-only by design: it adds no remote reporting. The
/// dispatcher handler routes uncaught async errors through [debugPrint] and
/// marks them handled; remote capture needs a DSN (Sentry) or a reporter hook.
///
/// `SentryFlutter.init` installs both itself, so call this only on the
/// no-DSN path or it would be overwritten/duplicated.
void installGlobalErrorHandlers() {
  FlutterError.onError = (details) {
    // Keep the default console output.
    FlutterError.presentError(details);
  };

  PlatformDispatcher.instance.onError = (error, stack) {
    debugPrint('Uncaught async error: $error\n$stack');
    // true = handled, so the engine does not also report it.
    return true;
  };
}
