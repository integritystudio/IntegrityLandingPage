import 'package:material_ui/material_ui.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';
import 'package:integrity_studio_ai/theme/colors.dart';
import 'package:integrity_studio_ai/config/content.dart';
import 'package:integrity_studio_ai/services/content_loader.dart';

import 'test_constants.dart';
import 'test_content.dart';

// Re-export test content helpers for convenience
export 'test_content.dart' show initializeTestContent, resetTestContent, loadRealContent;

// Default theme for testing
final ThemeData testTheme = ThemeData(
  brightness: Brightness.dark,
  scaffoldBackgroundColor: AppColors.gray900,
  colorScheme: const ColorScheme.dark(
    primary: AppColors.blue500,
    secondary: AppColors.purple500,
    surface: AppColors.gray800,
  ),
);

// =============================================================================
// Content Initialization
// =============================================================================

/// Ensure test content is loaded before widget tests.
///
/// This is called automatically by testableWidget/testableSection.
void _ensureContentLoaded() {
  if (!ContentLoader.isLoaded) {
    initializeTestContent();
  }
}

// =============================================================================
// Widget Test Wrappers
// =============================================================================

/// Wraps a widget in MaterialApp for testing.
///
/// Automatically initializes test content if not already loaded.
Widget testableWidget(Widget child, {ThemeData? theme}) {
  _ensureContentLoaded();
  return MaterialApp(
    debugShowCheckedModeBanner: false,
    theme: theme ?? testTheme,
    home: Scaffold(body: child),
  );
}

/// Wraps a section widget for testing.
///
/// Provides scroll context since sections are typically in ScrollView.
/// Automatically initializes test content if not already loaded.
Widget testableSection(Widget section, {ThemeData? theme}) {
  _ensureContentLoaded();
  return MaterialApp(
    debugShowCheckedModeBanner: false,
    theme: theme ?? testTheme,
    home: Scaffold(
      body: SingleChildScrollView(
        child: section,
      ),
    ),
  );
}

// =============================================================================
// WidgetTester Extensions
// =============================================================================

extension WidgetTesterX on WidgetTester {
  /// Pump widget wrapped in MaterialApp.
  Future<void> pumpApp(Widget widget) async {
    await pumpWidget(testableWidget(widget));
    await pumpAndSettleWithTimeout();
  }

  /// Pumps [page] as the home of a MaterialApp with [testTheme], the shape most page
  /// tests share: a phone size when [mobile], else [desktopSize]; then [frames]
  /// frames. With [clearOverflow], layout-overflow exceptions are cleared before
  /// and after, as the pages that overflow in tests need.
  Future<void> pumpPage(
    Widget page, {
    bool mobile = false,
    Size desktopSize = TestScreenSizes.desktop,
    int frames = 2,
    bool clearOverflow = false,
  }) async {
    if (clearOverflow) clearOverflowExceptions(this);
    setScreenSize(this, mobile ? TestScreenSizes.mobile : desktopSize);
    await pumpWidget(MaterialApp(theme: testTheme, home: page));
    for (var i = 0; i < frames; i++) {
      await pump();
    }
    if (clearOverflow) clearOverflowExceptions(this);
  }

  /// Pump section widget with scroll support.
  Future<void> pumpSection(Widget section) async {
    await pumpWidget(testableSection(section));
    await pumpAndSettleWithTimeout();
  }

  /// Scroll until widget is visible.
  ///
  /// Uses a fixed pump duration to avoid hanging on pages with continuous
  /// animations. Asserts the widget is found after scrolling to prevent
  /// silent failures when the target is never reached.
  ///
  /// Pass [scrollableType] to target a different scroll widget type, e.g.
  /// [CustomScrollView] for pages built with SubPageShell.
  Future<void> scrollUntilVisible(
    Finder finder, {
    double delta = kScrollDelta,
    int maxScrolls = kMaxScrollIterations,
    Type scrollableType = SingleChildScrollView,
  }) async {
    int scrollCount = 0;
    while (!finder.evaluate().isNotEmpty && scrollCount < maxScrolls) {
      await drag(find.byType(scrollableType), Offset(0, -delta));
      await pump(kFramePumpDuration);
      scrollCount++;
    }
    expect(
      finder.evaluate().isNotEmpty,
      true,
      reason: 'Element not found after $maxScrolls scrolls',
    );
  }

