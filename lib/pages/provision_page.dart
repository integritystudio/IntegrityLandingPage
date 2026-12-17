import 'package:material_ui/material_ui.dart';
import 'package:go_router/go_router.dart';
import 'package:integrity_studio_ai/config/content/constants.dart';
import 'package:integrity_studio_ai/services/analytics.dart';
import 'package:integrity_studio_ai/services/auth0_service.dart';
import 'package:integrity_studio_ai/services/provisioning_service.dart';
import 'package:integrity_studio_ai/theme/theme.dart';
import 'package:integrity_studio_ai/widgets/common/alert.dart';
import 'package:integrity_studio_ai/widgets/common/buttons.dart';
import 'package:integrity_studio_ai/widgets/common/containers.dart';
import 'package:integrity_studio_ai/utils/security_utils.dart';
import 'package:integrity_studio_ai/widgets/common/copyable_code_field.dart';
import 'package:integrity_studio_ai/pages/dashboard_page.dart';

/// Arguments passed to ProvisionPage via GoRouter state.extra.
class ProvisionArgs {
  final Auth0Session session;

  /// Set when the user arrived from the signup form; a paid tier continues to
  /// checkout once the key (and with it the org) exists.
  final SignupIntent? signup;

  const ProvisionArgs({required this.session, this.signup});
}

/// Provision API key page.
///
/// Reached from the Auth0 callback when the signed-in user has no org yet, and
/// from the dashboard's API key card. Generating the first key creates their
/// org; a later one reuses it. The key is shown once, in a copyable code block.
class ProvisionPage extends StatefulWidget {
  final ProvisionArgs args;
  final VoidCallback? onBack;

  const ProvisionPage({
    super.key,
    required this.args,
    this.onBack,
  });

  @override
  State<ProvisionPage> createState() => _ProvisionPageState();
}

class _ProvisionPageState extends State<ProvisionPage> {
  bool _isLoading = false;
  String? _errorMessage;
  String? _apiKey;
  BootstrapSuccess? _bootstrapResult;
  bool _pageViewTracked = false;

