import Foundation
import Security
import CryptoKit
import IOKit
import Darwin

func nativeBundleHasValidSignature() -> Bool {
    guard Bundle.main.bundleURL.pathExtension == "app" else { return false }
    var code: SecStaticCode?
    guard SecStaticCodeCreateWithPath(Bundle.main.bundleURL as CFURL, SecCSFlags(), &code) == errSecSuccess,
          let code = code else { return false }
    return SecStaticCodeCheckValidity(code, SecCSFlags(rawValue: kSecCSStrictValidate | kSecCSCheckAllArchitectures | kSecCSCheckNestedCode), nil) == errSecSuccess
}

// The helper returns secrets to the app's backend, not to arbitrary programs
// invoking the signed executable. Verify the actual OS process ancestry; an
// environment variable or caller-supplied PID is not authentication.
func providerKeychainCallerIsBackend() -> Bool {
    // Validate sealed resources too: checking only the executable's identity
    // would allow a modified bundled backend to ask the trusted helper for keys.
    guard nativeBundleHasValidSignature() else { return false }
    func processPath(_ pid: pid_t) -> String? {
        // PROC_PIDPATHINFO_MAXSIZE is a C expression macro, not imported by Swift.
        var buffer = [CChar](repeating: 0, count: 4 * Int(MAXPATHLEN))
        guard proc_pidpath(pid, &buffer, UInt32(buffer.count)) > 0 else { return nil }
        return URL(fileURLWithPath: String(cString: buffer)).resolvingSymlinksInPath().path
    }
    let backend = getppid()
    var info = proc_bsdinfo()
    guard proc_pidinfo(backend, PROC_PIDTBSDINFO, 0, &info, Int32(MemoryLayout<proc_bsdinfo>.size)) == Int32(MemoryLayout<proc_bsdinfo>.size),
          let executable = Bundle.main.executableURL?.resolvingSymlinksInPath().path,
          let parentPath = processPath(pid_t(info.pbi_ppid)), parentPath == executable,
          let backendPath = processPath(backend) else { return false }
    let bundledNode = Bundle.main.bundleURL.appendingPathComponent("Contents/Resources/node").resolvingSymlinksInPath().path
    // Packaged builds accept only their bundled runtime. Development bundles
    // may use a host Node, but still require the native app as its real parent.
    if FileManager.default.fileExists(atPath: bundledNode) { return backendPath == bundledNode }
    return URL(fileURLWithPath: backendPath).lastPathComponent == "node"
}

// Provider records live in the OS Keychain. A stable Developer ID signature lets
// updates retain the app's access identity. No new device-derived vault writes.
protocol ProviderSecretStore {
    func read(_ account: String) -> (OSStatus, Data?)
    func write(_ account: String, _ data: Data) -> OSStatus
    func delete(_ account: String) -> OSStatus
}

struct SystemProviderSecretStore: ProviderSecretStore {
    private func query(_ account: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: "local.g0dc0d3.providers.v2",
         kSecAttrAccount as String: account,
         kSecAttrSynchronizable as String: false]
    }
    func read(_ account: String) -> (OSStatus, Data?) {
        var request = query(account)
        request[kSecReturnData as String] = true
        request[kSecMatchLimit as String] = kSecMatchLimitOne
        // Background restore must not repeatedly prompt after a development rebuild.
        request[kSecUseAuthenticationUI as String] = kSecUseAuthenticationUIFail
        var value: CFTypeRef?
        let status = SecItemCopyMatching(request as CFDictionary, &value)
        return (status, value as? Data)
    }
    func write(_ account: String, _ data: Data) -> OSStatus {
        var trusted: SecTrustedApplication?
        guard SecTrustedApplicationCreateFromPath(nil, &trusted) == errSecSuccess, let app = trusted else { return errSecAuthFailed }
        var access: SecAccess?
        let status = SecAccessCreate("G0DM0D3 provider credentials" as CFString, [app] as CFArray, &access)
        guard status == errSecSuccess, let access = access else { return status }
        // Explicit reconnect refreshes trust for the current executable as well
        // as the value. A changed signing identity may still require OS consent.
        // Never delete the existing credential when authorization fails.
        let attributes: [String: Any] = [kSecValueData as String: data, kSecAttrAccess as String: access]
        let update = SecItemUpdate(query(account) as CFDictionary, attributes as CFDictionary)
        if update != errSecItemNotFound { return update }
        var request = query(account)
        request.merge(attributes) { _, new in new }
        return SecItemAdd(request as CFDictionary, nil)
    }
    func delete(_ account: String) -> OSStatus { SecItemDelete(query(account) as CFDictionary) }
}

private func hardwarePlatformUUID() -> String? {
    let service = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching("IOPlatformExpertDevice"))
    defer { if service != 0 { IOObjectRelease(service) } }
    guard service != 0 else { return nil }
    return IORegistryEntryCreateCFProperty(service, "IOPlatformUUID" as CFString, kCFAllocatorDefault, 0)?.takeRetainedValue() as? String
}