  /// Scroll until widget is visible on a page built with SubPageShell
  /// (which wraps content in a [CustomScrollView]).
  ///
  /// Uses [kSubPageScrollDelta] per step so the default iteration cap (50)
  /// reaches any section of a tall sub-page (up to 15 000 logical pixels).
  Future<void> scrollSubPageUntilVisible(Finder finder) => scrollUntilVisible(
    finder,
    delta: kSubPageScrollDelta,
    scrollableType: CustomScrollView,
  );

  /// Scroll until widget is visible on a widget-level section that uses
  /// [SingleChildScrollView] (e.g. ContactSection, ProvisionPage dialogs).
  Future<void> scrollSectionUntilVisible(Finder finder) => scrollUntilVisible(
    finder,
    scrollableType: SingleChildScrollView,
  );

  /// Wait for animations to complete with timeout.
  Future<void> pumpAndSettleWithTimeout({
    Duration timeout = kSettleTimeout,
  }) async {
    await pumpAndSettle(
      kFramePumpDuration,
      EnginePhase.sendSemanticsUpdate,
      timeout,
    );
  }

  /// Pump a fixed number of frames without waiting for animations to settle.
  ///
  /// Use this instead of pumpAndSettle() for pages with continuous animations
  /// that would cause pumpAndSettle to timeout. This approach is ~5x faster.
  /// Automatically clears overflow exceptions after pumping.
  Future<void> pumpFrames({int frames = kDefaultFrameCount}) async {
    for (var i = 0; i < frames; i++) {
      await pump(kFramePumpDuration);
    }
    clearOverflowExceptions(this);
  }
}

// =============================================================================
// Finder Extensions
// =============================================================================

extension FinderX on CommonFinders {
  /// Find widget by semantic label.
  Finder bySemanticsLabel(String label) {
    return find.bySemanticsLabel(label);
  }

  /// Find text widget containing substring.
  Finder textContaining(String substring) {
    return find.textContaining(substring);
  }

  /// Find widget by type and text.
  Finder widgetWithText<T extends Widget>(String text) {
    return find.widgetWithText(T, text);
  }
}

// =============================================================================
// Test Utilities
// =============================================================================

/// Creates a test window size for responsive testing.
void setScreenSize(WidgetTester tester, Size size) {
  tester.view.physicalSize = size;
  tester.view.devicePixelRatio = kTestDevicePixelRatio;
  addTearDown(() {
    tester.view.resetPhysicalSize();
    tester.view.resetDevicePixelRatio();
  });
}

/// Common screen sizes for responsive testing.
class TestScreenSizes {
  static const Size mobile = Size(375, 812); // iPhone X
  static const Size tablet = Size(768, 1024); // iPad
  static const Size desktop = Size(1440, 900); // Laptop
  static const Size desktopLarge = Size(1920, 1080); // Full HD
}

/// Set mobile viewport.
void setMobileSize(WidgetTester tester) {
  setScreenSize(tester, TestScreenSizes.mobile);
}

/// Set tablet viewport.
void setTabletSize(WidgetTester tester) {
  setScreenSize(tester, TestScreenSizes.tablet);
}

/// Set desktop viewport.
void setDesktopSize(WidgetTester tester) {
  setScreenSize(tester, TestScreenSizes.desktop);
}

// =============================================================================
// Assertion Helpers
// =============================================================================

