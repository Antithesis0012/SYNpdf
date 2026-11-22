enum PdfStatus {
  processing,
  ready,
  failed;

  static PdfStatus parse(String? value) =>
      PdfStatus.values.firstWhere((s) => s.name == value, orElse: () => PdfStatus.processing);
}

/// Metadata of one uploaded PDF, as returned by `GET /pdfs` and `GET /pdfs/:id`.
class PdfDocument {
  const PdfDocument({
    required this.id,
    required this.originalName,
    required this.size,
    required this.status,
    required this.lastPage,
    required this.createdAt,
    required this.updatedAt,
    this.pageCount,
    this.textPreview,
    this.error,
    this.hasThumbnail = false,
  });

  final String id;
  final String originalName;
  final int size;
  final PdfStatus status;
  final int? pageCount;
  final String? textPreview;
  final int lastPage;
  final DateTime createdAt;
  final DateTime updatedAt;
  final String? error;
  final bool hasThumbnail;

  factory PdfDocument.fromJson(Map<String, dynamic> json) => PdfDocument(
        id: json['id'] as String,
        originalName: json['originalName'] as String,
        size: (json['size'] as num).toInt(),
        status: PdfStatus.parse(json['status'] as String?),
        pageCount: (json['pageCount'] as num?)?.toInt(),
        textPreview: json['textPreview'] as String?,
        lastPage: (json['lastPage'] as num?)?.toInt() ?? 1,
        createdAt: DateTime.parse(json['createdAt'] as String),
        updatedAt: DateTime.parse(json['updatedAt'] as String),
        error: json['error'] as String?,
        hasThumbnail: json['hasThumbnail'] as bool? ?? false,
      );

  PdfDocument copyWith({int? lastPage}) => PdfDocument(
        id: id,
        originalName: originalName,
        size: size,
        status: status,
        pageCount: pageCount,
        textPreview: textPreview,
        lastPage: lastPage ?? this.lastPage,
        createdAt: createdAt,
        updatedAt: updatedAt,
        error: error,
        hasThumbnail: hasThumbnail,
      );
}

/// "1.2 MB", "300 KB", ...
String formatBytes(int bytes) {
  if (bytes < 1024) return '$bytes B';
  if (bytes < 1024 * 1024) return '${(bytes / 1024).toStringAsFixed(0)} KB';
  return '${(bytes / (1024 * 1024)).toStringAsFixed(1)} MB';
}
