import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:http/http.dart' as http;
import 'package:url_launcher/url_launcher.dart';

import '../../core/design/nobo_colors.dart';
import '../../core/design/nobo_metrics.dart';
import '../../core/design/nobo_type.dart';
import '../../core/ui/controls.dart';
import '../../core/ui/surfaces.dart';
import 'ads_models.dart';
import 'ads_widgets.dart';

/// Location targeting — the native form of `components/ads/MapLocationPicker`.
///
/// The web component is a Leaflet canvas: you click it and a pin drops, you drag
/// the pin and it re-geocodes, and a radius circle is drawn around each pin. This
/// app ships no map renderer, and the brief is explicit that no dependency may be
/// added for it, so the same capability is expressed with the tools a phone
/// already has:
///
///  * **search** a place (the web component's own Nominatim search) and it drops
///    a pin at the coordinates the geocoder returns — that is the "drop pin"
///    gesture, performed by naming the place instead of hitting its pixels;
///  * **open the map** for a pin, or for the current search text, in the device's
///    map application via `url_launcher` — the real map, with the platform's own
///    panning and satellite layers, so the owner can check the area;
///  * adjust the **radius** (1–80 km, Meta's own bounds) per pin, exactly as the
///    slider does.
///
/// The result is the same payload the web sends: `DroppedPin`s with a latitude,
/// a longitude, a radius and a label.
class AdsMapPicker extends StatefulWidget {
  const AdsMapPicker({
    required this.pins,
    required this.onPinsChange,
    super.key,
  });

  final List<DroppedPin> pins;
  final ValueChanged<List<DroppedPin>> onPinsChange;

  @override
  State<AdsMapPicker> createState() => _AdsMapPickerState();
}

class _AdsMapPickerState extends State<AdsMapPicker> {
  final TextEditingController _query = TextEditingController();

  List<_Place> _results = const <_Place>[];
  bool _searching = false;
  String? _error;
  String? _selectedPinId;
  int _radius = 15;
  Timer? _debounce;

  /// Nominatim's usage policy asks for a real User-Agent and a low rate, which is
  /// what the web component's browser calls look like from their side too.
  static const Map<String, String> _headers = <String, String>{
    'User-Agent': 'Nobogent-Mobile/2.0 (ads location picker)',
    'Accept': 'application/json',
  };

  @override
  void dispose() {
    _debounce?.cancel();
    _query.dispose();
    super.dispose();
  }

  void _onQueryChanged(String value) {
    _debounce?.cancel();
    if (value.trim().length < 3) {
      setState(() {
        _results = const <_Place>[];
        _error = null;
      });
      return;
    }
    _debounce = Timer(const Duration(milliseconds: 500), () {
      unawaited(_search(value));
    });
  }

  Future<void> _search(String value) async {
    setState(() {
      _searching = true;
      _error = null;
    });
    try {
      final Uri uri = Uri.parse(
        'https://nominatim.openstreetmap.org/search',
      ).replace(
        queryParameters: <String, String>{
          'format': 'json',
          'q': value.trim(),
          'limit': '5',
        },
      );
      final http.Response res = await http
          .get(uri, headers: _headers)
          .timeout(const Duration(seconds: 20));
      if (!mounted) return;
      if (res.statusCode != 200) {
        setState(() {
          _error = 'The place search is unavailable right now.';
          _searching = false;
        });
        return;
      }
      final Object? decoded = jsonDecode(res.body);
      final List<_Place> places = decoded is List
          ? decoded
                .whereType<Map<String, dynamic>>()
                .map(_Place.fromJson)
                .where((_Place p) => p.displayName.isNotEmpty)
                .toList(growable: false)
          : const <_Place>[];
      setState(() {
        _results = places;
        _searching = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = 'The place search could not be reached. Check your connection.';
        _searching = false;
      });
    }
  }

