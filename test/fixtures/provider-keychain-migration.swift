import Foundation
import Security
import CryptoKit
import IOKit
import Darwin

// Test-binary-only replacements: exercise the production write path without
// reading or changing the login Keychain. Access objects remain real OS objects.
private var updateResult: OSStatus = errSecSuccess
private var updatedAttributes: [String: Any] = [:]
private var addedAttributes: [String: Any] = [:]
func SecItemUpdate(_ query: CFDictionary, _ attributes: CFDictionary) -> OSStatus {
    updatedAttributes = attributes as! [String: Any]
    return updateResult
}
func SecItemAdd(_ attributes: CFDictionary, _ result: UnsafeMutablePointer<CFTypeRef?>?) -> OSStatus {
    addedAttributes = attributes as! [String: Any]
    return errSecSuccess
}
func SecItemDelete(_ query: CFDictionary) -> OSStatus {
    preconditionFailure("Reconnect must not delete existing credentials")
}
func SecItemCopyMatching(_ query: CFDictionary, _ result: UnsafeMutablePointer<CFTypeRef?>?) -> OSStatus {
    preconditionFailure("This fixture must never read the login Keychain")
}

private func checkReconnectAccess() {
    let store = SystemProviderSecretStore()
    let secret = Data("SYNTHETIC_RECONNECTED_RECORD".utf8)
    precondition(store.write("fixture", secret) == errSecSuccess)
    precondition(updatedAttributes[kSecValueData as String] as? Data == secret)
    precondition(addedAttributes.isEmpty, "Reconnect updates in place")
    guard let rawAccess = updatedAttributes[kSecAttrAccess as String] else {
        preconditionFailure("Reconnect must refresh the access list as well as the value")
    }
    let access = rawAccess as! SecAccess
    var acls: CFArray?
    precondition(SecAccessCopyACLList(access, &acls) == errSecSuccess)
    let decryptACLs = (acls as! [SecACL]).filter {
        (SecACLCopyAuthorizations($0) as! [String]).contains(kSecACLAuthorizationDecrypt as String)
    }
    precondition(!decryptACLs.isEmpty)
    for acl in decryptACLs {
        var apps: CFArray?
        var description: CFString?
        var prompt = SecKeychainPromptSelector()
        precondition(SecACLCopyContents(acl, &apps, &description, &prompt) == errSecSuccess)
        let trusted = apps as! [SecTrustedApplication]
        precondition(trusted.count == 1, "Never grant credential access to all applications")
        var current: SecTrustedApplication?
        var expectedData: CFData?
        var actualData: CFData?
        precondition(SecTrustedApplicationCreateFromPath(nil, &current) == errSecSuccess)
        precondition(SecTrustedApplicationCopyData(current!, &expectedData) == errSecSuccess)
        precondition(SecTrustedApplicationCopyData(trusted[0], &actualData) == errSecSuccess)
        precondition(actualData as Data? == expectedData as Data?, "Trust the current executable")
    }
    updateResult = errSecAuthFailed
    precondition(store.write("fixture", secret) == errSecAuthFailed && addedAttributes.isEmpty,
                 "Authorization failure must not fall back to replacing the existing credential")
    updateResult = errSecItemNotFound
    precondition(store.write("fixture", secret) == errSecSuccess)
    precondition(addedAttributes[kSecValueData as String] as? Data == secret)
    precondition(addedAttributes[kSecAttrAccess as String] != nil, "New credentials also carry an access list")
}

final class FakeSecrets: ProviderSecretStore {
    var records: [String: Data] = [:]
    var failWrites = false
    var failReadBack = false
    func read(_ account: String) -> (OSStatus, Data?) {
        if failReadBack && records[account] != nil { return (errSecAuthFailed, nil) }
        return records[account].map { (errSecSuccess, $0) } ?? (errSecItemNotFound, nil)
    }
    func write(_ account: String, _ data: Data) -> OSStatus {
        if failWrites { return errSecAuthFailed }
        records[account] = data
        return errSecSuccess
    }
    func delete(_ account: String) -> OSStatus { records.removeValue(forKey: account); return errSecSuccess }
}