private func legacyVaultDirectory() -> URL {
    let base: URL
    if let dir = ProcessInfo.processInfo.environment["G0D_DATA_DIR"], !dir.isEmpty {
        base = URL(fileURLWithPath: dir, isDirectory: true)
    } else {
        base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("G0DC0D3", isDirectory: true)
    }
    return base.appendingPathComponent(".vault", isDirectory: true)
}

// Open the directory and its entries without following symlinks. Only legacy
// read/migration uses the hardware UUID; successful writes always use Keychain.
private func legacyVaultFD(_ dir: URL) -> Int32 {
    let fd = open(dir.path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)
    guard fd >= 0 else { return -1 }
    var st = stat()
    guard fstat(fd, &st) == 0, st.st_uid == getuid(), (st.st_mode & 0o077) == 0 else { close(fd); return -1 }
    return fd
}
private func legacyBytes(_ dirFD: Int32, _ name: String, max: Int) -> Data? {
    let fd = openat(dirFD, name, O_RDONLY | O_NOFOLLOW)
    guard fd >= 0 else { return nil }
    defer { close(fd) }
    var st = stat()
    guard fstat(fd, &st) == 0, (st.st_mode & S_IFMT) == S_IFREG, st.st_uid == getuid(), (st.st_mode & 0o077) == 0, st.st_size <= max else { return nil }
    let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: false)
    return handle.readData(ofLength: max + 1)
}

func providerKeychain(_ arguments: [String], store: ProviderSecretStore = SystemProviderSecretStore(), legacyDirectory: URL? = nil, output: (Data) -> Void = { FileHandle.standardOutput.write($0) }, input: () -> Data = { FileHandle.standardInput.readData(ofLength: 16385) }) -> Int32 {
    guard arguments.count == 4,
          arguments[3].range(of: #"^[0-9a-f]{64}\.(venice|openrouter|anthropic|openai|xai|gemini|meta|nous|(local|mcp)_[0-9a-f]{32})$"#, options: .regularExpression) != nil
    else { return 2 }
    let account = arguments[3]
    let directory = legacyDirectory ?? legacyVaultDirectory()
    let filename = "\(account).enc"
    func removeLegacy() -> Bool {
        let fd = legacyVaultFD(directory)
        if fd < 0 { return !FileManager.default.fileExists(atPath: directory.path) }
        defer { close(fd) }
        return unlinkat(fd, filename, 0) == 0 || errno == ENOENT
    }
    switch arguments[2] {
    case "read":
        let (status, value) = store.read(account)
        if status == errSecSuccess, let data = value, data.count <= 16384 {
            // Recover a prior migration that stored successfully but could not
            // read back at the time (for example, the Keychain was locked).
            guard removeLegacy() else { return 1 }
            output(data); return 0
        }
        guard status == errSecItemNotFound else { return 1 }
        let fd = legacyVaultFD(directory)
        if fd < 0 { return FileManager.default.fileExists(atPath: directory.path) ? 1 : 0 }
        defer { close(fd) }
        var st = stat()
        if fstatat(fd, filename, &st, AT_SYMLINK_NOFOLLOW) != 0 { return errno == ENOENT ? 0 : 1 }
        guard let uuid = hardwarePlatformUUID(),
              let salt = legacyBytes(fd, ".salt", max: 32), salt.count == 32,
              let combined = legacyBytes(fd, filename, max: 16412),
              let box = try? AES.GCM.SealedBox(combined: combined) else { return 1 }
        let key = HKDF<SHA256>.deriveKey(inputKeyMaterial: SymmetricKey(data: Data(uuid.utf8)), salt: salt, info: Data("local.g0dc0d3.vault.v1:\(account)".utf8), outputByteCount: 32)
        guard let plain = try? AES.GCM.open(box, using: key), plain.count <= 16384,
              store.write(account, plain) == errSecSuccess else { return 1 }
        let (verified, restored) = store.read(account)
        guard verified == errSecSuccess, restored == plain else { return 1 }
        // Delete only after durable storage and a successful read-back.
        guard unlinkat(fd, filename, 0) == 0 else { return 1 }
        output(plain)
        return 0
    case "write":
        let data = input()
        guard !data.isEmpty, data.count <= 16384 else { return 2 }
        guard store.write(account, data) == errSecSuccess else { return 1 }
        let (verified, restored) = store.read(account)
        guard verified == errSecSuccess, restored == data, removeLegacy() else { return 1 }
        return 0
    case "delete":
        let status = store.delete(account)
        guard status == errSecSuccess || status == errSecItemNotFound else { return 1 }
        return removeLegacy() ? 0 : 1
    default: return 2
    }
}
