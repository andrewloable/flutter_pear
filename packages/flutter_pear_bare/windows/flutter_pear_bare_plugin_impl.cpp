#include "flutter_pear_bare_plugin_impl.h"

// This must be included before any other Windows headers (per Flutter's own
// plugin template convention -- windows.h has ordering-sensitive macros).
#include <windows.h>

#include <bcrypt.h>

#include <flutter/method_channel.h>
#include <flutter/plugin_registrar_windows.h>
#include <flutter/standard_message_codec.h>
#include <flutter/standard_method_codec.h>

#include <iomanip>
#include <memory>
#include <sstream>
#include <string>
#include <thread>
#include <vector>

// Windows CNG (bcrypt.h) -- flutter_pear-8f6's checksum verification for
// the fetched bare-runtime tarball. Not header-only; needs this explicit
// link (MSVC-specific pragma, matches this file's existing MSVC-only
// assumption -- Flutter Windows only builds with MSVC).
#pragma comment(lib, "bcrypt.lib")

namespace flutter_pear_bare {

namespace {

// Subpath within this plugin's OWN bundled data directory -- see
// ResolveBundlePath, not flutter_pear's Flutter assets since
// flutter_pear-9ng.
const wchar_t *kBundleAssetSubpath = L"pear-end.bundle";

// Pin for the real, published `bare-runtime-win32-x64` npm package
// (Apache-2.0, github.com/holepunchto/bare-runtime) -- flutter_pear-8f6:
// so a flutter_pear Windows app can fetch its own `bare` runtime instead
// of requiring the end user to `npm i -g bare` first. Kept in sync by hand
// with `flutter_pear_bare/bare-runtime-pin.json`, the human-readable
// source of truth for this pin. Mirrors the macOS/Linux hosts' identical
// mechanism -- see FlutterPearBarePlugin.swift's own doc comment for why
// this fetches a plain npm tarball rather than going through any existing
// packaging pipeline. Unlike an `npm i -g bare` install (a 3-process
// cmd.exe->node.exe->native-binary chain, see the class-level comment
// above), this npm package ships a single, real, standalone bare.exe --
// no node.exe shim in the loop for a FETCHED binary specifically.
const wchar_t *kBareRuntimeUpstreamUrl =
    L"https://registry.npmjs.org/bare-runtime-win32-x64/-/"
    L"bare-runtime-win32-x64-1.30.3.tgz";
const wchar_t *kBareRuntimeUpstreamSha256Hex =
    L"623d7df42de4aa925e8df3e7df0af0dc2f38e479a68c9528aed5cbead3f06e0e";
const wchar_t *kBareRuntimeVersion = L"1.30.3";

// Custom relay-window messages (see "static, process-lifetime state" below).
constexpr UINT kMsgWorkletData = WM_APP + 1;
constexpr UINT kMsgWorkletExit = WM_APP + 2;

// A heap-allocated payload posted from the reader/waiter threads to the
// relay window; the window procedure takes ownership and deletes it.
struct WorkletDataPayload {
  std::vector<uint8_t> bytes;
};
struct WorkletExitPayload {
  std::wstring reason;
};

// Real UTF-8 <-> UTF-16 conversion (CP_UTF8), not a naive iterator-based
// truncation/widening -- Dart strings are UTF-8 on the wire, Windows paths
// are natively UTF-16, and MSVC's strict warnings-as-errors setting
// correctly rejects a bare wchar_t<->char narrowing construction as the
// silent data-loss bug it would be for any non-ASCII path or reason text.
std::wstring Utf8ToWide(const std::string &utf8) {
  if (utf8.empty()) return std::wstring();
  int size = MultiByteToWideChar(CP_UTF8, 0, utf8.data(),
                                 static_cast<int>(utf8.size()), nullptr, 0);
  std::wstring wide(size, L'\0');
  MultiByteToWideChar(CP_UTF8, 0, utf8.data(), static_cast<int>(utf8.size()),
                      wide.data(), size);
  return wide;
}

std::string WideToUtf8(const std::wstring &wide) {
  if (wide.empty()) return std::string();
  int size = WideCharToMultiByte(CP_UTF8, 0, wide.data(),
                                 static_cast<int>(wide.size()), nullptr, 0,
                                 nullptr, nullptr);
  std::string utf8(size, '\0');
  WideCharToMultiByte(CP_UTF8, 0, wide.data(), static_cast<int>(wide.size()),
                      utf8.data(), size, nullptr, nullptr);
  return utf8;
}

}  // namespace

// Worklet lifecycle (mirrors WorkletState in bare_worklet.dart). This
// comment block is duplicated VERBATIM in FlutterPearBarePlugin.kt/.swift,
// the Linux host (linux/flutter_pear_bare_plugin.cc), and this file
// (eng-4A) -- edit all together, never just one, or the hosts silently
// drift apart.
//
//   stopped --start() (fresh boot)--> running --suspend()--> suspended
//      ^                                 |  ^                    |
//      |                                 |  |--------resume()----|
//      |--------------terminate()--------|
//      |
//      |--onWorkletExit (crash backstop, from EITHER running or suspended)
//
// Windows-specific (flutter_pear-pfp, E-D2b): same embedding shape as
// macOS/Linux -- no BareKit equivalent exists for desktop, so this host
// spawns the real `bare` runtime as a SUBPROCESS and relays raw binary IPC
// over its stdin/stdout. `suspend`/`resume` are deliberate no-ops here, same
// rationale as macOS/Linux: desktop has no OS-imposed background execution
// limit, so there is nothing to pause.
//
// Unlike POSIX (where `bare` is a single shebang-executed process, so a
// single kill() tears down the real bare-runtime binary directly), the npm
// global install of `bare` on Windows is a THREE-PROCESS chain: cmd.exe (to
// get PATHEXT/shim resolution for bare.cmd, exactly as a real `bare <args>`
// typed at a prompt would resolve) -> node.exe (bare.cmd's own shim invokes
// `node "...\bin\bare" %*`) -> the real native bare-runtime binary, spawned
// by bare's own `require('bare-runtime/spawn')` with `stdio: 'inherit'`
// (confirmed by reading the installed bin/bare script on a real Windows
// box before writing this). Killing only the top-level cmd.exe handle would
// orphan node.exe and its bare-runtime grandchild -- so this host assigns
// the whole tree to a Job Object (CREATE_SUSPENDED + AssignProcessToJobObject
// + ResumeThread, avoiding the race where cmd.exe could spawn its child
// before the assignment lands) and kills the JOB, not just the top process.
//
// Reattach-across-hot-restart uses the SAME static-state-survives-a-
// plugin-reinit pattern the other hosts use -- but unlike GTK/Cocoa's async
// I/O (whose completion callbacks always land back on the platform/UI
// thread automatically), Win32 pipe reads here are blocking, so a
// dedicated reader thread does the blocking ReadFile loop and hands
// completed reads to the UI thread via PostMessage to a hidden,
// message-only relay window -- the *only* place this host actually calls
// into a flutter::BasicMessageChannel/MethodChannel, since
// FlutterDesktopMessengerSend's own docs require either the platform
// thread or an explicit Lock/Unlock this client-wrapper layer doesn't
// expose a handle for.
struct _WorkletState {};  // (documentation anchor only; see globals below)

// Static, process-lifetime state (survives a hot-restart's plugin reinit --
// mirrors the other hosts' own static/class-level state). g_current_plugin
// is a weak (non-owning) pointer to whichever FlutterPearBarePlugin
// instance is currently attached -- unlike Linux/macOS, where every async
// I/O callback captures its own `self` at call time, this host's reader/
// waiter threads run continuously for the worklet's whole lifetime (they
// don't get re-armed per Dart call), so the relay window needs a way to
// reach whichever plugin instance is CURRENT when a message actually
// arrives, which may be a different instance than the one active when the
// thread was started (e.g. after a hot restart's reattach).
namespace {
HANDLE g_worklet_process = nullptr;  // handle to the top-level cmd.exe
HANDLE g_worklet_job = nullptr;      // Job Object; killing it kills the tree
HANDLE g_worklet_stdin_write = nullptr;
// No g_worklet_stdout_read: the reader thread owns that handle and closes
// it itself -- see TeardownWorkletState for why this thread never may.
int g_worklet_generation = 0;
HWND g_relay_window = nullptr;
bool g_wndclass_registered = false;
bool g_shutdown_hook_registered = false;
FlutterPearBarePlugin *g_current_plugin = nullptr;

const wchar_t *kRelayWindowClassName = L"FlutterPearBareRelayWindow";

// Never closes the stdout pipe (flutter_pear-7ka). Unlike POSIX close(),
// CloseHandle on a synchronous handle BLOCKS while another thread has a
// ReadFile pending on it -- it does not unblock the read. The old
// close-stdout-first ordering (copied from the POSIX hosts) hung
// terminate() and the UI thread forever against an idle worklet, which
// writes nothing, before the job kill below ever ran. Killing the tree
// closes the child's write end instead; the pending read then fails with
// ERROR_BROKEN_PIPE and ReaderThreadMain closes its own handle.
void TeardownWorkletState() {
  if (g_worklet_stdin_write != nullptr) {
    CloseHandle(g_worklet_stdin_write);
    g_worklet_stdin_write = nullptr;
  }
  if (g_worklet_job != nullptr) {
    // Kills cmd.exe, node.exe, and the real bare-runtime grandchild in one
    // call -- see the class-level comment above for why a plain
    // TerminateProcess on just the top handle would orphan the rest.
    TerminateJobObject(g_worklet_job, 0);
    CloseHandle(g_worklet_job);
    g_worklet_job = nullptr;
  } else if (g_worklet_process != nullptr) {
    // No job (CreateJobObjectW failed): kill what we can.
    TerminateProcess(g_worklet_process, 0);
  }
  if (g_worklet_process != nullptr) {
    CloseHandle(g_worklet_process);
    g_worklet_process = nullptr;
  }
}

// Runs on a background thread for the worklet's entire lifetime (started
// once per fresh boot, NOT re-armed on reattach -- unlike the async-I/O
// hosts, there is nothing to re-arm since this loop never stops on its
// own until the pipe closes). Every posted message is tagged with the
// generation active when the READ was issued, so the relay window can
// discard stale messages from an already-torn-down generation. Owns
// [stdout_read] and is the only code that closes it.
void ReaderThreadMain(HANDLE stdout_read, int generation) {
  std::vector<uint8_t> buffer(65536);
  for (;;) {
    DWORD bytes_read = 0;
    BOOL ok = ReadFile(stdout_read, buffer.data(),
                        static_cast<DWORD>(buffer.size()), &bytes_read,
                        nullptr);
    if (!ok || bytes_read == 0) {
      // EOF or ERROR_BROKEN_PIPE -- the process tree died, whether killed
      // by terminate() or on its own (the waiter thread below reports
      // that case).
      CloseHandle(stdout_read);
      return;
    }
    auto *payload = new WorkletDataPayload();
    payload->bytes.assign(buffer.begin(), buffer.begin() + bytes_read);
    if (g_relay_window == nullptr ||
        !PostMessageW(g_relay_window, kMsgWorkletData,
                     static_cast<WPARAM>(generation),
                     reinterpret_cast<LPARAM>(payload))) {
      delete payload;
    }
  }
}

// Runs on a background thread for the worklet's entire lifetime -- the
// E2.6 backstop, mirrored from every other host's own wait-for-exit
// mechanism (GSubprocess's wait_async on Linux, Process.exitCode on macOS).
// [process] is this thread's own duplicate, closed here: terminate() closes
// g_worklet_process on the UI thread, and waiting on a handle another
// thread closes is undefined behavior.
void WaiterThreadMain(HANDLE process, int generation) {
  WaitForSingleObject(process, INFINITE);
  DWORD exit_code = 0;
  GetExitCodeProcess(process, &exit_code);
  CloseHandle(process);
  auto *payload = new WorkletExitPayload();
  std::wostringstream reason;
  reason << L"bare subprocess exited (status " << exit_code << L")";
  payload->reason = reason.str();
  if (g_relay_window == nullptr ||
      !PostMessageW(g_relay_window, kMsgWorkletExit,
                   static_cast<WPARAM>(generation),
                   reinterpret_cast<LPARAM>(payload))) {
    delete payload;
  }
}

// Tears down this generation's static state (so the next start_worklet()
// boots fresh instead of "reattaching" to a subprocess that's actually
// gone) and notifies Dart via the control channel with `reason`. Mirrors
// every other host's identically-named method. Runs on the UI thread (the
// relay window's own thread), so calling into control_channel() here is
// safe without any additional marshaling.
void ReportUnexpectedExit(const std::wstring &reason_w, int generation) {
  if (generation != g_worklet_generation || g_worklet_process == nullptr) {
    return;  // already torn down by terminate(), or a stale generation
  }
  TeardownWorkletState();
  if (g_current_plugin == nullptr || !g_current_plugin->attached) return;
  std::string reason = WideToUtf8(reason_w);
  flutter::EncodableMap args;
  args[flutter::EncodableValue("reason")] = flutter::EncodableValue(reason);
  args[flutter::EncodableValue("generationId")] =
      flutter::EncodableValue(static_cast<int32_t>(generation));
  g_current_plugin->control_channel()->InvokeMethod(
      "onWorkletExit",
      std::make_unique<flutter::EncodableValue>(args));
}

// The relay window's own procedure -- the ONLY place this host calls
// BasicMessageChannel::Send/MethodChannel::InvokeMethod from a background
// thread's data, since PostMessageW guarantees this runs on the thread
// that created the window (the UI/platform thread, since the window is
// created from RegisterWithRegistrar).
LRESULT CALLBACK RelayWndProc(HWND hwnd, UINT message, WPARAM wparam,
                              LPARAM lparam) {
  if (message == kMsgWorkletData) {
    std::unique_ptr<WorkletDataPayload> payload(
        reinterpret_cast<WorkletDataPayload *>(lparam));
    int generation = static_cast<int>(wparam);
    if (generation == g_worklet_generation && g_current_plugin != nullptr &&
        g_current_plugin->attached) {
      g_current_plugin->ipc_channel()->Send(
          flutter::EncodableValue(payload->bytes));
    }
    return 0;
  }
  if (message == kMsgWorkletExit) {
    std::unique_ptr<WorkletExitPayload> payload(
        reinterpret_cast<WorkletExitPayload *>(lparam));
    ReportUnexpectedExit(payload->reason, static_cast<int>(wparam));
    return 0;
  }
  return DefWindowProcW(hwnd, message, wparam, lparam);
}

// Standard trick for a DLL to get its OWN module handle (as opposed to the
// host .exe's) without a DllMain -- needed so the relay window class is
// registered against the module that actually owns RelayWndProc.
HMODULE GetOwnModuleHandle() {
  HMODULE module = nullptr;
  GetModuleHandleExW(
      GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS |
          GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
      reinterpret_cast<LPCWSTR>(&RelayWndProc), &module);
  return module;
}

void EnsureRelayWindow() {
  if (g_relay_window != nullptr) return;
  HMODULE module = GetOwnModuleHandle();
  if (!g_wndclass_registered) {
    WNDCLASSEXW wc = {};
    wc.cbSize = sizeof(wc);
    wc.lpfnWndProc = RelayWndProc;
    wc.hInstance = module;
    wc.lpszClassName = kRelayWindowClassName;
    RegisterClassExW(&wc);
    g_wndclass_registered = true;
  }
  // HWND_MESSAGE: a message-only window -- no visual surface, never shown,
  // just an isolated message-queue endpoint tied to this (the UI) thread.
  g_relay_window =
      CreateWindowExW(0, kRelayWindowClassName, L"", 0, 0, 0, 0, 0,
                      HWND_MESSAGE, nullptr, module, nullptr);
}

// Kills the worklet's whole process tree on a NORMAL app quit (window
// close) -- flutter_pear-pfp, mirrors the macOS/Linux hosts' own shutdown
// hooks. Registered once (guarded by g_shutdown_hook_registered) against
// the app's real top-level window; WM_DESTROY fires once the window is
// already committed to closing, so this never blocks/vetoes a close the
// way hooking WM_CLOSE could. Always returns std::nullopt so this delegate
// never claims to have "handled" the message -- it only observes.
std::optional<LRESULT> OnTopLevelWindowProc(HWND hwnd, UINT message,
                                            WPARAM wparam, LPARAM lparam) {
  if (message == WM_DESTROY && g_worklet_process != nullptr) {
    TeardownWorkletState();
  }
  return std::nullopt;
}

// Quotes a single argument per the Windows command-line quoting rules (the
// documented inverse of CommandLineToArgvW's own parsing algorithm) -- both
// bundle_path and storage_dir are real filesystem paths that may contain
// spaces (confirmed necessary: a real account on this project's own test
// box has a display name with a space in it), so this can't be skipped.
std::wstring QuoteArg(const std::wstring &arg) {
  if (!arg.empty() && arg.find_first_of(L" \t\"") == std::wstring::npos) {
    return arg;
  }
  std::wstring result = L"\"";
  for (auto it = arg.begin();; ++it) {
    size_t backslashes = 0;
    while (it != arg.end() && *it == L'\\') {
      ++it;
      ++backslashes;
    }
    if (it == arg.end()) {
      result.append(backslashes * 2, L'\\');
      break;
    } else if (*it == L'"') {
      result.append(backslashes * 2 + 1, L'\\');
      result.push_back(L'"');
    } else {
      result.append(backslashes, L'\\');
      result.push_back(*it);
    }
  }
  result.push_back(L'"');
  return result;
}

// Runs [cmdline] (a literal Win32 command line, NOT shell-interpreted --
// build with QuoteArg for any path that might contain spaces) to
// completion, returning true only on a real zero exit code. Used for the
// two external tools flutter_pear-8f6's fetch needs (curl.exe, tar.exe --
// both built into Windows 10 1803+/Server 2019+, matching this project's
// already-implied minimum Windows version for Flutter desktop support).
bool RunToCompletion(std::wstring cmdline) {
  std::vector<wchar_t> cmdline_buf(cmdline.begin(), cmdline.end());
  cmdline_buf.push_back(L'\0');
  STARTUPINFOW startup_info = {};
  startup_info.cb = sizeof(startup_info);
  PROCESS_INFORMATION process_info = {};
  BOOL created =
      CreateProcessW(nullptr, cmdline_buf.data(), nullptr, nullptr, FALSE,
                     CREATE_NO_WINDOW, nullptr, nullptr, &startup_info,
                     &process_info);
  if (!created) return false;
  CloseHandle(process_info.hThread);
  WaitForSingleObject(process_info.hProcess, INFINITE);
  DWORD exit_code = 1;
  GetExitCodeProcess(process_info.hProcess, &exit_code);
  CloseHandle(process_info.hProcess);
  return exit_code == 0;
}

// Computes the SHA-256 hex digest of the file at [path], or an empty
// string on any failure. Windows CNG (bcrypt.h), not a shelled-out tool
// like RunToCompletion's callers -- unlike curl.exe/tar.exe (where only
// the exit CODE matters, so text-output brittleness isn't a concern), a
// checksum's exact digest value is safety-critical and worth avoiding
// another program's text-output format entirely.
std::wstring Sha256HexOfFile(const std::wstring &path) {
  std::wstring result;
  HANDLE file =
      CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr,
                 OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
  if (file == INVALID_HANDLE_VALUE) return result;

  BCRYPT_ALG_HANDLE alg = nullptr;
  BCRYPT_HASH_HANDLE hash = nullptr;
  if (BCryptOpenAlgorithmProvider(&alg, BCRYPT_SHA256_ALGORITHM, nullptr, 0) == 0 &&
      BCryptCreateHash(alg, &hash, nullptr, 0, nullptr, 0, 0) == 0) {
    std::vector<uint8_t> buffer(65536);
    DWORD bytes_read = 0;
    bool read_ok = true;
    for (;;) {
      if (!ReadFile(file, buffer.data(), static_cast<DWORD>(buffer.size()),
                    &bytes_read, nullptr)) {
        read_ok = false;
        break;
      }
      if (bytes_read == 0) break;
      if (BCryptHashData(hash, buffer.data(), bytes_read, 0) != 0) {
        read_ok = false;
        break;
      }
    }
    if (read_ok) {
      uint8_t digest[32];
      if (BCryptFinishHash(hash, digest, sizeof(digest), 0) == 0) {
        std::wostringstream oss;
        for (uint8_t b : digest) {
          oss << std::hex << std::setw(2) << std::setfill(L'0')
              << static_cast<int>(b);
        }
        result = oss.str();
      }
    }
  }
  if (hash != nullptr) BCryptDestroyHash(hash);
  if (alg != nullptr) BCryptCloseAlgorithmProvider(alg, 0);
  CloseHandle(file);
  return result;
}

// %LOCALAPPDATA%\flutter_pear\bare-runtime\<version>\bare.exe -- where a
// fetched `bare` runtime is cached, once per pinned version. Same
// storage-root decision as ResolveStorageDir below, just a different
// subdirectory. Versioned so bumping kBareRuntimeVersion naturally
// re-fetches instead of reusing a stale cached binary under the same path.
bool CachedBareRuntimePath(std::wstring *out_path) {
  wchar_t buf[MAX_PATH];
  DWORD len = GetEnvironmentVariableW(L"LOCALAPPDATA", buf, MAX_PATH);
  if (len == 0 || len >= MAX_PATH) return false;
  *out_path = std::wstring(buf, len) + L"\\flutter_pear\\bare-runtime\\" +
              kBareRuntimeVersion + L"\\bare.exe";
  return true;
}

// Downloads kBareRuntimeUpstreamUrl via curl.exe, verifies it against
// kBareRuntimeUpstreamSha256Hex BEFORE extracting anything, extracts just
// package/bin/bare.exe via tar.exe, and installs it at
// CachedBareRuntimePath(). Returns false (never fatal to the caller) on
// ANY failure -- ResolveBareRuntime falls back to PATH resolution via
// cmd.exe's own PATHEXT search, same as today.
//
// flutter_pear-8f6: mirrors the macOS/Linux hosts' identical mechanism;
// verified live on a real Windows 11 machine (VS2022 Community, MSVC
// 14.44) over SSH -- both the fetch-success and checksum-rejection paths,
// not just a local compile. A rejected/failed fetch falls back to the
// pre-existing `cmd.exe /c bare ...` PATH mechanism, whose own missing-bare
// case still surfaces as a generic WORKLET_CRASHED rather than a clean
// BARE_RUNTIME_MISSING (flutter_pear-a4p/-bhv's pre-flight fixes were
// scoped to macOS/Linux only) -- confirmed live, not a regression from
// this fetch mechanism.
bool FetchAndCacheBareRuntime(std::wstring *out_path) {
  wchar_t temp_path[MAX_PATH];
  DWORD temp_len = GetTempPathW(MAX_PATH, temp_path);
  if (temp_len == 0 || temp_len >= MAX_PATH) return false;
  wchar_t temp_dir_name[MAX_PATH];
  // The well-known GetTempFileNameW trick for a unique temp DIRECTORY name:
  // it creates a uniquely-named FILE, which is deleted and recreated as a
  // directory below -- simpler than pulling in a GUID/COM dependency just
  // for this.
  if (GetTempFileNameW(temp_path, L"fpb", 0, temp_dir_name) == 0) {
    return false;
  }
  std::wstring tmp_dir(temp_dir_name);
  DeleteFileW(tmp_dir.c_str());
  if (!CreateDirectoryW(tmp_dir.c_str(), nullptr)) return false;

  auto cleanup = [&]() {
    RunToCompletion(L"cmd.exe /c rmdir /s /q " + QuoteArg(tmp_dir));
  };

  std::wstring tarball_path = tmp_dir + L"\\bare-runtime.tgz";
  std::wstring curl_cmdline = L"curl.exe -sL --fail -o " +
      QuoteArg(tarball_path) + L" " + QuoteArg(kBareRuntimeUpstreamUrl);
  if (!RunToCompletion(curl_cmdline)) {
    cleanup();
    return false;
  }

  std::wstring actual_sha256 = Sha256HexOfFile(tarball_path);
  if (actual_sha256.empty() ||
      _wcsicmp(actual_sha256.c_str(), kBareRuntimeUpstreamSha256Hex) != 0) {
    cleanup();
    return false;
  }

  std::wstring tar_cmdline = L"tar.exe -xzf " + QuoteArg(tarball_path) +
      L" -C " + QuoteArg(tmp_dir) + L" package/bin/bare.exe";
  if (!RunToCompletion(tar_cmdline)) {
    cleanup();
    return false;
  }

  std::wstring extracted_binary = tmp_dir + L"\\package\\bin\\bare.exe";
  if (GetFileAttributesW(extracted_binary.c_str()) ==
      INVALID_FILE_ATTRIBUTES) {
    cleanup();
    return false;
  }

  std::wstring cache_path;
  if (!CachedBareRuntimePath(&cache_path)) {
    cleanup();
    return false;
  }
  size_t last_slash = cache_path.find_last_of(L'\\');
  if (last_slash == std::wstring::npos) {
    cleanup();
    return false;
  }
  std::wstring cache_dir = cache_path.substr(0, last_slash);
  if (!RunToCompletion(L"cmd.exe /c mkdir " + QuoteArg(cache_dir)) &&
      GetFileAttributesW(cache_dir.c_str()) == INVALID_FILE_ATTRIBUTES) {
    cleanup();
    return false;
  }
  // MoveFileExW with REPLACE_EXISTING, not a plain rename -- handles a
  // stale partial cache from an interrupted previous fetch, and (unlike a
  // raw MoveFileW) works across volumes if %TEMP% and %LOCALAPPDATA%
  // happen to be on different drives.
  if (!MoveFileExW(extracted_binary.c_str(), cache_path.c_str(),
                   MOVEFILE_REPLACE_EXISTING | MOVEFILE_COPY_ALLOWED)) {
    cleanup();
    return false;
  }

  cleanup();
  *out_path = cache_path;
  return true;
}

// Resolves the `bare` runtime for this run (flutter_pear-8f6): a
// previously-fetched, cached copy first (instant on every launch after the
// first), then a first-use fetch of the pinned npm-published binary,
// falling back to PATH resolution (today's `cmd.exe /c bare ...`
// mechanism, still handled by StartWorklet itself when this returns
// false) only if the fetch itself fails. Mirrors the macOS/Linux hosts'
// identically-named resolve functions.
bool ResolveBareRuntime(std::wstring *out_path) {
  std::wstring cache_path;
  if (CachedBareRuntimePath(&cache_path) &&
      GetFileAttributesW(cache_path.c_str()) != INVALID_FILE_ATTRIBUTES) {
    *out_path = cache_path;
    return true;
  }
  return FetchAndCacheBareRuntime(out_path);
}

// Resolves the bundled pear-end.bundle's absolute path -- Windows' build
// output is a flat, predictable layout (confirmed against a real build):
// <bundle_root>\<exe_name>.exe, with this plugin's OWN committed desktop
// asset tree installed (flutter_pear_bare-9ng, CMakeLists.txt's
// install(DIRECTORY...)) as a sibling of Flutter's own flutter_assets\,
// both under <bundle_root>\data\ -- NOT inside flutter_assets\ itself
// (flutter_pear-9ng: that tree is shared across every consuming app
// regardless of platform, which is the bug this moved away from).
bool ResolveBundlePath(std::wstring *out_path) {
  wchar_t exe_path[MAX_PATH];
  DWORD len = GetModuleFileNameW(nullptr, exe_path, MAX_PATH);
  if (len == 0 || len == MAX_PATH) return false;
  std::wstring path(exe_path, len);
  size_t last_slash = path.find_last_of(L'\\');
  if (last_slash == std::wstring::npos) return false;
  *out_path = path.substr(0, last_slash) +
             L"\\data\\flutter_pear_bare_desktop\\" + kBundleAssetSubpath;
  return true;
}

// %LOCALAPPDATA% -- the Windows analogue of macOS's Application Support /
// Linux's XDG data dir / Android's private filesDir (Eng2 decision 35:
// never a cloud-synced location). Deliberately NOT %APPDATA% (Roaming),
// which Windows explicitly designs to roam across machines in domain
// environments -- exactly the "a sync/restore forks a Hypercore writer key
// onto a second device" failure mode this decision exists to avoid.
//
// Per app (flutter_pear-3p1): %LOCALAPPDATA% is shared by every app of the
// user, so a bare "flutter_pear" folder there made every flutter_pear app
// open the same pear-corestore (the second one failed with
// STORAGE_UNAVAILABLE). The executable's name without ".exe" gives each app
// its own store: %LOCALAPPDATA%\<exe name>\flutter_pear. The bare-runtime
// cache (CachedBareRuntimePath) stays shared.
bool ResolveStorageDir(std::wstring *out_dir) {
  wchar_t buf[MAX_PATH];
  DWORD len = GetEnvironmentVariableW(L"LOCALAPPDATA", buf, MAX_PATH);
  if (len == 0 || len >= MAX_PATH) return false;

  wchar_t exe_path[MAX_PATH];
  DWORD exe_len = GetModuleFileNameW(nullptr, exe_path, MAX_PATH);
  if (exe_len == 0 || exe_len == MAX_PATH) return false;
  std::wstring exe_name(exe_path, exe_len);
  size_t last_slash = exe_name.find_last_of(L'\\');
  if (last_slash != std::wstring::npos) exe_name = exe_name.substr(last_slash + 1);
  size_t dot = exe_name.find_last_of(L'.');
  if (dot != std::wstring::npos && dot > 0) exe_name = exe_name.substr(0, dot);
  if (exe_name.empty()) exe_name = L"flutter_pear_app";

  std::wstring app_dir = std::wstring(buf, len) + L"\\" + exe_name;
  std::wstring dir = app_dir + L"\\flutter_pear";
  for (const std::wstring &d : {app_dir, dir}) {
    if (!CreateDirectoryW(d.c_str(), nullptr) &&
        GetLastError() != ERROR_ALREADY_EXISTS) {
      return false;
    }
  }
  *out_dir = dir;
  return true;
}

// Returns true if this call reattached to an already-running worklet,
// false if it booted a fresh one. `error` is set (non-empty) on failure.
bool StartWorklet(const std::wstring &bundle_path_arg, std::wstring *error) {
  if (g_worklet_process != nullptr) {
    // Hot-restart safe: Dart state resets but the subprocess (and its
    // reader/waiter threads) keep running -- g_current_plugin is updated by
    // the caller before this returns, so the next posted message routes to
    // the NEW plugin instance. Nothing else needs re-arming (unlike the
    // async-I/O hosts): the reader thread never stopped.
    return true;
  }

  std::wstring bundle_path = bundle_path_arg;
  if (bundle_path.empty()) {
    if (!ResolveBundlePath(&bundle_path)) {
      *error = L"could not resolve this executable's own path";
      return false;
    }
    if (GetFileAttributesW(bundle_path.c_str()) == INVALID_FILE_ATTRIBUTES) {
      *error = L"could not resolve the bundled " +
               std::wstring(kBundleAssetSubpath) + L" asset";
      return false;
    }
  }

  std::wstring storage_dir;
  if (!ResolveStorageDir(&storage_dir)) {
    *error = L"could not create the storage directory under %LOCALAPPDATA%";
    return false;
  }

  // Piped stdio for the child (cmd.exe, and everything it spawns -- see the
  // class-level comment for why this is a 3-process chain on Windows). The
  // child-side handles must be inheritable; the parent-side ones must NOT
  // be, so they aren't leaked into unrelated future child processes.
  SECURITY_ATTRIBUTES sa = {};
  sa.nLength = sizeof(sa);
  sa.bInheritHandle = TRUE;
  HANDLE child_stdin_read = nullptr, parent_stdin_write = nullptr;
  HANDLE parent_stdout_read = nullptr, child_stdout_write = nullptr;
  if (!CreatePipe(&child_stdin_read, &parent_stdin_write, &sa, 0) ||
      !CreatePipe(&parent_stdout_read, &child_stdout_write, &sa, 0)) {
    *error = L"could not create stdio pipes for the worklet subprocess";
    return false;
  }
  SetHandleInformation(parent_stdin_write, HANDLE_FLAG_INHERIT, 0);
  SetHandleInformation(parent_stdout_read, HANDLE_FLAG_INHERIT, 0);

  // ResolveBareRuntime (flutter_pear-8f6) prefers a fetched/cached bare.exe
  // over PATH, so end users don't need `bare` preinstalled; when that
  // fails (fetch failed AND nothing cached), fall back to the ORIGINAL
  // `cmd.exe /c bare ...` behavior -- letting cmd.exe do PATHEXT
  // resolution is the SAME code path a real `bare <args>` typed at a
  // prompt takes, so it correctly finds whatever shape a given machine's
  // npm install produced (bare.cmd, bare.ps1, or a native bare.exe)
  // without this host having to hardcode npm's own internal package
  // layout. Either way the command token is quoted the same way
  // (QuoteArg), so %* inside bare.cmd's own PATH-resolved case still
  // reproduces each argument's ORIGINAL quoting as received (documented
  // batch-file behavior) -- explicit quoting survives the whole chain
  // intact even for paths containing spaces.
  std::wstring bare_runtime_path;
  std::wstring bare_command = ResolveBareRuntime(&bare_runtime_path)
      ? QuoteArg(bare_runtime_path)
      : L"bare";
  std::wstring cmdline = L"cmd.exe /c " + bare_command + L" " +
                        QuoteArg(bundle_path) + L" " + QuoteArg(storage_dir);
  std::vector<wchar_t> cmdline_buf(cmdline.begin(), cmdline.end());
  cmdline_buf.push_back(L'\0');

  STARTUPINFOW startup_info = {};
  startup_info.cb = sizeof(startup_info);
  startup_info.dwFlags = STARTF_USESTDHANDLES;
  startup_info.hStdInput = child_stdin_read;
  startup_info.hStdOutput = child_stdout_write;
  // Inherit real stderr (not piped) -- pear-end's own uncaughtException/
  // unhandledRejection handler already reports crashes over the IPC data
  // channel itself; stderr is a debugging convenience, not a signal this
  // host parses (matches every other desktop host).
  startup_info.hStdError = GetStdHandle(STD_ERROR_HANDLE);

  PROCESS_INFORMATION process_info = {};
  // CREATE_SUSPENDED: so this process can be assigned to the Job Object
  // below BEFORE it (or anything it spawns) starts running -- otherwise
  // there's a real race where cmd.exe could spawn node.exe before the job
  // assignment lands, and that grandchild would escape the job.
  // CREATE_NO_WINDOW: this is a background worklet, no console should ever
  // flash on screen.
  BOOL created = CreateProcessW(
      nullptr, cmdline_buf.data(), nullptr, nullptr, /*bInheritHandles=*/TRUE,
      CREATE_SUSPENDED | CREATE_NO_WINDOW, nullptr, storage_dir.c_str(),
      &startup_info, &process_info);
  CloseHandle(child_stdin_read);
  CloseHandle(child_stdout_write);
  if (!created) {
    CloseHandle(parent_stdin_write);
    CloseHandle(parent_stdout_read);
    *error = L"the `bare` runtime was not found, or failed to start";
    return false;
  }

  HANDLE job = CreateJobObjectW(nullptr, nullptr);
  if (job != nullptr) {
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = {};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits,
                            sizeof(limits));
    AssignProcessToJobObject(job, process_info.hProcess);
  }
  ResumeThread(process_info.hThread);
  CloseHandle(process_info.hThread);

