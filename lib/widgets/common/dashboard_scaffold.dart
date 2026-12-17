import 'package:material_ui/material_ui.dart';

import 'package:integrity_studio_ai/theme/theme.dart';
import 'package:integrity_studio_ai/widgets/common/containers.dart';

/// Shared scaffold for dashboard pages: transparent AppBar with optional back
/// button, gradient background, responsive container, heading + subtitle.
///
/// Pages supply [title], [subtitle], and [children] (the content below the
/// subtitle). The scaffold handles the Scaffold, AppBar, GradientBackground,
/// ResponsiveContainer, and heading layout.
class DashboardScaffold extends StatelessWidget {
  final String title;
  final String? subtitle;
  final VoidCallback? onBack;
  final TextStyle? titleStyle;
  final List<Widget> children;

  /// Trailing app bar actions, e.g. the dashboard's sign-out button.
  final List<Widget>? actions;

  const DashboardScaffold({
    super.key,
    required this.title,
    this.subtitle,
    required this.children,
    this.onBack,
    this.titleStyle,
    this.actions,
  });

  @override
  Widget build(BuildContext context) {
    final isMobile = MediaQuery.of(context).size.width < 768;

    return Scaffold(
      backgroundColor: AppColors.backgroundPrimary,
      appBar: AppBar(
        backgroundColor: Colors.transparent,
        elevation: 0,
        leading: onBack != null
            ? IconButton(icon: const Icon(Icons.arrow_back), onPressed: onBack)
            : null,
        actions: actions,
      ),
      body: GradientBackground(
        // Scrolls when the content is taller than the viewport; short content
        // stays centred. Without it the lower cards were clipped on short screens.
        child: Center(
          child: SingleChildScrollView(
            child: ResponsiveContainer(
              maxWidth: 600,
              additionalPadding: EdgeInsets.all(
                isMobile ? AppSpacing.lg : AppSpacing.xl,
              ),
              child: Column(
                mainAxisAlignment: MainAxisAlignment.center,
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    title,
                    style: (titleStyle ?? AppTypography.headingLG).copyWith(
                      color: AppColors.textPrimary,
                    ),
                  ),
                  if (subtitle != null) ...[
                    const SizedBox(height: AppSpacing.sm),
                    Text(
                      subtitle!,
                      style: AppTypography.bodyMD.copyWith(
                        color: AppColors.gray300,
                      ),
                    ),
                  ],
                  const SizedBox(height: AppSpacing.lg),
                  ...children,
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}