  Future<void> _addPlace(_Place place) async {
    final DroppedPin pin = DroppedPin(
      id: 'pin_${DateTime.now().microsecondsSinceEpoch}',
      latitude: place.latitude,
      longitude: place.longitude,
      radius: _radius,
      name: place.shortName,
      address: place.displayName,
    );
    widget.onPinsChange(<DroppedPin>[...widget.pins, pin]);
    setState(() {
      _selectedPinId = pin.id;
      _results = const <_Place>[];
      _query.clear();
    });
  }

  void _removePin(String id) {
    final List<DroppedPin> next = widget.pins
        .where((DroppedPin p) => p.id != id)
        .toList(growable: false);
    widget.onPinsChange(next);
    setState(() {
      if (_selectedPinId == id) {
        _selectedPinId = next.isEmpty ? null : next.first.id;
      }
    });
  }

  void _setRadius(int value) {
    final int clamped = value.clamp(1, 80);
    setState(() => _radius = clamped);
    final String? id = _selectedPinId;
    if (id == null) return;
    widget.onPinsChange(
      widget.pins
          .map(
            (DroppedPin p) =>
                p.id == id ? p.copyWith(radius: clamped) : p,
          )
          .toList(growable: false),
    );
  }

  /// Opens the device's map application at these coordinates.
  ///
  /// `geo:` is the Android intent the map apps register; iOS and every desktop
  /// fall back to Google Maps' universal URL, which iOS hands to Apple Maps when
  /// it is the registered handler.
  Future<void> _openMap({double? lat, double? lng, String? query}) async {
    final Uri uri;
    if (lat != null && lng != null) {
      uri = Uri.parse('geo:$lat,$lng?q=$lat,$lng');
    } else {
      uri = Uri.parse(
        'https://www.google.com/maps/search/?api=1&query='
        '${Uri.encodeQueryComponent(query ?? '')}',
      );
    }
    final bool opened = await launchUrl(
      uri,
      mode: LaunchMode.externalApplication,
    ).catchError((Object _) => false);
    if (opened) return;
    final Uri fallback = Uri.parse(
      'https://www.google.com/maps/search/?api=1&query=$lat,$lng',
    );
    await launchUrl(fallback, mode: LaunchMode.externalApplication);
  }

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    final String query = _query.text.trim();

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        NoboTextField(
          controller: _query,
          hint: 'Search address, landmark or area to drop a pin…',
          prefixIcon: Icons.search_rounded,
          onChanged: _onQueryChanged,
          onSubmitted: (String v) => unawaited(_search(v)),
          suffix: _searching
              ? const Padding(
                  padding: EdgeInsets.all(12),
                  child: SizedBox(
                    width: 14,
                    height: 14,
                    child: CircularProgressIndicator(strokeWidth: 2),
                  ),
                )
              : (query.isEmpty
                    ? null
                    : NoboIconButton(
                        icon: Icons.close_rounded,
                        size: 30,
                        tooltip: 'Clear',
                        onPressed: () {
                          _query.clear();
                          setState(() {
                            _results = const <_Place>[];
                            _error = null;
                          });
                        },
                      )),
        ),
        if (_error != null) ...<Widget>[
          const SizedBox(height: NoboSpace.sm),
          Text(
            _error!,
            style: NoboType.caption.copyWith(color: c.danger, fontSize: 11.5),
          ),
        ],
        if (_results.isNotEmpty) ...<Widget>[
          const SizedBox(height: NoboSpace.sm),
          NoboCard(
            padding: EdgeInsets.zero,
            child: Column(
              children: <Widget>[
                for (final _Place place in _results)
                  InkWell(
                    onTap: () => unawaited(_addPlace(place)),
                    child: Padding(
                      padding: const EdgeInsets.symmetric(
                        horizontal: NoboSpace.md,
                        vertical: NoboSpace.md,
                      ),
                      child: Row(
                        children: <Widget>[
                          Icon(
                            Icons.place_outlined,
                            size: 16,
                            color: c.primary,
                          ),
                          const SizedBox(width: NoboSpace.sm),
                          Expanded(
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: <Widget>[
                                Text(
                                  place.shortName,
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: NoboType.label.copyWith(
                                    color: c.ink,
                                    fontSize: 12.5,
                                  ),
                                ),
                                Text(
                                  place.displayName,
                                  maxLines: 2,
                                  overflow: TextOverflow.ellipsis,
                                  style: NoboType.caption.copyWith(
                                    color: c.inkTertiary,
                                    fontSize: 10.5,
                                  ),
                                ),
                              ],
                            ),
                          ),
                          Icon(
                            Icons.add_circle_outline_rounded,
                            size: 17,
                            color: c.primary,
                          ),
                        ],
                      ),
                    ),
                  ),
              ],
            ),
          ),
        ],
        const SizedBox(height: NoboSpace.md),
        NoboCard(
          padding: const EdgeInsets.all(NoboSpace.md),
          color: c.surfaceSunken,
          child: Column(
            children: <Widget>[
              Row(
                children: <Widget>[
                  Expanded(
                    child: Text(
                      'Radius for the selected pin',
                      style: NoboType.label.copyWith(
                        color: c.ink,
                        fontSize: 12,
                      ),
                    ),
                  ),
                  Container(
                    padding: const EdgeInsets.symmetric(
                      horizontal: NoboSpace.sm,
                      vertical: 2,
                    ),
                    decoration: BoxDecoration(
                      color: c.surface,
                      borderRadius: NoboRadius.rSm,
                      border: Border.all(color: c.border),
                    ),
                    child: Text(
                      '$_radius km',
                      style: NoboType.numeric(
                        NoboType.label.copyWith(
                          color: c.primary,
                          fontSize: 12,
                        ),
                      ),
                    ),
                  ),
                ],
              ),
              Slider(
                value: _radius.toDouble(),
                min: 1,
                max: 80,
                divisions: 79,
                activeColor: c.primary,
                onChanged: (double v) => _setRadius(v.round()),
              ),
              Row(
                children: <Widget>[
                  Expanded(
                    child: Text(
                      'Meta supports 1–80 km around a pin.',
                      style: NoboType.caption.copyWith(
                        color: c.inkTertiary,
                        fontSize: 10.5,
                      ),
                    ),
                  ),
                  GestureDetector(
                    onTap: () => unawaited(
                      _openMap(
                        query: query.isEmpty
                            ? (widget.pins.isEmpty
                                  ? 'Pune, India'
                                  : widget.pins.first.name)
                            : query,
                      ),
                    ),
                    behavior: HitTestBehavior.opaque,
                    child: Row(
                      children: <Widget>[
                        Icon(
                          Icons.map_outlined,
                          size: 13,
                          color: c.primary,
                        ),
                        const SizedBox(width: 3),
                        Text(
                          'Open in maps',
                          style: NoboType.label.copyWith(
                            color: c.primary,
                            fontSize: 11,
                          ),
                        ),
                      ],
                    ),
                  ),
                ],
              ),
            ],
          ),
        ),
        const SizedBox(height: NoboSpace.md),
        if (widget.pins.isEmpty)
          Text(
            'No pins dropped yet. Search a place above to drop one; Meta will '
            'serve the ad within the radius of every pin.',
            style: NoboType.caption.copyWith(
              color: c.inkTertiary,
              fontSize: 11.5,
              height: 1.4,
            ),
          )
        else ...<Widget>[
          AdsFieldLabel(
            'Dropped pins (${widget.pins.length})',
            trailing: Text(
              'tap a pin to adjust its radius',
              style: NoboType.caption.copyWith(
                color: c.inkTertiary,
                fontSize: 9.5,
              ),
            ),
          ),
          Wrap(
            spacing: NoboSpace.sm,
            runSpacing: NoboSpace.sm,
            children: <Widget>[
              for (int i = 0; i < widget.pins.length; i++)
                _PinChip(
                  index: i + 1,
                  pin: widget.pins[i],
                  selected: widget.pins[i].id == _selectedPinId,
                  onTap: () {
                    setState(() {
                      _selectedPinId = widget.pins[i].id;
                      _radius = widget.pins[i].radius;
                    });
                    unawaited(
                      _openMap(
                        lat: widget.pins[i].latitude,
                        lng: widget.pins[i].longitude,
                      ),
                    );
                  },
                  onOpenMap: () => unawaited(
                    _openMap(
                      lat: widget.pins[i].latitude,
                      lng: widget.pins[i].longitude,
                    ),
                  ),
                  onRemove: () => _removePin(widget.pins[i].id),
                ),
            ],
          ),
        ],
      ],
    );
  }
}

