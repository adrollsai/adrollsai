# Porting contract

Everything in this app is built from the widgets below. A ported screen must use
them — not new colours, not new text styles, not Material defaults. The web app
has one design language; this file is what keeps the native port from becoming a
second one.

Read this before writing a screen. If something genuinely is not here, add it to
`lib/core/ui/` following the same conventions and mention it in the summary.

---

## Rules that the analyzer enforces

`analysis_options.yaml` turns these on, so code that ignores them will not pass
`flutter analyze`:

- `always_declare_return_types` — every function needs an explicit return type.
- `avoid_print` — use `debugPrint`.
- `prefer_final_locals` — local variables are `final`.
- `unawaited_futures` — a fire-and-forget future must be wrapped in
  `unawaited(...)` from `dart:async`.
- `prefer_const_constructors`, `prefer_const_declarations` — const everywhere it
  is possible.
- `use_super_parameters` — `super.key`, not `Key? key : super(key: key)`.
- `sized_box_for_whitespace` — `SizedBox` for gaps, not empty `Container`.
- `avoid_unnecessary_containers` — do not wrap a child in a bare `Container`.

Also: any file that calls `unawaited` needs `import 'dart:async';`.

**Never** write a mojibake sequence (`â€"`, `Â·`). Write the real character:
`—`, `’`, `“`, `”`, `·`, `…`.

---

## Colour — `context.nobo`

```dart
final NoboColors c = context.nobo;
```

| Field | Meaning |
|---|---|
| `canvas` | page background (slate-50) |
| `surface` | card / white |
| `surfaceSunken` | slate-100 wells, chips, inset areas |
| `surfaceRaised` | raised white |
| `border` | slate-200 hairline |
| `borderStrong` | slate-300 |
| `ink` | slate-900 primary text |
| `inkSecondary` | slate-500 |
| `inkTertiary` | slate-400 |
| `inkInverse` | white-on-dark |
| `primary` | blue-600, the single action colour |
| `primaryPressed` | blue-700 |
| `onPrimary` | white |
| `primaryWash` | blue-50 |
| `accent` / `accentWash` | violet — AI / sparkle affordances |
| `positive` / `positiveWash` | emerald |
| `caution` / `cautionWash` | amber |
| `danger` / `dangerWash` | red |
| `credit` / `creditWash` | amber, for credit balances |
| `navy` / `onNavy` | slate-900 dark primary button |
| `info` / `infoWash` | blue pill |
| `hairline` | divider inside a card (slate-100) |
| `skeleton` / `skeletonHighlight` | loading |

Raw brand ramps live in `NoboBrand` (`blue600`, `slate200`, `emerald500`,
`amber500`, `violet600`, `whatsapp`, …) and gradients in `NoboGradients`.

## Spacing — `NoboSpace`

`xxs 2`, `xs 4`, `sm 8`, `md 12`, `base 16`, `lg 20`, `xl 24`, `xxl 32`,
`xxxl 40`, `huge 48`, `giant 64`. Page gutter is `NoboSpace.gutter` (16).
Bottom-of-scroll breathing room is `NoboSpace.giant`.

## Radii — `NoboRadius`

`xs 6`, `sm 10`, `md 12`, `lg 16`, `xl 20`, `xxl 24`, `sheet 24`, `pill 999`.
Shorthands `rXs`, `rSm`, `rMd`, `rLg`, `rXl`, `rXxl`, `rPill`, `rSheetTop`.

## Type — `NoboType`

`display 34/40 w700`, `title 26/32 w700`, `headline 21/27 w600`,
`subtitle 17/24 w600`, `body 15/22 w400`, `bodyStrong 15/22 w600`,
`label 13/18 w600`, `caption 12/16 w400`, `micro 11/14 w600 tracked +0.9`.

Always `.copyWith(color: …)` — the ramp carries no colour.
`NoboType.numeric(base)` gives tabular figures for any number that updates.

The web app only ever renders weights 400/500/600/700; its `font-extrabold`
compiles to 600 and `font-black` to 700. Do not use `w800`/`w900`.

## Motion — `NoboMotion`

`instant 90ms`, `fast 140`, `base 200`, `medium 280`, `slow 400`, `hero 560`.
Curves: `standard`, `decelerate`, `accelerate`, `emphasized`, `ios`.

## Elevation — `NoboElevation`

`none`, `low` (shadow-sm), `medium` (shadow-md), `high` (sheet).
The web app separates surfaces with a 1 px border and almost no shadow. Prefer
`NoboCard`'s default (border, no shadow) over adding elevation.

---

## Layout widgets — `lib/core/ui/surfaces.dart`

```dart
NoboPage({required child, padded = true, background})       // canvas + gutter
NoboCard({required child, padding, onTap, onLongPress,
          radius = 16, color, border = true, elevated = false, clip = true})
NoboSectionHeader({required title, eyebrow, action, onAction, padding})
NoboMetaRow({required label, required value, icon})
NoboDivider({indent = 0, vertical = 16})
```

`NoboCard` with `onTap` gives platform-correct feedback (Android ripple, iOS
dip). Use it instead of a bare `InkWell` + `Container`.

Use `padding: EdgeInsets.zero` on a card whose children are full-width rows
separated by `Divider(height: 1, color: c.hairline)`.

## Controls — `lib/core/ui/controls.dart`

```dart
NoboButton({required label, onPressed, variant = primary, size = medium,
            icon, trailingIcon, loading = false, expand = false})
  NoboButtonVariant: primary | tonal | outline | ghost | danger
  NoboButtonSize:    small | medium | large

NoboIconButton({required icon, onPressed, tooltip, filled = false,
                size = 40, color})

NoboTextField({required controller, hint, label, obscure = false,
               keyboardType, textCapitalization, onSubmitted, onChanged,
               prefixIcon, suffix, maxLines = 1, autofocus = false,
               enabled = true, focusNode, errorText})

NoboSegmented<T>({required segments: List<({T value, String label})>,
                  required selected, required onChanged})

NoboPill({required label, tone = neutral, icon, dense = false})
  NoboPillTone: neutral | brand | positive | caution | danger | credit | accent

NoboBadge({required count, color})
```