@main struct MigrationTests {
    static func main() throws {
        if CommandLine.arguments[1] == "--expect-invalid-bundle" {
            precondition(!nativeBundleHasValidSignature() && !providerKeychainCallerIsBackend(), "Modified resources cannot reach the credential helper")
            return
        }
        if CommandLine.arguments[1] == "--check-caller" {
            exit(providerKeychainCallerIsBackend() ? 0 : 1)
        }
        checkReconnectAccess()
        let root = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
        let vault = root.appendingPathComponent(".vault", isDirectory: true)
        let account = String(repeating: "a", count: 64) + ".openai"
        let secret = Data("SYNTHETIC_PROVIDER_RECORD".utf8)
        let store = FakeSecrets()
        var output = Data()
        func call(_ operation: String) -> Int32 {
            providerKeychain(["test", "--provider-keychain", operation, account], store: store, legacyDirectory: vault, output: { output = $0 }, input: { secret })
        }
        precondition(!providerKeychainCallerIsBackend(), "An unrelated process cannot use the secret-returning helper")
        // Exercise the legitimate native-app -> Node -> native-helper ancestry.
        let backend = Process()
        backend.executableURL = URL(fileURLWithPath: CommandLine.arguments[2])
        backend.arguments = ["-e", "require('node:child_process').execFileSync(process.argv[1], ['--check-caller'])", Bundle.main.executableURL!.path]
        try backend.run(); backend.waitUntilExit()
        precondition(backend.terminationStatus == 0, "The actual backend ancestry must be authorized")
        precondition(call("write") == 0 && store.records[account] == secret)
        precondition(!FileManager.default.fileExists(atPath: vault.path), "New writes must not create a legacy vault")
        precondition(call("read") == 0 && output == secret)
        precondition(call("delete") == 0 && store.records.isEmpty)

        let localAccount = String(repeating: "a", count: 64) + ".local_" + String(repeating: "b", count: 32)
        precondition(providerKeychain(["test", "--provider-keychain", "write", localAccount], store: store, legacyDirectory: vault, input: { secret }) == 0)
        precondition(store.records[localAccount] == secret)
        precondition(providerKeychain(["test", "--provider-keychain", "delete", localAccount], store: store, legacyDirectory: vault) == 0)
        precondition(providerKeychain(["test", "--provider-keychain", "write", localAccount + "x"], store: store, legacyDirectory: vault, input: { secret }) == 2)
        let mcpAccount = String(repeating: "a", count: 64) + ".mcp_" + String(repeating: "c", count: 32)
        precondition(providerKeychain(["test", "--provider-keychain", "write", mcpAccount], store: store, legacyDirectory: vault, input: { secret }) == 0)
        precondition(store.records[mcpAccount] == secret)
        precondition(providerKeychain(["test", "--provider-keychain", "delete", mcpAccount], store: store, legacyDirectory: vault) == 0)
        precondition(providerKeychain(["test", "--provider-keychain", "write", mcpAccount + "x"], store: store, legacyDirectory: vault, input: { secret }) == 2)

        try FileManager.default.createDirectory(at: vault, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let service = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching("IOPlatformExpertDevice"))
        defer { IOObjectRelease(service) }
        let uuid = IORegistryEntryCreateCFProperty(service, "IOPlatformUUID" as CFString, kCFAllocatorDefault, 0)!.takeRetainedValue() as! String
        let salt = Data(repeating: 7, count: 32)
        let key = HKDF<SHA256>.deriveKey(inputKeyMaterial: SymmetricKey(data: Data(uuid.utf8)), salt: salt, info: Data("local.g0dc0d3.vault.v1:\(account)".utf8), outputByteCount: 32)
        let sealed = try AES.GCM.seal(secret, using: key).combined!
        let record = vault.appendingPathComponent(account + ".enc")
        try salt.write(to: vault.appendingPathComponent(".salt"))
        chmod(vault.appendingPathComponent(".salt").path, 0o600)
        try sealed.write(to: record); chmod(record.path, 0o600)

        store.failWrites = true; output = Data()
        precondition(call("read") == 1 && output.isEmpty)
        let retained = try Data(contentsOf: record)
        precondition(retained == sealed, "Failed migration preserves the original")
        store.failWrites = false; store.failReadBack = true
        precondition(call("read") == 1 && FileManager.default.fileExists(atPath: record.path))
        store.failReadBack = false
        precondition(call("read") == 0 && !FileManager.default.fileExists(atPath: record.path), "Retry completes a migration whose read-back previously failed")
        store.records.removeAll()
        try sealed.write(to: record); chmod(record.path, 0o600)
        precondition(call("read") == 0 && output == secret && store.records[account] == secret)
        precondition(!FileManager.default.fileExists(atPath: record.path), "Migration removes legacy ciphertext only after verified Keychain storage")
        precondition(call("delete") == 0)

        try FileManager.default.createSymbolicLink(at: record, withDestinationURL: vault.appendingPathComponent(".salt"))
        output = Data()
        precondition(call("read") == 1 && output.isEmpty && store.records.isEmpty, "Legacy migration rejects a symlink")
        print("Keychain reconnect, migration, failure recovery, helper authorization and symlink checks passed")
    }
}
