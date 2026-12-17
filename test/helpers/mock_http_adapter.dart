/// Transport-layer stub for Dio-based service tests.
///
/// Tests inject a real [Dio] wired to a [MockHttpAdapter] so the full
/// production request pipeline runs (BaseOptions, headers, transformer,
/// validateStatus, DioException mapping) and only the HTTP wire is faked.
/// [HttpClientAdapter] is a two-method interface dio keeps stable, unlike
/// the full [Dio] surface which grows across minor releases.
library;

import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:dio/dio.dart';

/// Build a real [Dio] whose transport is [adapter].
Dio dioWithMockAdapter(MockHttpAdapter adapter) =>
    Dio()..httpClientAdapter = adapter;

class MockHttpAdapter implements HttpClientAdapter {
  /// Every request that reached the transport, in order.
  final List<RequestOptions> requestLog = [];

  final Map<String, _Stub> _stubs = {};

  /// One-shot answers, consumed in order before the standing stubs.
  final Map<String, List<_Stub>> _queued = {};

  int requestCount(String method) =>
      requestLog.where((r) => r.method == method.toUpperCase()).length;

  /// The decoded JSON body of every [method] request, in order.
  List<Map<String, dynamic>> jsonBodies(String method) => requestLog
      .where((r) => r.method == method.toUpperCase())
      .map((r) => jsonDecode(r.data as String) as Map<String, dynamic>)
      .toList();

  /// Answer the next [method] request once with [data], before any standing stub.
  /// Queued answers are consumed in the order they were added (retry sequences).
  void enqueueJson(
    String method,
    Map<String, dynamic> data, {
    int statusCode = 200,
    String? path,
  }) {
    _enqueue(method, path, _Stub(data: data, statusCode: statusCode));
  }

  /// Fail the next [method] request once with a [DioException] of [type].
  void enqueueError(String method, DioExceptionType type, {String? path}) {
    _enqueue(method, path, _Stub(errorType: type));
  }

  void _enqueue(String method, String? path, _Stub stub) =>
      _queued.putIfAbsent(_key(method, path), () => []).add(stub);

  /// Respond to [method] requests with a raw [body], such as an HTML error page
  /// from something in front of the Worker.
  void stubText(
    String method,
    String body, {
    int statusCode = 200,
    String contentType = 'text/html',
    String? path,
  }) {
    _stubs[_key(method, path)] =
        _Stub(text: body, statusCode: statusCode, contentType: contentType);
  }

  /// Respond to [method] requests with [data] as a JSON body.
  ///
  /// [path] narrows the stub to URLs ending with that suffix (e.g. '/send'),
  /// so services that hit several endpoints with the same HTTP method can be
  /// stubbed by URL rather than by call order. A path stub wins over a bare
  /// method stub; the method stub remains the fallback.
  void stubJson(
    String method,
    Map<String, dynamic> data, {
    int statusCode = 200,
    Map<String, List<String>>? headers,
    String? path,
  }) {
    _stubs[_key(method, path)] =
        _Stub(data: data, statusCode: statusCode, headers: headers);
  }

  /// Fail [method] requests with a [DioException] of [type].
  /// [path] narrows the stub as in [stubJson].
  void stubError(String method, DioExceptionType type, {String? path}) {
    _stubs[_key(method, path)] = _Stub(errorType: type);
  }

  static String _key(String method, [String? path]) =>
      path == null ? method.toUpperCase() : '${method.toUpperCase()} $path';

  /// Respond to [method] only after the returned completer is completed.
  /// [path] narrows the stub as in [stubJson].
  Completer<void> stubDelayedJson(
    String method,
    Map<String, dynamic> data, {
    int statusCode = 200,
    String? path,
  }) {
    final gate = Completer<void>();
    _stubs[_key(method, path)] =
        _Stub(data: data, statusCode: statusCode, gate: gate);
    return gate;
  }

  /// Never respond to [method] requests (loading-state tests).
  void stubNever(String method) {
    _stubs[method.toUpperCase()] = const _Stub(never: true);
  }

  @override
  Future<ResponseBody> fetch(
    RequestOptions options,
    Stream<Uint8List>? requestStream,
    Future<void>? cancelFuture,
  ) async {
    requestLog.add(options);
    final stub = _takeQueued(options) ?? _standing(options);
    if (stub == null) {
      throw StateError(
          'MockHttpAdapter: no stub for ${options.method} ${options.path}');
    }
    if (stub.never) {
      await Completer<void>().future;
    }
    if (stub.gate != null) {
      await stub.gate!.future;
    }
    if (stub.errorType != null) {
      throw DioException(requestOptions: options, type: stub.errorType!);
    }
    return ResponseBody.fromString(
      stub.text ?? jsonEncode(stub.data),
      stub.statusCode,
      headers: {
        Headers.contentTypeHeader: [stub.contentType ?? Headers.jsonContentType],
        ...?stub.headers,
      },
    );
  }

  /// The key of the most specific stub for [options]: the longest matching path
  /// suffix (so '/send' and '/resend' do not shadow each other), else the method.
  String? _matchingKey(Iterable<String> keys, RequestOptions options) {
    final pathKeys = keys.where((k) =>
        k.startsWith('${options.method} ') &&
        options.path.endsWith(k.split(' ')[1]));
    if (pathKeys.isNotEmpty) {
      return pathKeys.reduce((a, b) => a.length >= b.length ? a : b);
    }
    return keys.contains(options.method) ? options.method : null;
  }

  _Stub? _takeQueued(RequestOptions options) {
    final key = _matchingKey(
        _queued.entries.where((e) => e.value.isNotEmpty).map((e) => e.key),
        options);
    return key == null ? null : _queued[key]!.removeAt(0);
  }

  _Stub? _standing(RequestOptions options) {
    final key = _matchingKey(_stubs.keys, options);
    return key == null ? null : _stubs[key];
  }

  @override
  void close({bool force = false}) {}
}

class _Stub {
  const _Stub({
    this.data = const {},
    this.statusCode = 200,
    this.headers,
    this.errorType,
    this.gate,
    this.never = false,
    this.text,
    this.contentType,
  });

  final Map<String, dynamic> data;
  final int statusCode;
  final Map<String, List<String>>? headers;
  final DioExceptionType? errorType;
  final Completer<void>? gate;
  final bool never;

  /// A raw body sent instead of [data] as JSON.
  final String? text;
  final String? contentType;
}
