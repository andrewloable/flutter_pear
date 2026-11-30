import 'dart:io';

import 'package:flutter_test/flutter_test.dart';

// flutter_pear-3p1 -- each desktop app gets its own store root. Before the
// fix every flutter_pear app on one computer opened the same pear-corestore
// (macOS ~/Library/Application Support/flutter_pear, Linux
// ~/.local/share/flutter_pear, Windows %LOCALAPPDATA%\flutter_pear), and
// the second app to start failed with STORAGE_UNAVAILABLE. Pure source
// check, like ios_storage_rules_test.dart: the native hosts are not built
// by `flutter test`, and the two-apps device run is done by hand.

String _read(String relative) {
  final file = File('${Directory.current.path}/$relative');
  expect(file.existsSync(), isTrue, reason: 'expected $relative');
  return file.readAsStringSync();
}

void main() {
  group('store_root_per_app', () {
    test('macOS: Application Support / <bundle identifier> / flutter_pear',
        () {
      final swift = _read(
          'macos/flutter_pear_bare/Sources/flutter_pear_bare/FlutterPearBarePlugin.swift');
      expect(swift, contains('Bundle.main.bundleIdentifier'));
      expect(
          RegExp(r'let storageBase = appSupportURL\s*'
                  r'\.appendingPathComponent\(appId, isDirectory: true\)\s*'
                  r'\.appendingPathComponent\("flutter_pear", isDirectory: true\)')
              .hasMatch(swift),
          isTrue,
          reason: 'storageBase must put the app id segment before '
              '"flutter_pear"');
    });

    test('Linux: XDG data dir / <application id> / flutter_pear', () {
      final cc = _read('linux/flutter_pear_bare_plugin.cc');
      expect(cc, contains('g_application_get_application_id'));
      expect(
          RegExp(r'storage_base = g_build_filename\(\s*'
                  r'g_get_user_data_dir\(\), app_id, "flutter_pear", nullptr\)')
              .hasMatch(cc),
          isTrue);
    });

    test(r'Windows: %LOCALAPPDATA% \ <exe name> \ flutter_pear', () {
      final cpp = _read('windows/flutter_pear_bare_plugin_impl.cpp');
      expect(cpp, contains('GetModuleFileNameW(nullptr, exe_path, MAX_PATH)'));
      expect(cpp, contains(r'app_dir = std::wstring(buf, len) + L"\\" + exe_name'));
      expect(cpp, contains(r'dir = app_dir + L"\\flutter_pear"'));
    });
  });

  group('runtime_cache_shared', () {
    test('the bare-runtime cache path has no app segment on any desktop', () {
      final swift = _read(
          'macos/flutter_pear_bare/Sources/flutter_pear_bare/FlutterPearBarePlugin.swift');
      expect(
          RegExp(r'return appSupportURL\s*'
                  r'\.appendingPathComponent\("flutter_pear", isDirectory: true\)\s*'
                  r'\.appendingPathComponent\("bare-runtime"')
              .hasMatch(swift),
          isTrue);
      final cc = _read('linux/flutter_pear_bare_plugin.cc');
      expect(
          RegExp(r'g_build_filename\(g_get_user_data_dir\(\), "flutter_pear",\s*'
                  r'"bare-runtime"')
              .hasMatch(cc),
          isTrue);
      final cpp = _read('windows/flutter_pear_bare_plugin_impl.cpp');
      expect(cpp, contains(r'L"\\flutter_pear\\bare-runtime\\"'));
    });
  });
}
