import 'dart:io';

import 'package:flutter_test/flutter_test.dart';

// flutter_pear-dg0: Bare Kit's no-argument Worklet.suspend() passes its
// default linger, which bare-kit's suspension.c turns into 30000 ms, and
// pear-end waits out the linger it gets before suspending the swarm. Dart's
// PearLifecycle has already waited out its own linger, so the Android host
// must pass 0. Source check: the Kotlin host is not built by flutter test.
void main() {
  test('the Android host suspends the worklet with linger 0', () {
    final kt = File(
            'android/src/main/kotlin/tech/loable/flutter_pear_bare/FlutterPearBarePlugin.kt')
        .readAsStringSync();
    expect(kt, contains('"suspend" -> withRunningWorklet(result) { it.suspend(0) }'));
    expect(kt, isNot(contains('it.suspend() }')));
  });
}
