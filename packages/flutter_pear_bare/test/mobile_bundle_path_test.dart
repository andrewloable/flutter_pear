import 'dart:io';

import 'package:flutter_test/flutter_test.dart';

// BareWorklet.start(bundlePath:) is honoured by the desktop hosts; the mobile
// hosts used to ignore it and always load flutter_pear's pear-end asset, so an
// app with its own bundle could not start on a phone. Source checks: the
// native hosts are not built by flutter test.
void main() {
  test('the Android host starts the bundle file at bundlePath', () {
    final kt = File(
            'android/src/main/kotlin/tech/loable/flutter_pear_bare/FlutterPearBarePlugin.kt')
        .readAsStringSync();
    expect(kt, contains('startWorklet(call.argument<String>("bundlePath"))'));
    expect(kt, contains('if (bundlePath != null) File(bundlePath).readBytes()'));
  });

  test('the iOS host starts the bundle file at bundlePath', () {
    final swift = File(
            'ios/flutter_pear_bare/Sources/flutter_pear_bare/FlutterPearBarePlugin.swift')
        .readAsStringSync();
    expect(swift, contains('bundlePath: args?["bundlePath"] as? String'));
    expect(swift, contains('if let bundlePath = bundlePath {'));
  });
}
