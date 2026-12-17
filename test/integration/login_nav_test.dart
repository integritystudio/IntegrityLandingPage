import 'package:material_ui/material_ui.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:go_router/go_router.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';
import 'package:plugin_platform_interface/plugin_platform_interface.dart';
import 'package:url_launcher_platform_interface/link.dart';
import 'package:url_launcher_platform_interface/url_launcher_platform_interface.dart';
import 'package:integrity_studio_ai/config/content.dart';
import 'package:integrity_studio_ai/pages/landing_page.dart';
import 'helpers/integration_test_helpers.dart';

/// Integration tests for the homepage Log In entry point.
///
/// Log In sends existing customers off-site to the dashboard SPA, which owns
/// the Auth0 Universal Login redirect (auth code + PKCE) — this site never
/// handles their credentials. Desktop shows an inline button; the compact
/// (mobile/tablet) nav exposes the same destination via the hamburger menu.
void main() {
  late _FakeUrlLauncher fakeLauncher;
  late UrlLauncherPlatform originalLauncher;

  /// URLs the app asked the platform to open, newest last.
  late List<String> launched;

  setUp(() {
    suppressOverflowErrors();
    originalLauncher = UrlLauncherPlatform.instance;
    fakeLauncher = _FakeUrlLauncher();
    launched = fakeLauncher.launched;
    UrlLauncherPlatform.instance = fakeLauncher;
  });

  tearDown(() {
    restoreErrorHandler();
    UrlLauncherPlatform.instance = originalLauncher;
  });

  GoRouter buildRouter() => GoRouter(
        initialLocation: Routes.home,
        routes: [
          GoRoute(
            path: Routes.home,
            builder: (context, state) => LandingPage(onShowCookieSettings: () {}),
          ),
          GoRoute(
            path: Routes.docs,
            builder: (context, state) => const Scaffold(body: Text('Docs')),
          ),
        ],
      );

  Future<void> pumpHome(WidgetTester tester) async {
    await tester.pumpWidget(MaterialApp.router(routerConfig: buildRouter()));
    await pumpFrames(tester, frames: 20);
  }

  group('Homepage Log In', () {
    testWidgets('desktop nav shows a Log In button', (tester) async {
      setDesktopSize(tester);
      await pumpHome(tester);

      expect(find.text(CTAText.logIn), findsOneWidget);
    });

    testWidgets('tapping Log In opens the dashboard SPA', (tester) async {
      setDesktopSize(tester);
      await pumpHome(tester);

      await tester.tap(find.text(CTAText.logIn));
      await pumpFrames(tester, frames: 15);

      expect(launched, [ExternalUrls.dashboardApp]);
    });

    testWidgets('compact nav offers Log In in the menu', (tester) async {
      setMobileSize(tester);
      await pumpHome(tester);

      await tester.tap(find.byIcon(LucideIcons.menu));
      await pumpFrames(tester, frames: 15);

      expect(find.text(CTAText.logIn), findsOneWidget);
    });

    testWidgets('compact nav Log In opens the dashboard SPA', (tester) async {
      setMobileSize(tester);
      await pumpHome(tester);

      await tester.tap(find.byIcon(LucideIcons.menu));
      await pumpFrames(tester, frames: 15);
      await tester.tap(find.text(CTAText.logIn));
      await pumpFrames(tester, frames: 15);

      expect(launched, [ExternalUrls.dashboardApp]);
    });

    // Log In shares _handleNavItemSelected with every other menu entry, so
    // guard that an app path still routes in-app rather than off-site.
    testWidgets('an app-path nav item routes in-app, not off-site',
        (tester) async {
      setMobileSize(tester);
      await pumpHome(tester);

      await tester.tap(find.byIcon(LucideIcons.menu));
      await pumpFrames(tester, frames: 15);
      await tester.tap(find.text('Docs'));
      await pumpFrames(tester, frames: 15);

      expect(find.text('Docs'), findsOneWidget);
      expect(launched, isEmpty);
    });
  });
}

/// Fakes the url_launcher platform interface rather than its method channel:
/// the channel name and wire format are plugin internals that can change in a
/// bugfix release, the platform interface is the supported seam.
class _FakeUrlLauncher extends UrlLauncherPlatform
    with MockPlatformInterfaceMixin {
  final List<String> launched = [];

  @override
  LinkDelegate? get linkDelegate => null;

  @override
  Future<bool> canLaunch(String url) async => true;

  @override
  Future<bool> launchUrl(String url, LaunchOptions options) async {
    launched.add(url);
    return true;
  }
}