  int active_generation = g_worklet_generation + 1;
  g_worklet_process = process_info.hProcess;
  g_worklet_job = job;
  g_worklet_stdin_write = parent_stdin_write;
  g_worklet_generation = active_generation;

  EnsureRelayWindow();
  std::thread(ReaderThreadMain, parent_stdout_read, active_generation)
      .detach();
  HANDLE waiter_process = nullptr;
  if (DuplicateHandle(GetCurrentProcess(), process_info.hProcess,
                      GetCurrentProcess(), &waiter_process, 0, FALSE,
                      DUPLICATE_SAME_ACCESS)) {
    std::thread(WaiterThreadMain, waiter_process, active_generation)
        .detach();
  }
  return false;
}

}  // namespace

// static
void FlutterPearBarePlugin::RegisterWithRegistrar(
    flutter::PluginRegistrarWindows *registrar) {
  auto control_channel =
      std::make_unique<flutter::MethodChannel<flutter::EncodableValue>>(
          registrar->messenger(), "flutter_pear_bare/control",
          &flutter::StandardMethodCodec::GetInstance());
  auto ipc_channel = std::make_unique<
      flutter::BasicMessageChannel<flutter::EncodableValue>>(
      registrar->messenger(), "flutter_pear_bare/ipc",
      &flutter::StandardMessageCodec::GetInstance());

  auto plugin = std::make_unique<FlutterPearBarePlugin>(
      std::move(control_channel), std::move(ipc_channel));
  g_current_plugin = plugin.get();

  auto *control_channel_ptr = plugin->control_channel();
  control_channel_ptr->SetMethodCallHandler(
      [plugin_pointer = plugin.get()](const auto &call, auto result) {
        plugin_pointer->HandleMethodCall(call, std::move(result));
      });

  if (!g_shutdown_hook_registered) {
    registrar->RegisterTopLevelWindowProcDelegate(OnTopLevelWindowProc);
    g_shutdown_hook_registered = true;
  }

  registrar->AddPlugin(std::move(plugin));
}

