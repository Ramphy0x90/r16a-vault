import 'dart:typed_data';

/// What may be previewed in the app, from the magic bytes only. The type in the file meta
/// comes from whoever uploaded the file and is never trusted for this.
enum PreviewKind { image, pdf, none }

PreviewKind sniffPreview(Uint8List b) {
  bool starts(List<int> sig) =>
      b.length >= sig.length && [for (var i = 0; i < sig.length; i++) b[i] == sig[i]].every((x) => x);
  if (starts(const [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return PreviewKind.image;
  if (starts(const [0xff, 0xd8, 0xff])) return PreviewKind.image;
  if (starts(const [0x47, 0x49, 0x46, 0x38])) return PreviewKind.image;
  if (starts(const [0x52, 0x49, 0x46, 0x46]) && b.length >= 12 && String.fromCharCodes(b.sublist(8, 12)) == 'WEBP') {
    return PreviewKind.image;
  }
  if (starts(const [0x25, 0x50, 0x44, 0x46, 0x2d])) return PreviewKind.pdf;
  return PreviewKind.none;
}

String formatBytes(int n) {
  if (n < 1024) return '$n B';
  const units = ['KB', 'MB', 'GB'];
  var v = n / 1024;
  var i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return '${v < 10 ? v.toStringAsFixed(1) : v.round()} ${units[i]}';
}
