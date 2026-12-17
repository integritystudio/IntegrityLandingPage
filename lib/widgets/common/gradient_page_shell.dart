import 'package:material_ui/material_ui.dart';
import 'package:integrity_studio_ai/theme/theme.dart';
import 'package:integrity_studio_ai/widgets/common/containers.dart';

/// Scaffold shell for simple pages using a gradient background.
///
/// Provides the recurring layout:
/// `Scaffold(appBar: back button) -> GradientBackground -> Center -> ResponsiveContainer`
///
/// Used by checkout success, sender health, auth, and provision pages.
class GradientPageShell extends StatelessWidget {
  final VoidCallback? onBack;
  final double maxWidth;
  final bool scrollable;
  final Widget child;

  const GradientPageShell({
    super.key,
    this.onBack,
    this.maxWidth = 500,
    this.scrollable = false,
    required this.child,
  });

  @override
  Widget build(BuildContext context) {
    final isMobile = ResponsiveUtils.isMobile(context);

    Widget content = ResponsiveContainer(
      maxWidth: maxWidth,
      additionalPadding: EdgeInsets.all(
        isMobile ? AppSpacing.lg : AppSpacing.xl,
      ),
      child: child,
    );

    content = scrollable
        ? SingleChildScrollView(child: Center(child: content))
        : Center(child: content);

    return Scaffold(
      backgroundColor: AppColors.backgroundPrimary,
      appBar: AppBar(
        backgroundColor: Colors.transparent,
        elevation: 0,
        leading: onBack != null
            ? IconButton(
                icon: const Icon(Icons.arrow_back),
                onPressed: onBack,
              )
            : null,
      ),
      body: GradientBackground(
        child: content,
      ),
    );
  }
}
