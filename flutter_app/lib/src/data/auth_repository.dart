import 'package:dio/dio.dart';

import '../core/api_client.dart';
import '../models/user.dart';

abstract class AuthRepository {
  Future<Session> login({required String email, required String password});
  Future<Session> register({required String name, required String email, required String password});
}

class HttpAuthRepository implements AuthRepository {
  HttpAuthRepository(this._dio);
  final Dio _dio;

  Session _session(Response<dynamic> r) {
    final data = r.data as Map<String, dynamic>;
    return Session(token: data['token'] as String, user: User.fromJson(data['user'] as Map<String, dynamic>));
  }

  @override
  Future<Session> login({required String email, required String password}) => apiCall(() async {
        final r = await _dio.post<dynamic>('/auth/login', data: {'email': email.trim(), 'password': password});
        return _session(r);
      });

  @override
  Future<Session> register({required String name, required String email, required String password}) =>
      apiCall(() async {
        final r = await _dio.post<dynamic>(
          '/auth/register',
          data: {'name': name.trim(), 'email': email.trim(), 'password': password},
        );
        return _session(r);
      });
}
