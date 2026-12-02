import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:http/http.dart' as http;
import 'package:path_provider/path_provider.dart';
import 'package:share_plus/share_plus.dart';
import 'package:url_launcher/url_launcher.dart';

import '../../data/repositories/auth_repository.dart';
import 'asset_library_models.dart';

/// The shared file actions the library, its menus and the share sheet all use.
///
/// Deliberately free of widgets and of Riverpod: each returns either nothing or
/// a sentence for the caller to show, so the same behaviour cannot drift between
/// the tile menu and the sheet — which is how the web app ended up with three
/// slightly different download paths.

/// Fetches the asset and hands it to the phone's own share sheet.
///
/// Returns `null` when the file itself was shared, or a sentence explaining what
/// happened instead. The fallback is the web app's: when the bytes cannot be
/// fetched, the link is shared, because a link that works beats a button that
/// does not.
Future<String?> shareAssetFile({
  required LibraryAsset asset,
  String? caption,
}) async {
  final String? url = asset.shareableUrl;
  if (url == null) {
    return 'This asset has no public link yet, so there is nothing to share.';
  }

  final String note = (caption ?? asset.caption ?? '').trim();
  try {
    final http.Response res = await http
        .get(Uri.parse(url))
        .timeout(const Duration(seconds: 60));
    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw const NoboFailure(
        NoboFailureKind.server,
        'The file could not be downloaded.',
      );
    }
    final String found = extensionOf(url);
    final String extension = found.isEmpty
        ? (asset.isVideo ? 'mp4' : 'jpg')
        : found;
    final Directory dir = await getTemporaryDirectory();
    final File file = File(
      '${dir.path}/asset-${DateTime.now().millisecondsSinceEpoch}.$extension',
    );
    await file.writeAsBytes(res.bodyBytes);
    await SharePlus.instance.share(
      ShareParams(
        files: <XFile>[XFile(file.path)],
        text: note.isEmpty ? null : note,
        subject: 'Marketing asset',
      ),
    );
    return null;
  } catch (_) {
    await SharePlus.instance.share(
      ShareParams(
        text: note.isEmpty ? url : '$note\n\n$url',
        subject: 'Marketing asset',
      ),
    );
    return 'Shared the link — the file itself could not be fetched.';
  }
}

/// Copies the asset's public URL. Returns the sentence to show.
Future<String> copyAssetLink(LibraryAsset asset) async {
  final String? url = asset.shareableUrl;
  if (url == null) {
    return 'This asset has no public link yet, so there is nothing to copy.';
  }
  await Clipboard.setData(ClipboardData(text: url));
  return 'Asset link copied.';
}

/// Opens the asset — a PDF in the browser, a creative in the media viewer's
/// place if the caller prefers that.
Future<String?> openAssetExternally(LibraryAsset asset) async {
  final String? url = asset.shareableUrl;
  if (url == null) {
    return 'This asset has no public link yet, so there is nothing to open.';
  }
  bool opened = false;
  try {
    opened = await launchUrl(
      Uri.parse(url),
      mode: LaunchMode.externalApplication,
    );
  } catch (_) {
    opened = false;
  }
  return opened ? null : 'No browser on this device could open that link.';
}

/// Opens WhatsApp with the asset's caption and link, for the video path the
/// web page also falls back to (the WhatsApp API cannot take a video file).
Future<String?> shareToWhatsApp({required LibraryAsset asset, String? caption}) async {
  final String? url = asset.shareableUrl;
  if (url == null) {
    return 'This asset has no public link yet, so there is nothing to share.';
  }
  final String note = (caption ?? asset.caption ?? '').trim();
  final String text = note.isEmpty ? url : '$note\n\n$url';
  bool opened = false;
  try {
    opened = await launchUrl(
      Uri.parse('https://wa.me/?text=${Uri.encodeComponent(text)}'),
      mode: LaunchMode.externalApplication,
    );
  } catch (_) {
    opened = false;
  }
  return opened ? null : 'WhatsApp could not be opened on this device.';
}

/// Shows a sentence in a floating snackbar, in the app's own colours.
void showLibraryMessage(BuildContext context, String message) {
  final ScaffoldMessengerState? messenger = ScaffoldMessenger.maybeOf(context);
  if (messenger == null) return;
  messenger.showSnackBar(
    SnackBar(content: Text(message), behavior: SnackBarBehavior.floating),
  );
}
