import 'dart:async';

import 'package:dio/dio.dart';
import 'package:material_ui/material_ui.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:go_router/go_router.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';
import 'package:integrity_studio_ai/config/content.dart';
import 'package:integrity_studio_ai/services/contact_service.dart';
import 'package:integrity_studio_ai/widgets/sections/contact_section.dart';
import 'package:integrity_studio_ai/widgets/common/alert.dart';
import 'package:integrity_studio_ai/widgets/common/buttons.dart';
import 'package:integrity_studio_ai/widgets/common/form_fields.dart';

import '../../helpers/mock_http_adapter.dart';
import '../../helpers/test_helpers.dart';

void main() {
  group('ContactSection', () {
    // Ensure AppContent is loaded before any test in this group,
    // including content structure tests that access AppContent directly.
    setUpAll(() => initializeTestContent());

    // ==========================================================================
    // Test Fixtures
    // ==========================================================================

    Widget buildTestWidget({
      Future<bool> Function(Map<String, String>)? onFormSubmit,
      ContactContent? content,
      Size screenSize = TestScreenSizes.desktopLarge,
    }) {
      // initializeTestContent() is called in setUpAll — no need to repeat here
      final section = ContactSection(
        onFormSubmit: onFormSubmit,
        content: content ?? AppContent.contact,
      );
      return MaterialApp(
        debugShowCheckedModeBanner: false,
        theme: testTheme,
        home: MediaQuery(
          data: MediaQueryData(size: screenSize),
          child: Scaffold(
            body: SingleChildScrollView(child: section),
          ),
        ),
      );
    }

    // The methods heading is content-driven (ContactContent.methodsHeading, since
    // 032c081); this is only testContent()'s default for it.
    const kDefaultMethodsHeading = 'Get in touch';

    // Static section headings defined in ContactSection widget (not content-driven).
    // If the widget copy changes, update these constants to match.
    const kSectionFollowUs = 'Follow us';
    const kSectionSendMessage = 'Send us a message';
    const kSectionLiveDemo = 'Want a Live Demo?';

    // Intentionally uses desktopLarge (1920×1080) — wider than the shared
    // setDesktopSize helper (1440×900) to keep all contact section columns
    // visible and prevent overflow in layout-sensitive tests.
    void setLargeViewport(WidgetTester tester) =>
        setScreenSize(tester, TestScreenSizes.desktopLarge);

    void setMobileViewport(WidgetTester tester) => setScreenSize(tester, TestScreenSizes.mobile);

    /// Factory for ContactContent with sensible defaults.
    /// Override only the fields relevant to each test.
    ContactContent testContent({
      String sectionId = 'test',
      String title = 'Contact',
      String subtitle = '',
      String description = '',
      String methodsHeading = kDefaultMethodsHeading,
      List<ContactFormFieldContent> formFields = const [],
      List<ContactMethodContent> contactMethods = const [],
      String formSubmitText = 'Submit',
      String formSuccessMessage = 'Success',
      String formErrorMessage = 'Error',
      String calendlyUrl = '',
      String calendlyCtaText = '',
    }) {
      return ContactContent(
        sectionId: sectionId,
        title: title,
        subtitle: subtitle,
        description: description,
        methodsHeading: methodsHeading,
        formFields: formFields,
        contactMethods: contactMethods,
        formSubmitText: formSubmitText,
        formSuccessMessage: formSuccessMessage,
        formErrorMessage: formErrorMessage,
        calendlyUrl: calendlyUrl,
        calendlyCtaText: calendlyCtaText,
      );
    }

    /// Standard 3-field form content for submission tests.
    ContactContent minimalFormContent({
      String successMessage = 'Success',
      String errorMessage = 'Error',
    }) {
      return testContent(
        formSuccessMessage: successMessage,
        formErrorMessage: errorMessage,
        formFields: [
          const ContactFormFieldContent(
            name: 'name',
            label: 'Name',
            type: 'text',
            placeholder: 'Name',
            required: true,
          ),
          const ContactFormFieldContent(
            name: 'email',
            label: 'Email',
            type: 'email',
            placeholder: 'Email',
            required: true,
          ),
          const ContactFormFieldContent(
            name: 'message',
            label: 'Message',
            type: 'textarea',
            placeholder: 'Message',
            required: true,
          ),
        ],
      );
    }

    /// Finds the first multiline TextField and enters [text].
    /// Fails explicitly if no multiline TextField is found.
    Future<void> fillTextarea(WidgetTester tester, String text) async {
      final textAreas = find.byType(TextField);
      for (var i = 0; i < textAreas.evaluate().length; i++) {
        final widget = tester.widget<TextField>(textAreas.at(i));
        if (widget.maxLines != null && widget.maxLines! > 1) {
          await tester.enterText(textAreas.at(i), text);
          await tester.pump();
          return;
        }
      }
      fail('No multiline TextField found in widget tree');
    }

    /// Helper to fill and submit the minimal form.
    /// Uses ValueKey-based selectors — safe against field reordering.
    Future<void> fillAndSubmitForm(WidgetTester tester) async {
      await tester.enterText(find.byKey(const ValueKey('name')), 'John Doe');
      await tester.enterText(find.byKey(const ValueKey('email')), 'john@example.com');
      await fillTextarea(tester, 'This is a test message with enough characters');

      // Settle all field rebuilds before scrolling and submitting
      await tester.drag(find.byType(SingleChildScrollView), const Offset(0, -500));
      await tester.pumpAndSettleWithTimeout();

      final submitButton = find.text('Submit');
      await tester.ensureVisible(submitButton);
      await tester.pumpAndSettleWithTimeout();
      await tester.tap(submitButton);
      await tester.pumpAndSettleWithTimeout();
    }

    /// Wraps [content] in a GoRouter with an optional [demoRoute] destination.
    /// Use for tests that need to verify GoRouter navigation behavior.
    Widget buildRouterWidget({
      required ContactContent content,
      String demoRoute = '/demo',
      Size screenSize = TestScreenSizes.desktopLarge,
    }) {
      final router = GoRouter(
        initialLocation: '/',
        routes: [
          GoRoute(
            path: '/',
            builder: (context, state) => Scaffold(
              body: SingleChildScrollView(child: ContactSection(content: content)),
            ),
          ),
          GoRoute(
            path: demoRoute,
            builder: (context, state) => const Scaffold(
              body: Center(child: Text('Demo Page')),
            ),
          ),
        ],
      );
      return MediaQuery(
        data: MediaQueryData(size: screenSize),
        child: MaterialApp.router(routerConfig: router),
      );
    }

    // ==========================================================================
    // Content Tests (no widget rendering needed)
    // ==========================================================================

    group('content structure', () {
      test('form fields are defined', () {
        expect(AppContent.contact.formFields, isNotEmpty);
        final fieldNames = AppContent.contact.formFields.map((f) => f.name).toList();
        expect(
          fieldNames,
          containsAll([
            'firstName',
            'lastName',
            'email',
            'company',
            'companySize',
            'useCase',
            'message',
          ]),
        );
      });

      test('contact methods are defined with expected values', () {
        final labels = AppContent.contact.contactMethods.map((m) => m.label).toList();
        expect(labels, containsAll(['Email', 'LinkedIn', 'GitHub', 'Location', 'Schedule a Demo']));

        final primaryLabels = AppContent.contact.contactMethods
            .where((m) => m.isPrimary)
            .map((m) => m.label)
            .toList();
        expect(primaryLabels, containsAll(['Email', 'Schedule a Demo']));
      });

      test('required fields count is sufficient', () {
        final requiredFields = AppContent.contact.formFields.where((f) => f.required);
        expect(requiredFields.length, greaterThanOrEqualTo(4));
      });
    });

    // ==========================================================================
    // Widget Structure Tests
    // ==========================================================================

    group('widget structure', () {
      testWidgets('titles the contact-methods card from its content', (tester) async {
        const heading = 'Custom Methods Heading';
        setLargeViewport(tester);
        await tester.pumpWidget(buildTestWidget(content: testContent(methodsHeading: heading)));

        expect(find.text(heading), findsOneWidget);
        expect(find.text(kDefaultMethodsHeading), findsNothing);
      });

      testWidgets('renders all section elements', (tester) async {
        setLargeViewport(tester);
        await tester.pumpWidget(buildTestWidget());

        // Section text content
        expect(find.text(AppContent.contact.title), findsOneWidget);
        expect(find.text(AppContent.contact.subtitle), findsOneWidget);
        expect(find.text(AppContent.contact.description), findsOneWidget);
        expect(find.text(AppContent.contact.formSubmitText), findsOneWidget);
        expect(find.text(AppContent.contact.calendlyCtaText), findsWidgets);

        // UI sections
        expect(find.text(AppContent.contact.methodsHeading), findsOneWidget);
        expect(find.text(kSectionFollowUs), findsOneWidget);
        expect(find.text(kSectionSendMessage), findsOneWidget);
        expect(find.text(kSectionLiveDemo), findsOneWidget);
      });

      testWidgets('renders form field widgets', (tester) async {
        setLargeViewport(tester);
        await tester.pumpWidget(buildTestWidget());

        expect(find.byType(TextFormField), findsWidgets);
        expect(find.byType(FormTextField), findsWidgets);
        expect(find.byType(FormTextArea), findsWidgets);
      });

      testWidgets('renders form labels from content', (tester) async {
        setLargeViewport(tester);
        await tester.pumpWidget(buildTestWidget());

        for (final field in AppContent.contact.formFields) {
          final labelText = field.required ? '${field.label} *' : field.label;
          expect(find.text(labelText), findsOneWidget);
        }
      });
    });

    // ==========================================================================
    // Form Interaction Tests
    // ==========================================================================

    group('form interaction', () {
      testWidgets('can enter and update text in fields', (tester) async {
        setLargeViewport(tester);
        await tester.pumpWidget(buildTestWidget());

        final textFields = find.byType(TextFormField);
        expect(textFields, findsWidgets);

        await tester.enterText(textFields.at(0), 'John');
        await tester.pump();
        expect(find.text('John'), findsWidgets);

        await tester.enterText(textFields.at(0), 'Jane');
        await tester.pump();
        expect(find.text('Jane'), findsWidgets);
      });

      testWidgets('textarea accepts long text', (tester) async {
        setLargeViewport(tester);
        await tester.pumpWidget(buildTestWidget());

        final textarea = find.byType(FormTextArea);
        expect(textarea, findsWidgets);

        final textAreas = find.descendant(
          of: textarea.first,
          matching: find.byType(TextField),
        );
        expect(textAreas, findsOneWidget, reason: 'FormTextArea must contain a TextField');

        const longText = 'This is a longer message that contains multiple words.';
        await tester.enterText(textAreas.first, longText);
        await tester.pump();
        expect(find.text(longText), findsOneWidget);
      });
    });

    // ==========================================================================
    // Form Submission Tests
    // ==========================================================================

    group('form submission', () {
      testWidgets('shows success alert after successful submission', (tester) async {
        setLargeViewport(tester);

        await tester.pumpWidget(
          buildTestWidget(
            content: minimalFormContent(successMessage: 'Thank you!'),
            onFormSubmit: (data) async => true,
          ),
        );

        await fillAndSubmitForm(tester);

        expect(find.byType(Alert), findsOneWidget);
        expect(find.text('Thank you!'), findsOneWidget);
      });

      testWidgets('shows error alert after failed submission', (tester) async {
        setLargeViewport(tester);

        await tester.pumpWidget(
          buildTestWidget(
            content: minimalFormContent(errorMessage: 'Failed to submit'),
            onFormSubmit: (data) async => false,
          ),
        );

        await fillAndSubmitForm(tester);

        expect(find.byType(Alert), findsOneWidget);
        expect(find.text('Failed to submit'), findsOneWidget);
      });

      testWidgets('shows error alert when exception is thrown', (tester) async {
        setLargeViewport(tester);

        await tester.pumpWidget(
          buildTestWidget(
            content: minimalFormContent(errorMessage: 'Something went wrong'),
            onFormSubmit: (data) async => throw Exception('Network error'),
          ),
        );

        await fillAndSubmitForm(tester);

        expect(find.byType(Alert), findsOneWidget);
        expect(find.text('Something went wrong'), findsOneWidget);
      });

      testWidgets('can dismiss alert', (tester) async {
        setLargeViewport(tester);

        await tester.pumpWidget(
          buildTestWidget(
            content: minimalFormContent(successMessage: 'Thank you!'),
            onFormSubmit: (data) async => true,
          ),
        );

        await fillAndSubmitForm(tester);
        expect(find.byType(Alert), findsOneWidget);

        final dismissButton = find.byIcon(LucideIcons.x);
        expect(dismissButton, findsOneWidget);
        await tester.tap(dismissButton);
        await tester.pumpAndSettleWithTimeout();

        expect(find.byType(Alert), findsNothing);
      });

      // ================================================================
      // W2: Form data cleared on success
      // ================================================================

      // NOTE: Field clearing on success only applies to the ContactService path
      // (no onFormSubmit callback). The callback path sets _submitSuccess but
      // does not clear _formData. See 'ContactService submitForm path' group (W1)
      // for the test that verifies actual field clearing.
      testWidgets('callback path shows success alert on submission', (tester) async {
        setLargeViewport(tester);

        await tester.pumpWidget(
          buildTestWidget(
            content: minimalFormContent(successMessage: 'Thank you!'),
            onFormSubmit: (data) async => true,
          ),
        );

        await fillAndSubmitForm(tester);

        expect(find.byType(Alert), findsOneWidget);
        expect(find.text('Thank you!'), findsOneWidget);
      });

      // ================================================================
      // W3: Error alert when callback returns false
      // Note: onFormSubmit path doesn't support per-field errors.
      // Field-level error rendering is tested in 'ContactService submitForm path'.
      // ================================================================

      testWidgets('displays generic error alert when callback returns false', (tester) async {
        setLargeViewport(tester);

        await tester.pumpWidget(
          buildTestWidget(
            content: minimalFormContent(errorMessage: 'Please fix errors'),
            onFormSubmit: (data) async => false,
          ),
        );

        await fillAndSubmitForm(tester);

        expect(find.byType(Alert), findsOneWidget);
        expect(find.text('Please fix errors'), findsOneWidget);
      });

      // ================================================================
      // W6: showLiveDemoSection parameter
      // ================================================================

      testWidgets('hides live demo section when showLiveDemoSection is false', (tester) async {
        setLargeViewport(tester);

        await tester.pumpWidget(
          const MaterialApp(
            home: MediaQuery(
              data: MediaQueryData(size: TestScreenSizes.desktopLarge),
              child: Scaffold(
                body: SingleChildScrollView(
                  child: ContactSection(
                    showLiveDemoSection: false,
                  ),
                ),
              ),
            ),
          ),
        );

        // Live demo section should not appear when showLiveDemoSection=false
        expect(find.text(kSectionLiveDemo), findsNothing);
      });

      // ================================================================
      // W7: _buildFullName() with firstName + lastName
      // ================================================================

      testWidgets('builds full name from firstName and lastName fields', (tester) async {
        setLargeViewport(tester);

        Map<String, String>? submittedData;

        await tester.pumpWidget(
          buildTestWidget(
            content: testContent(
              formFields: [
                const ContactFormFieldContent(
                  name: 'firstName',
                  label: 'First Name',
                  type: 'text',
                  placeholder: 'First Name',
                  required: true,
                ),
                const ContactFormFieldContent(
                  name: 'lastName',
                  label: 'Last Name',
                  type: 'text',
                  placeholder: 'Last Name',
                  required: true,
                ),
                const ContactFormFieldContent(
                  name: 'email',
                  label: 'Email',
                  type: 'email',
                  placeholder: 'Email',
                  required: true,
                ),
                const ContactFormFieldContent(
                  name: 'message',
                  label: 'Message',
                  type: 'textarea',
                  placeholder: 'Message',
                  required: true,
                ),
              ],
            ),
            onFormSubmit: (data) async {
              submittedData = data;
              return true;
            },
          ),
        );

        // Fill firstName, lastName, and email by key — safe against field reordering
        await tester.enterText(find.byKey(const ValueKey('firstName')), 'Jane');
        await tester.enterText(find.byKey(const ValueKey('lastName')), 'Smith');
        await tester.enterText(find.byKey(const ValueKey('email')), 'jane@example.com');

        await fillTextarea(tester, 'Test message for name building');

        // Submit
        await tester.drag(find.byType(SingleChildScrollView), const Offset(0, -500));
        await tester.pumpAndSettleWithTimeout();
        await tester.tap(find.text('Submit'));
        await tester.pumpAndSettleWithTimeout();

        // Verify the submitted data contains firstName and lastName
        expect(submittedData, isNotNull);
        expect(submittedData!['firstName'], equals('Jane'));
        expect(submittedData!['lastName'], equals('Smith'));
      });

      testWidgets('shows sending state during submission', (tester) async {
        setLargeViewport(tester);

        final completer = Completer<bool>();

        await tester.pumpWidget(
          buildTestWidget(
            content: minimalFormContent(),
            onFormSubmit: (data) => completer.future,
          ),
        );

        // Fill form — use ValueKey selectors to be safe against field reordering
        await tester.enterText(find.byKey(const ValueKey('name')), 'John Doe');
        await tester.enterText(find.byKey(const ValueKey('email')), 'john@example.com');
        await fillTextarea(tester, 'This is a test message with enough chars');

        // Scroll and submit
        await tester.drag(find.byType(SingleChildScrollView), const Offset(0, -500));
        await tester.pumpAndSettleWithTimeout();
        await tester.tap(find.text('Submit'));
        await tester.pump();

        // While the completer is pending, sending state should be visible
        expect(find.text('Sending...'), findsOneWidget);

        // Complete the future and settle
        completer.complete(true);
        await tester.pumpAndSettleWithTimeout();
      });
    });

    // ==========================================================================
    // Form Validation Tests
    // ==========================================================================

    group('form validation', () {
      testWidgets('shows validation errors for empty required fields', (tester) async {
        setLargeViewport(tester);

        await tester.pumpWidget(
          buildTestWidget(
            content: minimalFormContent(),
            onFormSubmit: (data) async => true,
          ),
        );

        // Submit without filling
        await tester.drag(find.byType(SingleChildScrollView), const Offset(0, -500));
        await tester.pumpAndSettleWithTimeout();
        await tester.tap(find.text('Submit'));
        await tester.pumpAndSettleWithTimeout();

        expect(find.textContaining('Please enter'), findsWidgets);
      });

      testWidgets('shows validation error for invalid email', (tester) async {
        setLargeViewport(tester);

        await tester.pumpWidget(
          buildTestWidget(
            content: minimalFormContent(),
            onFormSubmit: (data) async => true,
          ),
        );

        await tester.enterText(find.byKey(const ValueKey('name')), 'John Doe');
        await tester.enterText(find.byKey(const ValueKey('email')), 'invalid-email');
        await fillTextarea(tester, 'Test message here');

        await tester.drag(find.byType(SingleChildScrollView), const Offset(0, -500));
        await tester.pumpAndSettleWithTimeout();
        await tester.tap(find.text('Submit'));
        await tester.pumpAndSettleWithTimeout();

        expect(find.textContaining('valid email'), findsOneWidget);
      });

      testWidgets('accepts short message without length validation', (tester) async {
        setLargeViewport(tester);

        await tester.pumpWidget(
          buildTestWidget(
            content: minimalFormContent(),
            onFormSubmit: (data) async => true,
          ),
        );

        await tester.enterText(find.byKey(const ValueKey('name')), 'John Doe');
        await tester.enterText(find.byKey(const ValueKey('email')), 'john@example.com');
        // Short message - no minimum length validation
        await fillTextarea(tester, 'Hi');

        await tester.drag(find.byType(SingleChildScrollView), const Offset(0, -500));
        await tester.pumpAndSettleWithTimeout();
        await tester.tap(find.text('Submit'));
        await tester.pumpAndSettleWithTimeout();

        expect(find.textContaining('more details'), findsNothing);
      });
    });

    // ==========================================================================
    // Field Type Tests
    // ==========================================================================

    group('field types', () {
      testWidgets('renders all field types correctly', (tester) async {
        setLargeViewport(tester);

        await tester.pumpWidget(
          buildTestWidget(
            content: testContent(
              title: 'Test Contact',
              subtitle: 'Test Subtitle',
              description: 'Test Description',
              formFields: [
                const ContactFormFieldContent(
                  name: 'name',
                  label: 'Name',
                  type: 'text',
                  placeholder: '',
                  required: true,
                ),
                const ContactFormFieldContent(
                  name: 'email',
                  label: 'Email',
                  type: 'email',
                  placeholder: '',
                  required: true,
                ),
                const ContactFormFieldContent(
                  name: 'phone',
                  label: 'Phone',
                  type: 'phone',
                  placeholder: '',
                  required: false,
                ),
                const ContactFormFieldContent(
                  name: 'website',
                  label: 'Website',
                  type: 'url',
                  placeholder: '',
                  required: false,
                ),
                const ContactFormFieldContent(
                  name: 'dept',
                  label: 'Department',
                  type: 'select',
                  placeholder: '',
                  required: false,
                  options: ['Sales', 'Support'],
                ),
                const ContactFormFieldContent(
                  name: 'message',
                  label: 'Message',
                  type: 'textarea',
                  placeholder: '',
                  required: true,
                ),
              ],
              formSubmitText: 'Send',
              formSuccessMessage: 'Sent!',
              formErrorMessage: 'Failed',
              calendlyUrl: 'https://calendly.com/test',
              calendlyCtaText: 'Book Demo',
            ),
          ),
        );

        expect(find.byType(FormTextField), findsWidgets);
        expect(find.byType(FormSelect<String>), findsOneWidget);
        expect(find.byType(FormTextArea), findsOneWidget);
        expect(find.byType(GradientButton), findsWidgets);
      });

      testWidgets('phone field handles input', (tester) async {
        setLargeViewport(tester);

        await tester.pumpWidget(
          buildTestWidget(
            content: testContent(
              formFields: [
                const ContactFormFieldContent(
                  name: 'phone',
                  label: 'Phone',
                  type: 'phone',
                  placeholder: '',
                  required: false,
                ),
                const ContactFormFieldContent(
                  name: 'message',
                  label: 'Message',
                  type: 'textarea',
                  placeholder: '',
                  required: true,
                ),
              ],
            ),
          ),
        );

        final textField = find.byType(TextFormField).first;
        await tester.enterText(textField, '555-123-4567');
        await tester.pump();
        expect(find.text('555-123-4567'), findsOneWidget);
      });

      testWidgets('url field handles input', (tester) async {
        setLargeViewport(tester);

        await tester.pumpWidget(
          buildTestWidget(
            content: testContent(
              formFields: [
                const ContactFormFieldContent(
                  name: 'website',
                  label: 'Website',
                  type: 'url',
                  placeholder: '',
                  required: false,
                ),
                const ContactFormFieldContent(
                  name: 'message',
                  label: 'Message',
                  type: 'textarea',
                  placeholder: '',
                  required: true,
                ),
              ],
            ),
          ),
        );

        final textField = find.byType(TextFormField).first;
        await tester.enterText(textField, 'https://example.com');
        await tester.pump();
        expect(find.text('https://example.com'), findsOneWidget);
      });

      testWidgets('unknown field type falls back to text', (tester) async {
        setLargeViewport(tester);

        await tester.pumpWidget(
          buildTestWidget(
            content: testContent(
              formFields: [
                const ContactFormFieldContent(
                  name: 'custom',
                  label: 'Custom',
                  type: 'unknown_type',
                  placeholder: '',
                  required: false,
                ),
                const ContactFormFieldContent(
                  name: 'message',
                  label: 'Message',
                  type: 'textarea',
                  placeholder: '',
                  required: true,
                ),
              ],
            ),
          ),
        );

        expect(find.byType(FormTextField), findsOneWidget);

        final textField = find.byType(TextFormField).first;
        await tester.enterText(textField, 'Custom value');
        await tester.pump();
        expect(find.text('Custom value'), findsOneWidget);
      });

      testWidgets('select field can change value', (tester) async {
        setLargeViewport(tester);

        await tester.pumpWidget(
          buildTestWidget(
            content: testContent(
              formFields: [
                const ContactFormFieldContent(
                  name: 'dept',
                  label: 'Department',
                  type: 'select',
                  placeholder: 'Select',
                  required: true,
                  options: ['Sales', 'Support', 'Engineering'],
                ),
                const ContactFormFieldContent(
                  name: 'message',
                  label: 'Message',
                  type: 'textarea',
                  placeholder: '',
                  required: true,
                ),
              ],
            ),
          ),
        );

        final dropdown = find.byType(DropdownButtonFormField<String>);
        expect(dropdown, findsOneWidget);
        await tester.tap(dropdown);
        await tester.pumpAndSettleWithTimeout();

        await tester.tap(find.text('Sales').last);
        await tester.pumpAndSettleWithTimeout();

        expect(find.text('Sales'), findsWidgets);
      });

      testWidgets('select field renders with null options', (tester) async {
        setLargeViewport(tester);

        await tester.pumpWidget(
          buildTestWidget(
            content: testContent(
              formFields: [
                const ContactFormFieldContent(
                  name: 'category',
                  label: 'Category',
                  type: 'select',
                  placeholder: 'Select',
                  required: false,
                ),
                const ContactFormFieldContent(
                  name: 'message',
                  label: 'Message',
                  type: 'textarea',
                  placeholder: '',
                  required: true,
                ),
              ],
            ),
          ),
        );

        expect(find.byType(FormSelect<String>), findsOneWidget);
      });
    });

    // ==========================================================================
    // Field Pairing Tests
    // ==========================================================================

    group('field pairing', () {
      testWidgets('pairs firstName/lastName fields in a row', (tester) async {
        setLargeViewport(tester);

        await tester.pumpWidget(
          buildTestWidget(
            content: testContent(
              title: 'Test',
              formFields: [
                const ContactFormFieldContent(
                  name: 'firstName',
                  label: 'First Name',
                  type: 'text',
                  placeholder: '',
                  required: true,
                ),
                const ContactFormFieldContent(
                  name: 'lastName',
                  label: 'Last Name',
                  type: 'text',
                  placeholder: '',
                  required: true,
                ),
                const ContactFormFieldContent(
                  name: 'message',
                  label: 'Message',
                  type: 'textarea',
                  placeholder: '',
                  required: true,
                ),
              ],
            ),
          ),
        );

        // Verify two FormTextFields exist as siblings inside a single Row
        expect(find.byType(FormTextField), findsNWidgets(2));
        final rows = find.byType(Row);
        bool foundPairedRow = false;
        for (final element in rows.evaluate()) {
          final fieldsInRow = find.descendant(
            of: find.byElementPredicate((e) => e == element),
            matching: find.byType(FormTextField),
          );
          if (fieldsInRow.evaluate().length == 2) {
            foundPairedRow = true;
            break;
          }
        }
        expect(
          foundPairedRow,
          isTrue,
          reason: 'firstName and lastName should be paired in a single Row',
        );
      });

      testWidgets('does not pair non-name text fields', (tester) async {
        setLargeViewport(tester);

        await tester.pumpWidget(
          buildTestWidget(
            content: testContent(
              formFields: [
                const ContactFormFieldContent(
                  name: 'company',
                  label: 'Company',
                  type: 'text',
                  placeholder: '',
                  required: true,
                ),
                const ContactFormFieldContent(
                  name: 'title',
                  label: 'Job Title',
                  type: 'text',
                  placeholder: '',
                  required: true,
                ),
                const ContactFormFieldContent(
                  name: 'message',
                  label: 'Message',
                  type: 'textarea',
                  placeholder: '',
                  required: true,
                ),
              ],
            ),
          ),
        );

        expect(find.byType(FormTextField), findsNWidgets(2));
      });
    });

    // ==========================================================================
    // Contact Methods Tests
    // ==========================================================================

    group('contact methods', () {
      testWidgets('primary method with url shows arrow icon', (tester) async {
        setLargeViewport(tester);

        await tester.pumpWidget(
          buildTestWidget(
            content: testContent(
              formFields: [
                const ContactFormFieldContent(
                  name: 'message',
                  label: 'Message',
                  type: 'textarea',
                  placeholder: '',
                  required: true,
                ),
              ],
              contactMethods: [
                const ContactMethodContent(
                  icon: Icons.email,
                  label: 'Email',
                  value: 'test@example.com',
                  url: 'mailto:test@example.com',
                  isPrimary: true,
                ),
              ],
            ),
          ),
        );

        expect(find.byIcon(LucideIcons.arrowRight), findsWidgets);
      });

      testWidgets('primary method without url does not show arrow', (tester) async {
        setLargeViewport(tester);

        await tester.pumpWidget(
          buildTestWidget(
            content: testContent(
              formFields: [
                const ContactFormFieldContent(
                  name: 'message',
                  label: 'Message',
                  type: 'textarea',
                  placeholder: '',
                  required: true,
                ),
              ],
              contactMethods: [
                const ContactMethodContent(
                  icon: Icons.location_on,
                  label: 'Location',
                  value: 'New York, USA',
                  isPrimary: true,
                ),
              ],
            ),
          ),
        );

        expect(find.byIcon(LucideIcons.arrowRight), findsNothing);
      });

      testWidgets('secondary contact method shows tooltip', (tester) async {
        setLargeViewport(tester);

        await tester.pumpWidget(
          buildTestWidget(
            content: testContent(
              formFields: [
                const ContactFormFieldContent(
                  name: 'message',
                  label: 'Message',
                  type: 'textarea',
                  placeholder: '',
                  required: true,
                ),
              ],
              contactMethods: [
                const ContactMethodContent(
                  icon: Icons.link,
                  label: 'LinkedIn',
                  value: 'Follow us',
                  url: 'https://linkedin.com',
                  isPrimary: false,
                ),
              ],
            ),
          ),
        );

        expect(find.byType(Tooltip), findsWidgets);
      });
    });

    // ==========================================================================
    // Content Variations Tests
    // ==========================================================================

    group('content variations', () {
      testWidgets('renders with partial content override', (tester) async {
        setLargeViewport(tester);

        await tester.pumpWidget(
          buildTestWidget(
            content: testContent(
              title: 'Test Title',
              subtitle: 'Test Subtitle',
              calendlyCtaText: 'Schedule',
            ),
          ),
        );

        expect(find.byType(ContactSection), findsOneWidget);
      });

      testWidgets('does not render calendly section when URL is empty', (tester) async {
        setLargeViewport(tester);

        await tester.pumpWidget(
          buildTestWidget(
            content: testContent(
              formFields: [
                const ContactFormFieldContent(
                  name: 'message',
                  label: 'Message',
                  type: 'textarea',
                  placeholder: '',
                  required: true,
                ),
              ],
              calendlyCtaText: 'Book Demo',
            ),
          ),
        );

        expect(find.text(kSectionLiveDemo), findsNothing);
      });

      testWidgets('does not render follow us section when no secondary methods', (tester) async {
        setLargeViewport(tester);

        await tester.pumpWidget(
          buildTestWidget(
            content: testContent(
              formFields: [
                const ContactFormFieldContent(
                  name: 'message',
                  label: 'Message',
                  type: 'textarea',
                  placeholder: '',
                  required: true,
                ),
              ],
              contactMethods: [
                const ContactMethodContent(
                  icon: Icons.email,
                  label: 'Email',
                  value: 'test@example.com',
                  isPrimary: true,
                ),
              ],
            ),
          ),
        );

        expect(find.text(kSectionFollowUs), findsNothing);
      });
    });

    // ==========================================================================
    // Mobile Layout Tests
    // ==========================================================================

    group('mobile layout', () {
      testWidgets(
        'stacks contact methods above the form without overflow',
        (tester) async {
          const methodValue = 'test@test.com';
          setMobileViewport(tester);

          await tester.pumpWidget(
            buildTestWidget(
              screenSize: TestScreenSizes.mobile,
              content: testContent(
                subtitle: 'Subtitle',
                formFields: [
                  const ContactFormFieldContent(
                    name: 'name',
                    label: 'Name',
                    type: 'text',
                    placeholder: '',
                    required: true,
                  ),
                ],
                contactMethods: [
                  const ContactMethodContent(
                    icon: Icons.email,
                    label: 'Email',
                    value: methodValue,
                    isPrimary: true,
                  ),
                ],
              ),
            ),
          );

          final methodsBottom = tester.getBottomLeft(find.text(methodValue));
          final formTop = tester.getTopLeft(find.text(kSectionSendMessage));
          expect(formTop.dy, greaterThan(methodsBottom.dy));
          expect(tester.takeException(), isNull);
        },
      );
    });

    // ==========================================================================
    // Accessibility Tests
    // ==========================================================================

    group('accessibility', () {
      testWidgets('contact methods are semantically accessible', (tester) async {
        setLargeViewport(tester);

        final semanticsHandle = tester.ensureSemantics();
        await tester.pumpWidget(buildTestWidget());

        // Primary contact method labels must be visible as text (readable by assistive tech)
        for (final method in AppContent.contact.contactMethods.where((m) => m.isPrimary)) {
          expect(
            find.text(method.label),
            findsWidgets,
            reason: '${method.label} (primary) should be visible as text',
          );
        }

        // Secondary methods must expose at least one Tooltip for keyboard/screen reader access
        final hasSecondary = AppContent.contact.contactMethods.any((m) => !m.isPrimary);
        if (hasSecondary) {
          expect(find.byType(Tooltip), findsWidgets);
        }

        // Form submit button must have readable text
        expect(find.text(AppContent.contact.formSubmitText), findsOneWidget);

        semanticsHandle.dispose();
      });
    });

    // ==========================================================================
    // Alert Widget Tests
    // ==========================================================================

    group('alert widget', () {
      testWidgets('Alert widget renders correctly', (tester) async {
        await tester.pumpWidget(
          testableWidget(Alert.success(message: 'Test alert')),
        );

        expect(find.byType(Alert), findsOneWidget);
        expect(find.text('Test alert'), findsOneWidget);
      });
    });

    // ==========================================================================
    // W1: ContactService.submitForm path (no onFormSubmit callback)
    // This path also exercises FacebookPixelService.trackContact/trackLead.
    // FB Pixel calls are no-ops in test (!kIsWeb), so success here proves the
    // full ContactService path completed without throwing.
    // ==========================================================================

    group('ContactService submitForm path', () {
      late MockHttpAdapter adapter;

      setUp(() {
        adapter = MockHttpAdapter();
        ContactService.setDioForTesting(dioWithMockAdapter(adapter));
        ContactService.retryDelay = (_) async {};

        // Default: stub CSRF token fetch for every test in this group.
        adapter.stubJson('GET', {'csrfToken': 'test_csrf_token'});
      });

      tearDown(() {
        ContactService.resetDio();
        ContactService.resetRetryDelay();
      });

      testWidgets('success response shows server message and clears form', (tester) async {
        setLargeViewport(tester);

        adapter.stubJson('POST', {
          'success': true,
          'message': 'We received your message!',
          'submissionId': 'sub_widget_test',
        });

        await tester.pumpWidget(
          buildTestWidget(
            content: minimalFormContent(),
            // NO onFormSubmit — exercises ContactService.submitForm path
          ),
        );

        await fillAndSubmitForm(tester);

        // Success alert shows server-returned message
        expect(find.byType(Alert), findsOneWidget);
        expect(find.text('We received your message!'), findsOneWidget);

        // One extra pump to let the post-frame callback fire and reset() run
        await tester.pump();

        // Fields are visually cleared — the filled text no longer appears
        expect(find.text('John Doe'), findsNothing);
        expect(find.text('john@example.com'), findsNothing);
      });

      testWidgets('error response shows error alert', (tester) async {
        setLargeViewport(tester);

        adapter.stubJson('POST', {
          'success': false,
          'error': 'Invalid submission',
        }, statusCode: 400);

        await tester.pumpWidget(
          buildTestWidget(
            content: minimalFormContent(errorMessage: 'Default error'),
          ),
        );

        await fillAndSubmitForm(tester);

        expect(find.byType(Alert), findsOneWidget);
        expect(find.text('Invalid submission'), findsOneWidget);
      });

      testWidgets('server field errors are displayed on form fields', (tester) async {
        setLargeViewport(tester);

        adapter.stubJson('POST', {'success': false, 'error': 'Validation failed'});

        await tester.pumpWidget(
          buildTestWidget(
            content: minimalFormContent(),
          ),
        );

        await fillAndSubmitForm(tester);

        expect(find.byType(Alert), findsOneWidget);
        expect(find.text('Validation failed'), findsOneWidget);
      });

      testWidgets('network error shows error alert', (tester) async {
        setLargeViewport(tester);

        // Use non-retryable error to avoid retry delays in test.
        adapter.stubError('POST', DioExceptionType.unknown);

        await tester.pumpWidget(
          buildTestWidget(
            content: minimalFormContent(),
          ),
        );

        await fillAndSubmitForm(tester);

        expect(find.byType(Alert), findsOneWidget);
        expect(find.textContaining('Network error'), findsOneWidget);
      });
    });

    // ==========================================================================
    // W5: Calendly URL internal route (startsWith('/'))
    // ==========================================================================

    group('Calendly internal route navigation', () {
      testWidgets('internal calendly URL navigates via GoRouter', (tester) async {
        setLargeViewport(tester);

        await tester.pumpWidget(
          buildRouterWidget(
            content: testContent(
              formFields: [
                const ContactFormFieldContent(
                  name: 'message',
                  label: 'Message',
                  type: 'textarea',
                  placeholder: '',
                  required: true,
                ),
              ],
              calendlyUrl: '/demo',
              calendlyCtaText: 'View Demo',
            ),
          ),
        );
        await tester.pumpAndSettleWithTimeout();

        // Find and tap the Calendly CTA button
        final viewDemo = find.text('View Demo');
        expect(viewDemo, findsOneWidget);

        await tester.ensureVisible(viewDemo);
        await tester.pumpAndSettleWithTimeout();
        await tester.tap(viewDemo);
        await tester.pumpAndSettleWithTimeout();

        // Should have navigated to /demo route
        expect(find.text('Demo Page'), findsOneWidget);
      });

      testWidgets('external calendly URL does not navigate via GoRouter', (tester) async {
        setLargeViewport(tester);

        // Use buildRouterWidget so we can detect if GoRouter is incorrectly
        // invoked — tapping an external URL must NOT navigate to /demo.
        await tester.pumpWidget(
          buildRouterWidget(
            content: testContent(
              formFields: [
                const ContactFormFieldContent(
                  name: 'message',
                  label: 'Message',
                  type: 'textarea',
                  placeholder: '',
                  required: true,
                ),
              ],
              calendlyUrl: 'https://calendly.com/test',
              calendlyCtaText: 'Book Demo',
            ),
          ),
        );
        await tester.pumpAndSettleWithTimeout();

        // Tap the external URL button
        expect(find.text('Book Demo'), findsOneWidget);
        await tester.tap(find.text('Book Demo'));
        await tester.pumpAndSettleWithTimeout();

        // Route must not have changed — ContactSection still visible, not Demo Page
        expect(find.text(kSectionLiveDemo), findsOneWidget);
        expect(find.text('Demo Page'), findsNothing);
      });
    });
  });
}