/// Verify widget has expected text style.
void expectTextStyle(
  WidgetTester tester,
  Finder finder, {
  Color? color,
  double? fontSize,
  FontWeight? fontWeight,
}) {
  final widget = tester.widget<Text>(finder);
  final style = widget.style;

  if (color != null) {
    expect(style?.color, equals(color));
  }
  if (fontSize != null) {
    expect(style?.fontSize, equals(fontSize));
  }
  if (fontWeight != null) {
    expect(style?.fontWeight, equals(fontWeight));
  }
}

/// Verify container has expected decoration.
void expectContainerDecoration(
  WidgetTester tester,
  Finder finder, {
  Color? color,
  BorderRadius? borderRadius,
}) {
  final widget = tester.widget<Container>(finder);
  final decoration = widget.decoration as BoxDecoration?;

  if (color != null) {
    expect(decoration?.color, equals(color));
  }
  if (borderRadius != null) {
    expect(decoration?.borderRadius, equals(borderRadius));
  }
}

// =============================================================================
// Overflow Error Suppression
// =============================================================================

/// Check if an exception is an overflow error (visual-only, not functional).
bool isOverflowError(dynamic exception) {
  if (exception == null) return false;
  final message = exception.toString();
  return message.contains('overflowed') ||
      message.contains('RenderFlex') ||
      message.contains('A RenderFlex');
}

/// Check if FlutterErrorDetails represents an overflow error.
bool _isOverflowErrorDetails(FlutterErrorDetails details) {
  final exceptionMsg = details.exception.toString();
  final detailsMsg = details.toString();
  return exceptionMsg.contains('overflowed') ||
      exceptionMsg.contains('RenderFlex') ||
      exceptionMsg.contains('A RenderFlex') ||
      detailsMsg.contains('overflowed');
}

/// Clear overflow exceptions from the tester. Rethrows non-overflow exceptions.
void clearOverflowExceptions(WidgetTester tester) {
  Object? exception = tester.takeException();
  while (exception != null) {
    if (!isOverflowError(exception)) {
      throw exception;
    }
    exception = tester.takeException();
  }
}

void Function(FlutterErrorDetails)? _originalOnError;

/// Set up overflow error suppression. Call in setUp().
void setUpOverflowErrorSuppression() {
  _originalOnError = FlutterError.onError;
  FlutterError.onError = (FlutterErrorDetails details) {
    if (!_isOverflowErrorDetails(details)) {
      _originalOnError?.call(details);
    }
  };
}

/// Tear down overflow error suppression. Call in tearDown().
void tearDownOverflowErrorSuppression() {
  FlutterError.onError = _originalOnError;
}

// =============================================================================
// Test Data Generators
// =============================================================================

// =============================================================================
// Standard Page Test Helpers
// =============================================================================

/// Type for pump functions that create a page widget.
typedef PagePumpFunction = Future<void> Function(
  WidgetTester tester, {
  VoidCallback? onBack,
  VoidCallback? onShowCookieSettings,
  bool mobile,
});

/// Test standard page structure elements (Scaffold, CustomScrollView, SliverAppBar, back button).
///
/// Call within a group() to add these standardized tests:
/// ```dart
/// group('page structure', () {
///   testPageStructure(pumpMyPage);
/// });
/// ```
void testPageStructure(
  Future<void> Function(WidgetTester) pumpPage, {
  bool hasBackButton = true,
}) {
  testWidgets('renders Scaffold', (tester) async {
    await pumpPage(tester);
    expect(find.byType(Scaffold), findsOneWidget);
  });

  testWidgets('renders CustomScrollView', (tester) async {
    await pumpPage(tester);
    expect(find.byType(CustomScrollView), findsOneWidget);
  });

  testWidgets('renders SliverAppBar', (tester) async {
    await pumpPage(tester);
    expect(find.byType(SliverAppBar), findsOneWidget);
  });

  if (hasBackButton) {
    testWidgets('renders back button', (tester) async {
      await pumpPage(tester);
      expect(find.byIcon(LucideIcons.arrowLeft), findsOneWidget);
    });
  }
}