  /// The idempotency key of a provision whose answer never arrived, kept so the next
  /// click repeats it and the receiver revokes the key that attempt may have minted
  /// (sign-up review S8). Null once any answer is seen.
  String? _pendingRequestId;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (!_pageViewTracked) {
      _pageViewTracked = true;
      AnalyticsService.trackPageView('provision');
    }
  }

  Future<void> _provisionApiKey() async {
    setState(() {
      _isLoading = true;
      _errorMessage = null;
    });

    // Sent exactly as Auth0 returned it; the receiver compares it with /userinfo
    // case-insensitively.
    final session = widget.args.session;
    final event = ProvisioningEvent(
      action: 'provision_api_key',
      name: session.email.split('@')[0],
      email: session.email,
      orgName: widget.args.signup?.orgName,
    );

    final requestId = _pendingRequestId ??= ProvisioningService.newRequestId();
    final response = await ProvisioningService.sendEvent(
      event,
      jwt: session.accessToken,
      requestId: requestId,
    );
    // An answered request is settled: its id must never be sent again, or the
    // receiver would revoke the key just shown.
    if (response is! ProvisioningError || !response.outcomeUnknown) {
      _pendingRequestId = null;
    }

    if (!mounted) return;

    switch (response) {
      case ProvisioningSuccess():
        setState(() {
          _apiKey = response.apiKey;
          _isLoading = false;
        });
        AnalyticsService.trackEvent(eventName: 'api_key_provisioned');
        _loadBootstrap();
      case ProvisioningError():
        setState(() {
          _errorMessage = SecurityUtils.sanitizeServerError(response.error);
          _isLoading = false;
        });
    }
  }

  /// The in-app dashboard, where billing, usage and quota live; it links on to
  /// integritystudio.dev through its Observability card. The session is already
  /// in hand, so it goes in route args like the callback's — never in a URL
  /// (CR04). CR56.
  void _goToDashboard() => context.go(
        Routes.dashboard,
        extra: DashboardArgs(jwt: widget.args.session.accessToken),
      );

  /// Paid tiers pay only now that the org exists, so the checkout session can be
  /// attributed to it (a checkout opened before provisioning was never linked).
  void _goToCheckout(SignupIntent signup) {
    context.go(
      Routes.checkout,
      extra: CheckoutArgs(jwt: widget.args.session.accessToken, tier: signup.tier),
    );
  }

  Future<void> _loadBootstrap() async {
    final result = await ProvisioningService.bootstrap(jwt: widget.args.session.accessToken);
    if (!mounted) return;
    switch (result) {
      case BootstrapSuccess():
        setState(() => _bootstrapResult = result);
      case BootstrapError():
        await ErrorTrackingService.captureException(
          Exception(result.error),
          context: 'ProvisionPage._loadBootstrap',
        );
    }
  }

  Widget _buildOrgContextCard(BootstrapSuccess bootstrap) {
    final org = bootstrap.activeOrg;
    final usage = bootstrap.usageSnapshot;
    final entitlements = bootstrap.entitlements;
    final orgName = SecurityUtils.sanitizeUserInput(org.name);
    final planKey = SecurityUtils.sanitizeUserInput(org.planKey);
    return Container(
      padding: const EdgeInsets.all(AppSpacing.md),
      decoration: AppDecorations.card(borderColor: AppColors.gray700),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Expanded(
                child: Text(
                  orgName,
                  style: AppTypography.bodySM.copyWith(
                    color: AppColors.textPrimary,
                    fontWeight: FontWeight.w600,
                  ),
                ),
              ),
              Container(
                padding: const EdgeInsets.symmetric(
                  horizontal: AppSpacing.sm,
                  vertical: AppSpacing.xs,
                ),
                decoration: BoxDecoration(
                  color: AppColors.gray700,
                  borderRadius: BorderRadius.circular(AppSpacing.radiusSM),
                ),
                child: Text(
                  planKey,
                  style: AppTypography.bodySM.copyWith(
                    color: AppColors.gray300,
                  ),
                ),
              ),
            ],
          ),
          if (entitlements.monthlyUnits > 0) ...[
            const SizedBox(height: AppSpacing.sm),
            Text(
              '${usage.monthToDateUnits} / ${entitlements.monthlyUnits} units this month',
              style: AppTypography.bodySM.copyWith(color: AppColors.gray300),
            ),
          ],
        ],
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final isMobile = MediaQuery.of(context).size.width < 768;
    final signup = widget.args.signup;

    return Scaffold(
      backgroundColor: AppColors.backgroundPrimary,
      appBar: AppBar(
        backgroundColor: Colors.transparent,
        elevation: 0,
        leading: widget.onBack != null
            ? IconButton(
                icon: const Icon(Icons.arrow_back),
                onPressed: widget.onBack,
              )
            : null,
      ),
      body: GradientBackground(
        // Centred while it fits; scrolls once the key and org card make it taller
        // than the window.
        child: Center(
          child: SingleChildScrollView(
            child: ResponsiveContainer(
              maxWidth: 500,
              additionalPadding: EdgeInsets.all(isMobile ? AppSpacing.lg : AppSpacing.xl),
              child: Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  // Title
                  Text(
                    'Provision API Key',
                    style: AppTypography.headingLG.copyWith(
                      color: AppColors.textPrimary,
                    ),
                  ),
                  const SizedBox(height: AppSpacing.sm),

                  // Subtitle
                  Text(
                    'Get your API key to start using Integrity',
                    style: AppTypography.bodyMD.copyWith(
                      color: AppColors.gray300,
                    ),
                  ),
                  const SizedBox(height: AppSpacing.lg),

                  // Email badge
                  Container(
                    padding: const EdgeInsets.symmetric(
                      horizontal: AppSpacing.md,
                      vertical: AppSpacing.sm,
                    ),
                    decoration: AppDecorations.card(borderColor: AppColors.gray700),
                    child: Row(
                      children: [
                        const Icon(
                          Icons.check_circle,
                          color: AppColors.success,
                          size: 16,
                        ),
                        const SizedBox(width: AppSpacing.sm),
                        Text(
                          SecurityUtils.sanitizeUserInput(widget.args.session.email),
                          style: AppTypography.bodySM.copyWith(
                            color: AppColors.textPrimary,
                          ),
                        ),
                      ],
                    ),
                  ),
                  const SizedBox(height: AppSpacing.lg),

                  // Error message
                  if (_errorMessage != null)
                    Alert.error(message: _errorMessage!),

                  // API Key display
                  if (_apiKey != null) ...[
                    CopyableCodeField(
                      label: 'Your API Key',
                      code: _apiKey!,
                    ),
                    if (_bootstrapResult != null) ...[
                      const SizedBox(height: AppSpacing.md),
                      _buildOrgContextCard(_bootstrapResult!),
                    ],
                    const SizedBox(height: AppSpacing.lg),
                    if (signup != null && signup.isPaidTier)
                      GradientButton(
                        onPressed: () => _goToCheckout(signup),
                        text: 'Continue to Checkout',
                      )
                    else
                      GradientButton(
                        onPressed: _goToDashboard,
                        text: 'Go to Dashboard',
                      ),
                  ] else ...[
                    // Provision button
                    GradientButton(
                      onPressed: _isLoading ? null : _provisionApiKey,
                      isLoading: _isLoading,
                      text: 'Generate API Key',
                    ),
                  ],
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}
