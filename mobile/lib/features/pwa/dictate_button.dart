/// Dictation for the composer — the honest native version.
///
/// WHAT THE WEB COMPONENT ACTUALLY DOES
///
/// `components/agent/DictateButton.tsx` records audio in the browser and posts it
/// to the Next.js backend:
///
/// 1. `navigator.mediaDevices.getUserMedia({audio: {channelCount: 1,
///    sampleRate: 16000, echoCancellation, noiseSuppression, autoGainControl}})`
///    — mono 16 kHz with all three DSP stages, falling back to plain `audio: true`.
/// 2. `MediaRecorder` at `audioBitsPerSecond: 24_000`, `audio/webm;codecs=opus`,
///    `start(250)` so chunks stream instead of arriving as one blob. A 12-second
///    note is ~45 KB instead of ~296 KB at the browser default.
/// 3. A voice-activity detector (`AnalyserNode`, RMS > 0.012) ends the take about
///    900 ms after speech stops, or at 60 s.
/// 4. It POSTs **multipart/form-data** with a single part named `audio`
///    (filename `note.webm`) to `/api/agent/transcribe`, and reads
///    `{text, engine, ms}` — or `{text: '', warning}` when it heard nothing.
///    `GET /api/agent/transcribe` is only a connection prewarm.
/// 5. Only if that request throws does it fall back to the browser's
///    `SpeechRecognition` (hardcoded `en-IN`, which is why non-English dictation
///    was mangled — that fallback is not a feature, it is a last resort).
///
/// `VoiceInputButton.tsx` is the older, narrower control: browser
/// `SpeechRecognition` only, `lang = 'en-IN'`, no recording, no backend.
///
/// WHY THIS FILE DOES NOT RECORD
///
/// `pubspec.yaml` has no audio-capture package (no `record`, no `speech_to_text`,
/// no `flutter_sound`) and this port may not add one. Flutter ships no
/// microphone-to-PCM API, and `image_picker`/`video_player` cannot stand in for
/// one. So there is nothing here that could produce the `note.webm` the transcribe
/// route expects, and a button that showed "Listening…" or a level ring would be
/// lying about a microphone that is not open.
///
/// What it does instead is real: the button opens a sheet that says so plainly
/// and hands the user the one dictation path this build genuinely has — the
/// microphone key on their own keyboard — with a field to catch the words and an
/// Insert action that gives the text back to the composer.
///
/// The day `record` (or `speech_to_text`) is allowed into `pubspec.yaml`, the
/// wiring is already here: `NoboHttp.postMultipart` takes `fieldName: 'audio'`,
/// a `.webm`/`.m4a` file path and a content type, and `/api/agent/transcribe`
/// answers `{text, engine, ms}`.
library;

import 'dart:async';

import 'package:flutter/material.dart';

import '../../core/design/nobo_colors.dart';
import '../../core/design/nobo_metrics.dart';
import '../../core/design/nobo_type.dart';
import '../../core/ui/adaptive.dart';
import '../../core/ui/controls.dart';

/// The composer's mic affordance.
///
/// Sized and coloured like the web button: a 44 pt circular target holding a
/// 20 pt mic in `inkTertiary`, dimmed to 40% when [disabled]. It never enters a
/// listening state, because nothing is listening — see the library doc above.
class DictateButton extends StatelessWidget {
  const DictateButton({required this.onText, this.disabled = false, super.key});

  /// Receives the dictated text. Called only when the user confirms text in the
  /// sheet, never speculatively.
  final ValueChanged<String> onText;

  /// Dims the button and makes it inert — the same `disabled={disabled}` branch
  /// the web component takes while a turn is streaming.
  final bool disabled;

  static const String _label = 'Dictate a message';

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;

    return Opacity(
      opacity: disabled ? 0.4 : 1,
      child: Semantics(
        button: true,
        enabled: !disabled,
        label: _label,
        child: NoboIconButton(
          icon: Icons.mic_none_rounded,
          color: c.inkTertiary,
          tooltip: _label,
          onPressed: disabled
              ? null
              : () => unawaited(
                  showVoiceInputSheet(context: context, onText: onText),
                ),
        ),
      ),
    );
  }
}