class _PinChip extends StatelessWidget {
  const _PinChip({
    required this.index,
    required this.pin,
    required this.selected,
    required this.onTap,
    required this.onOpenMap,
    required this.onRemove,
  });

  final int index;
  final DroppedPin pin;
  final bool selected;
  final VoidCallback onTap;
  final VoidCallback onOpenMap;
  final VoidCallback onRemove;

  @override
  Widget build(BuildContext context) {
    final NoboColors c = context.nobo;
    return GestureDetector(
      onTap: onTap,
      behavior: HitTestBehavior.opaque,
      child: Container(
        padding: const EdgeInsets.symmetric(
          horizontal: NoboSpace.sm,
          vertical: 6,
        ),
        decoration: BoxDecoration(
          color: selected ? c.primaryWash : c.surface,
          borderRadius: NoboRadius.rMd,
          border: Border.all(
            color: selected ? c.primary.withValues(alpha: 0.45) : c.border,
          ),
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            Container(
              width: 17,
              height: 17,
              alignment: Alignment.center,
              decoration: BoxDecoration(
                color: c.primary,
                shape: BoxShape.circle,
              ),
              child: Text(
                '$index',
                style: NoboType.label.copyWith(
                  color: c.onPrimary,
                  fontSize: 9.5,
                  fontWeight: FontWeight.w700,
                ),
              ),
            ),
            const SizedBox(width: 6),
            ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 140),
              child: Text(
                pin.name,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: NoboType.label.copyWith(
                  color: c.ink,
                  fontSize: 11.5,
                ),
              ),
            ),
            const SizedBox(width: 5),
            Text(
              '${pin.radius} km',
              style: NoboType.caption.copyWith(
                color: c.primary,
                fontSize: 10,
                fontWeight: FontWeight.w700,
              ),
            ),
            const SizedBox(width: 4),
            GestureDetector(
              onTap: onOpenMap,
              behavior: HitTestBehavior.opaque,
              child: Padding(
                padding: const EdgeInsets.all(3),
                child: Icon(
                  Icons.map_outlined,
                  size: 13,
                  color: c.inkTertiary,
                ),
              ),
            ),
            GestureDetector(
              onTap: onRemove,
              behavior: HitTestBehavior.opaque,
              child: Padding(
                padding: const EdgeInsets.all(3),
                child: Icon(
                  Icons.close_rounded,
                  size: 13,
                  color: c.inkTertiary,
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// One Nominatim result.
@immutable
class _Place {
  const _Place({
    required this.displayName,
    required this.latitude,
    required this.longitude,
  });

  final String displayName;
  final double latitude;
  final double longitude;

  /// "Baner, Pune, Maharashtra" — the first three comma-separated parts, which
  /// is what the web component names a pin after.
  String get shortName {
    final List<String> parts = displayName
        .split(',')
        .map((String p) => p.trim())
        .where((String p) => p.isNotEmpty)
        .toList();
    if (parts.isEmpty) return displayName;
    return parts.take(3).join(', ');
  }

  factory _Place.fromJson(Map<String, dynamic> json) => _Place(
    displayName: (json['display_name'] as String?) ?? '',
    latitude: double.tryParse('${json['lat']}') ?? 0,
    longitude: double.tryParse('${json['lon']}') ?? 0,
  );
}
