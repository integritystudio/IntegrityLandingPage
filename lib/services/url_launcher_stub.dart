/// No-op stub for URL launching on non-web platforms.
library;

import 'package:flutter/foundation.dart';

/// Redirect the browser to [url]. No-op on non-web platforms; logs in debug
/// builds only, so a release build never prints.
void launchUrl(String url) {
  if (kDebugMode) {
    debugPrint('[url_launcher_stub] launchUrl called: $url');
  }
}
