import 'dart:typed_data';

import 'package:dio/dio.dart';

import '../core/api_client.dart';
import '../models/pdf_document.dart';

/// A file the user picked, read as a stream so a 50 MB upload is never held
/// in memory (works the same on mobile, desktop and web).
class PickedPdf {
  const PickedPdf({required this.name, required this.size, required this.openRead});

  final String name;
  final int size;
  final Stream<List<int>> Function() openRead;
}

typedef TransferProgress = void Function(int sent, int total);

abstract class PdfRepository {
  Future<List<PdfDocument>> list();
  Future<PdfDocument> get(String id);

  /// Returns the new PDF's id; the server answers 202 and processes it in the background.
  Future<String> upload(PickedPdf file, {TransferProgress? onProgress, CancelToken? cancelToken});
  Future<void> delete(String id);
  Future<void> saveProgress(String id, int lastPage);
  Future<Uint8List> thumbnail(String id);
  Future<Uint8List> download(String id, {TransferProgress? onProgress, CancelToken? cancelToken});
}

class HttpPdfRepository implements PdfRepository {
  HttpPdfRepository(this._dio);
  final Dio _dio;

  @override
  Future<List<PdfDocument>> list() => apiCall(() async {
        final r = await _dio.get<dynamic>('/pdfs');
        final items = (r.data as Map<String, dynamic>)['items'] as List<dynamic>;
        return items.map((e) => PdfDocument.fromJson(e as Map<String, dynamic>)).toList();
      });

  @override
  Future<PdfDocument> get(String id) => apiCall(() async {
        final r = await _dio.get<dynamic>('/pdfs/$id');
        return PdfDocument.fromJson(r.data as Map<String, dynamic>);
      });

  @override
  Future<String> upload(PickedPdf file, {TransferProgress? onProgress, CancelToken? cancelToken}) =>
      apiCall(() async {
        final form = FormData.fromMap({
          'file': MultipartFile.fromStream(
            file.openRead,
            file.size,
            filename: file.name,
            contentType: DioMediaType('application', 'pdf'),
          ),
        });
        final r = await _dio.post<dynamic>(
          '/pdfs',
          data: form,
          onSendProgress: onProgress,
          cancelToken: cancelToken,
          // Large uploads on slow links: don't time out while bytes are still flowing.
          options: Options(sendTimeout: const Duration(minutes: 10)),
        );
        return (r.data as Map<String, dynamic>)['id'] as String;
      });

  @override
  Future<void> delete(String id) => apiCall(() => _dio.delete<dynamic>('/pdfs/$id'));

  @override
  Future<void> saveProgress(String id, int lastPage) =>
      apiCall(() => _dio.put<dynamic>('/pdfs/$id/progress', data: {'lastPage': lastPage}));

  @override
  Future<Uint8List> thumbnail(String id) => apiCall(() async {
        final r = await _dio.get<List<int>>('/pdfs/$id/thumbnail', options: Options(responseType: ResponseType.bytes));
        return Uint8List.fromList(r.data!);
      });

  @override
  Future<Uint8List> download(String id, {TransferProgress? onProgress, CancelToken? cancelToken}) =>
      apiCall(() async {
        final r = await _dio.get<List<int>>(
          '/pdfs/$id/file',
          options: Options(responseType: ResponseType.bytes, receiveTimeout: const Duration(minutes: 5)),
          onReceiveProgress: onProgress,
          cancelToken: cancelToken,
        );
        return Uint8List.fromList(r.data!);
      });
}
