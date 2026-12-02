/// The AI Ads Manager (`/ads`) was ported to `lib/features/ads/`, where the page,
/// its launch flow, its campaign-leads sheet, its insights sheet, its diagnosis
/// sheet and the Strategist each live in their own file.
///
/// This path is kept as a re-export because `lib/app/router.dart` and the widget
/// tests reference `AdsScreen` from here, and the screen itself is unchanged from
/// their point of view: one `ConsumerStatefulWidget` with a `const` constructor.
library;

export '../ads/ads_screen.dart';