/// Test back button callback functionality.
///
/// Call within a group() to add back button tests:
/// ```dart
/// group('navigation', () {
///   testBackButtonCallback(pumpMyPage);
/// });
/// ```
void testBackButtonCallback(PagePumpFunction pumpPage) {
  testWidgets('back button triggers onBack callback', (tester) async {
    bool backCalled = false;
    await pumpPage(tester, onBack: () => backCalled = true, mobile: false);

    await tester.tap(find.byIcon(LucideIcons.arrowLeft));
    await tester.pump();

    expect(backCalled, isTrue);
  });
}

/// Test back button and "Back to Home" text button callbacks.
///
/// Call within a group() to add both back button tests:
/// ```dart
/// group('navigation', () {
///   testBackButtonCallbacks(pumpMyPage);
/// });
/// ```
void testBackButtonCallbacks(
  PagePumpFunction pumpPage, {
  String? backButtonText,
}) {
  testBackButtonCallback(pumpPage);

  testWidgets('back-to-home button triggers onBack callback', (tester) async {
    final resolvedText = backButtonText ?? CTAText.backToHome;
    bool backCalled = false;
    await pumpPage(tester, onBack: () => backCalled = true, mobile: false);

    await tester.tap(find.text(resolvedText));
    await tester.pump();

    expect(backCalled, isTrue);
  });
}

/// Test responsive layout rendering across viewport sizes.
///
/// Call within a group() to add responsive tests:
/// ```dart
/// group('responsive layout', () {
///   testResponsiveLayout<MyPage>(pumpMyPage);
/// });
/// ```
///
/// Pass `includeMobile: false` only for a page with a known mobile layout
/// failure, and say at the call site what fails.
void testResponsiveLayout<T extends Widget>(
  PagePumpFunction pumpPage, {
  String? expectedTitle,
  bool includeMobile = true,
  bool includeTablet = false,
}) {
  if (includeMobile) {
    testWidgets('renders on mobile viewport', (tester) async {
      await pumpPage(tester, mobile: true);
      expect(find.byType(T), findsOneWidget);
      if (expectedTitle != null) {
        expect(find.text(expectedTitle), findsWidgets);
      }
    });
  }

  testWidgets('renders on desktop viewport', (tester) async {
    await pumpPage(tester, mobile: false);
    expect(find.byType(T), findsOneWidget);
    if (expectedTitle != null) {
      expect(find.text(expectedTitle), findsWidgets);
    }
  });

  if (includeTablet) {
    testWidgets('renders on tablet viewport', (tester) async {
      // pumpPage sizes the view for its mobile/desktop branch, so a tablet
      // size set before it is overwritten. Resize after it and rebuild.
      await pumpPage(tester, mobile: false);
      setTabletSize(tester);
      await tester.pump();

      expect(
        MediaQuery.sizeOf(tester.element(find.byType(T))).width,
        TestScreenSizes.tablet.width,
      );
      expect(find.byType(T), findsOneWidget);
      if (expectedTitle != null) {
        expect(find.text(expectedTitle), findsWidgets);
      }
    });
  }
}

// =============================================================================
// Test Data Generators
// =============================================================================

/// Generate test consent preferences.
class TestData {
  static Map<String, dynamic> consentJson({
    bool essential = true,
    bool analytics = true,
    bool marketing = false,
  }) {
    return {
      'essential': essential,
      'analytics': analytics,
      'marketing': marketing,
      'timestamp': DateTime.now().toIso8601String(),
      'consentVersion': '1.0',
    };
  }

  static Map<String, dynamic> acceptAllConsentJson() {
    return consentJson(analytics: true, marketing: true);
  }

  static Map<String, dynamic> essentialOnlyConsentJson() {
    return consentJson(analytics: false, marketing: false);
  }
}