/// Explains how dictation works on this build, and takes the words.
///
/// No microphone is opened and no audio is sent anywhere. The sheet states that,
/// focuses a field so the user's own keyboard voice key has somewhere to land,
/// and returns the result through [onText] when they tap Insert.
Future<void> showVoiceInputSheet({
  required BuildContext context,
  required ValueChanged<String> onText,
}) async {
  await showNoboSheet<void>(
    context: context,
    builder: (BuildContext ctx) => _VoiceInputSheet(onText: onText),
  );
}

class _VoiceInputSheet extends StatefulWidget {
  const _VoiceInputSheet({required this.onText});

  final ValueChanged<String> onText;

  @override
  State<_VoiceInputSheet> createState() => _VoiceInputSheetState();
}

class _VoiceInputSheetState extends State<_VoiceInputSheet> {
  final TextEditingController _text = TextEditingController();

  @override
  void initState() {
    super.initState();
    _text.addListener(_onChanged);
  }

  @override
  void dispose() {
    _text.removeListener(_onChanged);
    _text.dispose();
    super.dispose();
  }

  void _onChanged() {
    // Drives nothing but the Insert button's enabled state; rebuilding on every
    // keystroke is cheap and keeps the button honest.
    setState(() {});
  }

  void _insert() {
    final String text = _text.text.trim();
    if (text.isEmpty) return;
    Navigator.of(context).pop();
    widget.onText(text);
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final bool hasText = _text.text.trim().isNotEmpty;

    return Padding(
      padding: EdgeInsets.only(bottom: MediaQuery.viewInsetsOf(context).bottom),
      child: SingleChildScrollView(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            NoboSheetHeader(
              title: 'Dictate a message',
              subtitle: 'Use the microphone key on your keyboard.',
              onClose: () => Navigator.of(context).pop(),
            ),
            Padding(
              padding: const EdgeInsets.fromLTRB(
                NoboSpace.gutter,
                0,
                NoboSpace.gutter,
                NoboSpace.lg,
              ),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Text(
                    'This build cannot open the microphone itself. The web app '
                    'records a short Opus clip and sends it to the transcription '
                    'service; here that recorder is not part of the app, and a '
                    'mic that showed a listening ring without recording '
                    'anything would be worse than no mic at all.',
                    style: NoboType.body.copyWith(color: c.inkSecondary),
                  ),
                  const SizedBox(height: NoboSpace.md),
                  Row(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      Icon(
                        Icons.keyboard_alt_outlined,
                        size: 16,
                        color: c.inkTertiary,
                      ),
                      const SizedBox(width: NoboSpace.sm),
                      Expanded(
                        child: Text(
                          'Tap the field below, then the microphone on your '
                          'keyboard — Gboard, SwiftKey and the iOS keyboard all '
                          'have one, and it handles every language the phone '
                          'does. Press Insert and the text goes into your '
                          'message.',
                          style: NoboType.caption.copyWith(
                            color: c.inkTertiary,
                          ),
                        ),
                      ),
                    ],
                  ),
                  const SizedBox(height: NoboSpace.base),
                  NoboTextField(
                    controller: _text,
                    label: 'What you dictated',
                    hint: 'Tap here, then use your keyboard’s microphone…',
                    maxLines: 4,
                    autofocus: true,
                    textCapitalization: TextCapitalization.sentences,
                  ),
                  const SizedBox(height: NoboSpace.base),
                  Row(
                    mainAxisAlignment: MainAxisAlignment.end,
                    children: <Widget>[
                      NoboButton(
                        label: 'Cancel',
                        variant: NoboButtonVariant.ghost,
                        size: NoboButtonSize.small,
                        onPressed: () => Navigator.of(context).pop(),
                      ),
                      const SizedBox(width: NoboSpace.sm),
                      NoboButton(
                        label: 'Insert',
                        icon: Icons.arrow_downward_rounded,
                        size: NoboButtonSize.small,
                        onPressed: hasText ? _insert : null,
                      ),
                    ],
                  ),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}