## Feedback — `lib/core/ui/feedback.dart`

```dart
NoboEmptyState({required title, required message, icon, actionLabel, onAction,
                compact = false})
NoboErrorState({required error, onRetry})         // takes the Object, maps it
NoboLoading()
NoboInlineError({required message})
NoboProgressBar({required value, height = 4})
NoboSkeleton({width, height, radius})
```

Every screen must handle three states: loading (`NoboLoading` or skeletons),
error (`NoboErrorState` with `onRetry`), and empty (`NoboEmptyState` with an
action). The web app's empty states each explain themselves and offer one action —
copy that tone, do not write "No data found".

## Media — `lib/core/ui/media.dart`

```dart
NoboAvatar({required name, imageUrl, size = 40})
NoboMediaTile({...})     // thumbnail with play glyph + duration chip + skeleton
```

## Navigation — `lib/core/ui/navigation.dart`

```dart
NoboPageHeader({required title, subtitle, actions = [], eyebrow, leading})
NoboCircleAction({required icon, onTap, tooltip, size = 40})
NoboScreen() / NoboBottomNav / noboDestinations / NoboDestination
```

A tab screen starts with `NoboPageHeader(eyebrow: …, title: …, subtitle: …,
actions: [NoboCircleAction(…), …])` inside a `ListView(padding: EdgeInsets.zero)`
wrapped in `RefreshIndicator`. That is the pattern on every web dashboard page.

## Sheets and dialogs — `lib/core/ui/adaptive.dart`

```dart
showNoboSheet<T>({required context, required builder})   // bottom sheet
showNoboConfirm({required context, required title, required message,
                 confirmLabel = 'Confirm', cancelLabel = 'Cancel',
                 destructive = false})                    // returns bool
showNoboActions({...})                                    // action list
NoboSheetHeader({required title, subtitle, onClose})
```

Never call `showModalBottomSheet` / `showDialog` directly — the adaptive helpers
give Material on Android and Cupertino on iOS.

---

## Data

Providers (`lib/core/providers.dart`):

| Provider | Type |
|---|---|
| `accountProvider` | `AsyncValue<NoboProfile?>` |
| `projectsProvider` | `AsyncValue<List<ProjectSeed>>` |
| `assetsProvider` | `AsyncValue<List<AssetSeed>>` |
| `leadsProvider` | `AsyncValue<List<LeadSeed>>` |
| `noticesProvider` | `AsyncValue<List<NoticeSeed>>` |
| `campaignsProvider` | `AsyncValue<List<NoboCampaign>>` |
| `whatsappChatsProvider` | `AsyncValue<List<WhatsAppChat>>` |
| `broadcastsProvider` | `AsyncValue<List<WhatsAppBroadcast>>` |
| `whatsappFlowsProvider` | `AsyncValue<List<WhatsAppFlow>>` |
| `callLogsProvider` | `AsyncValue<List<NoboCallLog>>` |
| `ceoTodayProvider` | `AsyncValue<CeoToday>` |
| `sessionsProvider` | `AsyncValue<List<AgentSession>>` |
| `catalogueItemsProvider` | `AsyncValue<List<CatalogueItem>>` |
| `demoModeProvider` | `bool` |
| `workspaceRepositoryProvider` | repository (`.read` it, do not watch) |
| `noboHttpProvider` | `NoboHttp` for `/api/*` |

Seed shapes (`lib/data/workspace_source.dart`) — these are records, so read the
fields directly:

```dart
ProjectSeed = (id, title, address, cover, price, status, type, description,
               assetCount, taskCount, autoGenerate, onLandingPage)
AssetSeed   = (id, isVideo, preview, playable, title, caption, createdAt,
               projectId, durationSeconds, status)
LeadSeed    = (id, name, phone, stage, source, createdAt, nextFollowup,
               projectId, notes, dnp, lastCallStatus)
NoticeSeed  = (id, kind, title, body, createdAt, read, actionId, sessionId)
```

In **demo mode every list provider returns empty or seeded data and the backend is
not called** — a screen must render its empty state rather than assuming data.

## Routes

`Routes` in `lib/app/router.dart` mirrors the web paths (`/crm`, `/ads`, …). New
screens get a constant there and a `GoRoute` (or a shell branch if it is a tab).

---

## Porting a web page, step by step

1. Read the web page and note: its header copy, its sections in order, every
   control and what it does, and which API/Supabase table each value comes from.
2. Find the equivalent provider or repository method. If none exists, add one to
   `WorkspaceRepository` (PostgREST, always `.eq('user_id', _uid)`) or call the
   existing Next.js route through `NoboHttp`.
3. Build the screen top-down: header → summary cards → filters → list → empty /
   loading / error states.
4. Web modals become `showNoboSheet`; web confirmations become
   `showNoboConfirm`; web toasts become a `SnackBar` (see any existing screen).
5. Long lists paginate or lazily build — never `Column` over an unbounded list.
6. Run `flutter analyze` and fix everything before declaring the file done.

## What "the same as the web app" means here

Same information, same order, same controls, same wording. Not the same pixels:
a 720 px phone gets the web app's phone layout (the web app already has its own
`xs`/`sm` breakpoints where it hides or stacks things — follow those, not the
desktop layout). Where the web app is a two-pane desktop layout, the phone
equivalent is a list + a pushed detail screen, or a drawer.