FlutterPearBarePlugin::FlutterPearBarePlugin(
    std::unique_ptr<flutter::MethodChannel<flutter::EncodableValue>>
        control_channel,
    std::unique_ptr<flutter::BasicMessageChannel<flutter::EncodableValue>>
        ipc_channel)
    : control_channel_(std::move(control_channel)),
      ipc_channel_(std::move(ipc_channel)) {
  ipc_channel_->SetMessageHandler(
      [this](const flutter::EncodableValue &message, const auto &reply) {
        if (const auto *bytes =
                std::get_if<std::vector<uint8_t>>(&message)) {
          if (g_worklet_stdin_write != nullptr) {
            DWORD written = 0;
            WriteFile(g_worklet_stdin_write, bytes->data(),
                     static_cast<DWORD>(bytes->size()), &written, nullptr);
          }
        }
        reply(flutter::EncodableValue());
      });
}

FlutterPearBarePlugin::~FlutterPearBarePlugin() {
  attached = false;
  if (g_current_plugin == this) g_current_plugin = nullptr;
}

void FlutterPearBarePlugin::HandleMethodCall(
    const flutter::MethodCall<flutter::EncodableValue> &method_call,
    std::unique_ptr<flutter::MethodResult<flutter::EncodableValue>> result) {
  const std::string &method = method_call.method_name();

  if (method == "start") {
    std::wstring bundle_path_arg;
    if (const auto *args =
            std::get_if<flutter::EncodableMap>(method_call.arguments())) {
      auto it = args->find(flutter::EncodableValue("bundlePath"));
      if (it != args->end()) {
        if (const auto *s = std::get_if<std::string>(&it->second)) {
          bundle_path_arg = Utf8ToWide(*s);
        }
      }
    }
    g_current_plugin = this;
    std::wstring error;
    bool reattached = StartWorklet(bundle_path_arg, &error);
    if (!error.empty()) {
      result->Error("worklet_start_failed", WideToUtf8(error));
    } else {
      flutter::EncodableMap response;
      response[flutter::EncodableValue("reattached")] =
          flutter::EncodableValue(reattached);
      response[flutter::EncodableValue("generationId")] =
          flutter::EncodableValue(static_cast<int32_t>(g_worklet_generation));
      result->Success(flutter::EncodableValue(response));
    }
  } else if (method == "suspend" || method == "resume") {
    // Deliberate no-op (flutter_pear-pfp), same rationale as macOS/Linux:
    // desktop has no OS-imposed background execution limit, so there is
    // nothing to pause -- ack rather than not-implemented so Dart's own
    // no-op-safe suspend()/resume() doesn't throw calling these.
    result->Success();
  } else if (method == "terminate") {
    TeardownWorkletState();
    result->Success();
  } else {
    result->NotImplemented();
  }
}

}  // namespace flutter_pear_bare
