import 'dart:typed_data';

import 'package:flutter/material.dart';

import 'api.dart';
import 'file_preview.dart';
import 'l10n.dart';
import 'md.dart';
import 'workspace_image_cache.dart';

const previewMediaLimit = 8 * 1024 * 1024;

bool isPdf(String name) => name.toLowerCase().endsWith('.pdf');

/// A rendered Markdown chunk can only request local paths through the
/// session-scoped image endpoint. No credential-bearing fetches to other URLs.
MarkdownImageLoader documentImages(Api api, String session, String document) {
  final base = document.replaceAll('\\', '/');
  final folder = base.substring(0, base.lastIndexOf('/') + 1);
  final cache = WorkspaceImageCache(maxPending: 3, maxBytes: 16 * 1024 * 1024);
  final epoch = api.connectionEpoch;
  return (source) async {
    final path = Uri.decodeComponent(source).replaceAll('\\', '/');
    if (epoch != api.connectionEpoch ||
        session.isEmpty ||
        path.isEmpty ||
        path.startsWith('/') ||
        path.contains(':') ||
        path.contains('\x00') ||
        path.contains('?') ||
        path.contains('#')) {
      throw const FormatException('Invalid local image reference');
    }
    final target = folder + path;
    final bytes = await cache.load(target, () async {
      if (epoch != api.connectionEpoch) throw StateError('connection changed');
      final data = await api.workspaceImage(session, target);
      if (data.bytes.length > previewMediaLimit) {
        throw StateError('image too large');
      }
      return data.bytes;
    }, stillWanted: () => epoch == api.connectionEpoch);
    if (epoch != api.connectionEpoch) throw StateError('connection changed');
    return MarkdownImageData(bytes: bytes);
  };
}

/// Keep just the visible PDF page. The system renderer runs in an isolated
/// process and receives an anonymous descriptor, never a storage path.
class PdfPreview extends StatefulWidget {
  const PdfPreview({super.key, required this.bytes, required this.fallback});
  final Uint8List bytes;
  final Widget fallback;

  @override
  State<PdfPreview> createState() => _PdfPreviewState();
}

class _PdfPreviewState extends State<PdfPreview> {
  int page = 0, pages = 0;
  Uint8List? image;
  bool failed = false;

  @override
  void initState() {
    super.initState();
    _render(0);
  }

  Future<void> _render(int index) async {
    setState(() {
      image = null;
      page = index;
    });
    try {
      final data = await filePreviewChannel
          .invokeMapMethod<String, dynamic>('pdfPage', {
            'bytes': widget.bytes,
            'page': index,
          })
          .timeout(const Duration(seconds: 15));
      final count = data?['count'];
      final png = data?['png'];
      if (count is! int || count <= index || png is! Uint8List || png.isEmpty) {
        throw const FormatException();
      }
      if (mounted) {
        setState(() {
          pages = count;
          image = png;
        });
      }
    } catch (_) {
      if (mounted) setState(() => failed = true);
    }
  }

  @override
  Widget build(BuildContext context) {
    if (failed) return widget.fallback;
    if (image == null) return const Center(child: CircularProgressIndicator());
    return Column(
      children: [
        Expanded(
          child: InteractiveViewer(
            key: ValueKey(page),
            maxScale: 6,
            child: Center(
              child: Image.memory(
                image!,
                fit: BoxFit.contain,
                errorBuilder: (_, _, _) => widget.fallback,
              ),
            ),
          ),
        ),
        Row(
          mainAxisAlignment: MainAxisAlignment.center,
          children: [
            IconButton(
              tooltip: L10n.t('上一页', 'Previous page'),
              icon: const Icon(Icons.chevron_left),
              onPressed: page > 0 ? () => _render(page - 1) : null,
            ),
            Text('${page + 1} / $pages'),
            IconButton(
              tooltip: L10n.t('下一页', 'Next page'),
              icon: const Icon(Icons.chevron_right),
              onPressed: page + 1 < pages ? () => _render(page + 1) : null,
            ),
          ],
        ),
      ],
    );
  }
}
