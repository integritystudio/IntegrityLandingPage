import 'package:flutter/foundation.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integrity_studio_ai/utils/error_handlers.dart';

void main() {
  late FlutterExceptionHandler? originalOnError;
  late bool Function(Object, StackTrace)? originalDispatcherOnError;

  setUp(() {
    originalOnError = FlutterError.onError;
    originalDispatcherOnError = PlatformDispatcher.instance.onError;
  });

  tearDown(() {
    FlutterError.onError = originalOnError;
    PlatformDispatcher.instance.onError = originalDispatcherOnError;
  });

  test('installs a PlatformDispatcher handler that marks errors handled', () {
    installGlobalErrorHandlers();

    final handler = PlatformDispatcher.instance.onError;
    expect(handler, isNotNull);

    final logged = <String?>[];
    final originalDebugPrint = debugPrint;
    debugPrint = (message, {wrapWidth}) => logged.add(message);
    addTearDown(() => debugPrint = originalDebugPrint);

    final handled = handler!(StateError('boom'), StackTrace.current);

    expect(handled, isTrue);
    expect(logged.single, contains('boom'));
  });

  test('FlutterError.onError presents the error to the console', () {
    final originalPresentError = FlutterError.presentError;
    addTearDown(() => FlutterError.presentError = originalPresentError);

    final presented = <FlutterErrorDetails>[];
    FlutterError.presentError = presented.add;

    installGlobalErrorHandlers();
    final details = FlutterErrorDetails(exception: StateError('framework boom'));
    FlutterError.onError!(details);

    expect(presented, [details]);
  });
}
