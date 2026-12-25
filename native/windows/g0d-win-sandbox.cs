// Native Windows OS Sandbox (Win32 AppContainer + JobObject + Protected DACL + WFP Network Isolation),
// DPAPI User-Bound Credential Vault, and Sleep-Prevention helper for G0DM0D3 / G0DC0D3.
// Zero external dependencies: compiles with stock Windows csc.exe (.NET Framework 4.x) or dotnet SDK.
using System;
using System.Collections;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;

namespace G0DWinSandbox
{
    internal static class Program
    {
        // --- Win32 AppContainer & Security P/Invoke ---
        [DllImport("userenv.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern int CreateAppContainerProfile(
            string pszAppContainerName,
            string pszDisplayName,
            string pszDescription,
            IntPtr pCapabilities,
            uint dwCapabilityCount,
            out IntPtr ppSidAppContainerSid);

        [DllImport("userenv.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern int DeleteAppContainerProfile(string pszAppContainerName);

        [DllImport("firewallapi.dll", SetLastError = true)]
        private static extern uint NetworkIsolationGetAppContainerConfig(
            out uint pdwNumPublicAppCs,
            out IntPtr appContainerSids);

        [DllImport("firewallapi.dll", SetLastError = true)]
        private static extern uint NetworkIsolationSetAppContainerConfig(
            uint dwNumPublicAppCs,
            IntPtr appContainerSids);

        [DllImport("kernelbase.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool DeriveCapabilitySidsFromName(
            string CapName,
            out IntPtr CapabilityGroupSids,
            out uint CapabilityGroupSidCount,
            out IntPtr CapabilitySids,
            out uint CapabilitySidCount);

        [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern uint GetNamedSecurityInfoW(
            string pObjectName, int ObjectType, uint SecurityInfo,
            out IntPtr ppsidOwner, out IntPtr ppsidGroup, out IntPtr ppDacl, out IntPtr ppSacl,
            out IntPtr ppSecurityDescriptor);

        [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern uint SetNamedSecurityInfoW(
            string pObjectName, int ObjectType, uint SecurityInfo,
            IntPtr psidOwner, IntPtr psidGroup, IntPtr pDacl, IntPtr pSacl);

        [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(
            string StringSecurityDescriptor, uint StringSDRevision,
            out IntPtr SecurityDescriptor, out uint SecurityDescriptorSize);

        [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool ConvertSecurityDescriptorToStringSecurityDescriptorW(
            IntPtr SecurityDescriptor, uint RequestedStringSDRevision,
            uint SecurityInformation, out IntPtr StringSecurityDescriptor,
            out uint StringSecurityDescriptorLen);

        [DllImport("advapi32.dll", SetLastError = true)]
        private static extern bool GetSecurityDescriptorSacl(
            IntPtr pSecurityDescriptor, out bool lpbSaclPresent, out IntPtr pSacl, out bool lpbSaclDefaulted);

        [DllImport("advapi32.dll", SetLastError = true)]
        private static extern IntPtr FreeSid(IntPtr pSid);

        [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool ConvertSidToStringSid(IntPtr Sid, out IntPtr StringSid);

        [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool ConvertStringSidToSid(string StringSid, out IntPtr Sid);

        [DllImport("advapi32.dll", SetLastError = true)]
        private static extern bool EqualSid(IntPtr pSid1, IntPtr pSid2);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr LocalFree(IntPtr hMem);

        // --- Process, Pipes & Attribute List ---
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool InitializeProcThreadAttributeList(
            IntPtr lpAttributeList, int dwAttributeCount, int dwFlags, ref IntPtr lpSize);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool UpdateProcThreadAttribute(
            IntPtr lpAttributeList, uint dwFlags, IntPtr Attribute,
            IntPtr lpValue, IntPtr cbSize, IntPtr lpPreviousValue, IntPtr lpReturnSize);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern void DeleteProcThreadAttributeList(IntPtr lpAttributeList);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CreatePipe(
            out IntPtr hReadPipe, out IntPtr hWritePipe, ref SECURITY_ATTRIBUTES lpPipeAttributes, uint nSize);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern IntPtr CreateFileW(
            string lpFileName, uint dwDesiredAccess, uint dwShareMode,
            ref SECURITY_ATTRIBUTES lpSecurityAttributes, uint dwCreationDisposition,
            uint dwFlagsAndAttributes, IntPtr hTemplateFile);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetHandleInformation(IntPtr hObject, uint dwMask, uint dwFlags);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool CreateProcessW(
            string lpApplicationName,
            string lpCommandLine,
            IntPtr lpProcessAttributes,
            IntPtr lpThreadAttributes,
            bool bInheritHandles,
            uint dwCreationFlags,
            IntPtr lpEnvironment,
            string lpCurrentDirectory,
            ref STARTUPINFOEX lpStartupInfo,
            out PROCESS_INFORMATION lpProcessInformation);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern uint ResumeThread(IntPtr hThread);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CloseHandle(IntPtr hObject);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool ReadFile(
            IntPtr hFile, byte[] lpBuffer, uint nNumberOfBytesToRead,
            out uint lpNumberOfBytesRead, IntPtr lpOverlapped);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool WriteFile(
            IntPtr hFile, byte[] lpBuffer, uint nNumberOfBytesToWrite,
            out uint lpNumberOfBytesWritten, IntPtr lpOverlapped);

        // --- Win32 Job Objects ---
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetInformationJobObject(
            IntPtr hJob, int infoType, IntPtr lpJobObjectInfo, uint cbJobObjectInfoLength);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool TerminateJobObject(IntPtr hJob, uint uExitCode);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);

        [DllImport("advapi32.dll", SetLastError = true)]
        private static extern bool OpenProcessToken(IntPtr process, uint desiredAccess, out IntPtr token);

        [DllImport("advapi32.dll", SetLastError = true)]
        private static extern bool GetTokenInformation(IntPtr token, int informationClass,
            out int information, int informationLength, out int returnLength);

        private static bool IsAppContainerProcess(IntPtr process)
        {
            IntPtr token;
            if (!OpenProcessToken(process, 0x0008 /* TOKEN_QUERY */, out token)) return false;
            try
            {
                int flag, returned;
                return GetTokenInformation(token, 29 /* TokenIsAppContainer */, out flag, sizeof(int), out returned) && flag != 0;
            }
            finally { CloseHandle(token); }
        }

        // --- Power / Keep-Awake & Process Watch ---
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern uint SetThreadExecutionState(uint esFlags);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, int dwProcessId);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool GetProcessTimes(IntPtr process, out long created, out long exited, out long kernel, out long user);

        [StructLayout(LayoutKind.Sequential)]
        private struct SECURITY_ATTRIBUTES
        {
            public int nLength;
            public IntPtr lpSecurityDescriptor;
            public bool bInheritHandle;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct SID_AND_ATTRIBUTES
        {
            public IntPtr Sid;
            public uint Attributes;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct SECURITY_CAPABILITIES
        {
            public IntPtr AppContainerSid;
            public IntPtr Capabilities;
            public uint CapabilityCount;
            public uint Reserved;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct STARTUPINFO
        {
            public int cb;
            public string lpReserved;
            public string lpDesktop;
            public string lpTitle;
            public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
            public short wShowWindow, cbReserved2;
            public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct STARTUPINFOEX
        {
            public STARTUPINFO StartupInfo;
            public IntPtr lpAttributeList;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct PROCESS_INFORMATION
        {
            public IntPtr hProcess;
            public IntPtr hThread;
            public int dwProcessId;
            public int dwThreadId;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
        {
            public long PerProcessUserTimeLimit;
            public long PerJobUserTimeLimit;
            public uint LimitFlags;
            public UIntPtr MinimumWorkingSetSize;
            public UIntPtr MaximumWorkingSetSize;
            public uint ActiveProcessLimit;
            public UIntPtr Affinity;
            public uint PriorityClass;
            public uint SchedulingClass;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct IO_COUNTERS
        {
            public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount;
            public ulong ReadTransferCount, WriteTransferCount, OtherTransferCount;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
        {
            public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
            public IO_COUNTERS IoInfo;
            public UIntPtr ProcessMemoryLimit;
            public UIntPtr JobMemoryLimit;
            public UIntPtr PeakProcessMemoryUsed;
            public UIntPtr PeakJobMemoryUsed;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct JOBOBJECT_BASIC_UI_RESTRICTIONS
        {
            public uint UIRestrictionsClass;
        }

        private const int PROC_THREAD_ATTRIBUTE_HANDLE_LIST = 0x00020002;
        private const int PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES = 0x00020009;
        private const int PROC_THREAD_ATTRIBUTE_ALL_APPLICATION_PACKAGES_POLICY = 0x0002000F;
        private const int PROCESS_CREATION_ALL_APPLICATION_PACKAGES_OPT_OUT = 1;
        private const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
        private const uint CREATE_NO_WINDOW = 0x08000000;
        private const uint CREATE_SUSPENDED = 0x00000004;
        private const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
        private const uint STARTF_USESTDHANDLES = 0x00000100;
        private const uint HANDLE_FLAG_INHERIT = 0x00000001;
        private const uint SE_GROUP_ENABLED = 0x00000004;
        private const uint JOB_OBJECT_LIMIT_ACTIVE_PROCESS = 0x00000008;
        private const uint JOB_OBJECT_LIMIT_PROCESS_MEMORY = 0x00000100;
        private const uint JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION = 0x00000400;
        private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
        private const int JobObjectBasicUIRestrictions = 4;
        private const int JobObjectExtendedLimitInformation = 9;
        private const uint JOB_OBJECT_UILIMIT_ALL = 0x000000FF;
        private const uint ES_CONTINUOUS = 0x80000000;
        private const uint ES_SYSTEM_REQUIRED = 0x00000001;
        private const uint SYNCHRONIZE = 0x00100000;
        private const uint WAIT_OBJECT_0 = 0x00000000;
        private const uint WAIT_TIMEOUT = 0x00000102;
        private const uint INFINITE = 0xFFFFFFFF;
        private const uint GENERIC_READ = 0x80000000;
        private const uint FILE_SHARE_READ = 1;
        private const uint FILE_SHARE_WRITE = 2;
        private const uint OPEN_EXISTING = 3;
        private const int SE_FILE_OBJECT = 1;
        private const uint LABEL_SECURITY_INFORMATION = 0x00000010;
        private const uint SDDL_REVISION_1 = 1;

        private static readonly SecurityIdentifier AllRestrictedAppPackagesSid = new SecurityIdentifier("S-1-15-2-2");
        private static readonly Regex ValidAccountRe = new Regex(
            @"^[0-9a-f]{64}\.[a-z0-9_-]{1,64}$",
            RegexOptions.Compiled);

        private static int Main(string[] args)
        {
            if (args.Length == 0)
            {
                Console.Error.WriteLine("Usage: g0d-win-sandbox --run-sandbox <manifest.json> | --keychain <read|write|delete> <account> | --check-acl <path> | --keep-awake <pid>");
                return 2;
            }
            string mode = args[0];
            try
            {
                if (mode == "--run-sandbox" && (args.Length == 2 || (args.Length == 4 && args[2] == "--credentialed-gh")))
                {
                    return RunSandbox(args[1], args.Length == 4 ? args[3] : null);
                }
                if (mode == "--keychain" && args.Length >= 3)
                {
                    return RunKeychain(args[1], args[2]);
                }
                if (mode == "--check-acl" && args.Length >= 2)
                {
                    return RunCheckAcl(args[1]);
                }
                if (mode == "--private-file" && args.Length == 2)
                    return IsPrivatePath(Path.GetFullPath(args[1]), false) ? 0 : 1;
                if (mode == "--private-directory" && args.Length == 2)
                {
                    EnsurePrivateDirectory(Path.GetFullPath(args[1]));
                    return 0;
                }
                if (mode == "--keep-awake" && args.Length >= 2)
                {
                    return RunKeepAwake(args[1]);
                }
                if (mode == "--version")
                {
                    Console.WriteLine("g0d-win-sandbox 1.0");
                    return 0;
                }
                Console.Error.WriteLine("Unknown mode: " + mode);
                return 2;
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine("[g0d-win-sandbox] " + ex.Message);
                return 1;
            }
        }

        private static bool IsReparsePoint(string path)
        {
            try
            {
                return (File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0;
            }
            catch
            {
                return false;
            }
        }

        // --- Mode 1: Check whether a file/dir already grants ALL APPLICATION PACKAGES (S-1-15-2-1) RX ---
        private static bool HasRestrictedAppPackagesRx(string targetPath)
        {
            if (string.IsNullOrEmpty(targetPath)) return false;
            if (!File.Exists(targetPath) && !Directory.Exists(targetPath)) return false;
            try
            {
                FileSystemSecurity sec = Directory.Exists(targetPath)
                    ? (FileSystemSecurity)Directory.GetAccessControl(targetPath)
                    : (FileSystemSecurity)File.GetAccessControl(targetPath);
                AuthorizationRuleCollection rules = sec.GetAccessRules(true, true, typeof(SecurityIdentifier));
                bool hasAllow = false;
                bool hasDeny = false;
                foreach (FileSystemAccessRule rule in rules)
                {
                    var sid = rule.IdentityReference as SecurityIdentifier;
                    if (sid == null || sid != AllRestrictedAppPackagesSid) continue;
                    bool coversRx = (rule.FileSystemRights & FileSystemRights.ReadAndExecute) == FileSystemRights.ReadAndExecute
                        || (rule.FileSystemRights & FileSystemRights.FullControl) == FileSystemRights.FullControl;
                    if (rule.AccessControlType == AccessControlType.Deny) hasDeny = true;
                    else if (coversRx) hasAllow = true;
                }
                return hasAllow && !hasDeny;
            }
            catch
            {
                return false;
            }
        }

        private static int RunCheckAcl(string targetPath)
        {
            if (!File.Exists(targetPath) && !Directory.Exists(targetPath))
            {
                Console.WriteLine("MISSING");
                return 1;
            }
            if (HasRestrictedAppPackagesRx(targetPath))
            {
                Console.WriteLine("OK");
                return 0;
            }
            Console.WriteLine("NEEDS_STAGE");
            return 0;
        }

        // --- Mode 2: Native Windows Sleep Prevention (SetThreadExecutionState) ---
        private static int RunKeepAwake(string pidArg)
        {
            int pid;
            if (!int.TryParse(pidArg, out pid) || pid <= 0) return 2;
            IntPtr hParent = OpenProcess(SYNCHRONIZE, false, pid);
            if (hParent == IntPtr.Zero) return 1;
            try
            {
                SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED);
                // Also watch stdin EOF so parent can cleanly stop keep-awake at any time.
                var stdinClosed = new ManualResetEvent(false);
                var t = new Thread(() =>
                {
                    try
                    {
                        var stdin = Console.OpenStandardInput();
                        byte[] b = new byte[64];
                        while (stdin.Read(b, 0, b.Length) > 0) { }
                    }
                    catch { }
                    finally { try { stdinClosed.Set(); } catch { } }
                });
                t.IsBackground = true;
                t.Start();

                while (true)
                {
                    uint w = WaitForSingleObject(hParent, 500);
                    if (w == WAIT_OBJECT_0 || stdinClosed.WaitOne(0)) break;
                }
                return 0;
            }
            finally
            {
                SetThreadExecutionState(ES_CONTINUOUS);
                CloseHandle(hParent);
            }
        }

        // --- Mode 3: Native Windows DPAPI Credential Vault ---
        private static int RunKeychain(string operation, string account)
        {
            if (!ValidAccountRe.IsMatch(account)) return 2;
            string dataDir = Environment.GetEnvironmentVariable("G0D_DATA_DIR");
            if (string.IsNullOrEmpty(dataDir))
            {
                dataDir = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "G0DM0D3");
            }
            string vaultDir = Path.Combine(Path.GetFullPath(dataDir), ".vault");
            EnsurePrivateDirectory(vaultDir);

            string recordPath = Path.Combine(vaultDir, account + ".dpapi");
            if (File.Exists(recordPath) && !IsPrivatePath(recordPath, false)) return 1;
            byte[] entropy = Encoding.UTF8.GetBytes("local.g0dc0d3.dpapi.v1:" + account);

            if (operation == "read")
            {
                if (!File.Exists(recordPath)) return 0;
                byte[] encrypted = File.ReadAllBytes(recordPath);
                if (encrypted.Length == 0 || encrypted.Length > 65536) return 1;
                byte[] plain = ProtectedData.Unprotect(encrypted, entropy, DataProtectionScope.CurrentUser);
                if (plain.Length > 16384) return 1;
                using (var stdout = Console.OpenStandardOutput())
                {
                    stdout.Write(plain, 0, plain.Length);
                    stdout.Flush();
                }
                return 0;
            }
            if (operation == "write")
            {
                var ms = new MemoryStream();
                using (var stdin = Console.OpenStandardInput())
                {
                    byte[] buf = new byte[4096];
                    int n;
                    while ((n = stdin.Read(buf, 0, buf.Length)) > 0)
                    {
                        ms.Write(buf, 0, n);
                        if (ms.Length > 16384) return 2;
                    }
                }
                byte[] plain = ms.ToArray();
                if (plain.Length == 0 || plain.Length > 16384) return 2;
                byte[] encrypted = ProtectedData.Protect(plain, entropy, DataProtectionScope.CurrentUser);
                string tmpPath = Path.Combine(vaultDir, ".tmp-" + Guid.NewGuid().ToString("N"));
                try
                {
                    using (var fs = new FileStream(tmpPath, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                    {
                        fs.Write(encrypted, 0, encrypted.Length);
                        fs.Flush(true);
                    }
                    if (!IsPrivatePath(tmpPath, false)) return 1;
                    if (File.Exists(recordPath))
                    {
                        if (!IsPrivatePath(recordPath, false)) return 1;
                        File.Replace(tmpPath, recordPath, null, true);
                    }
                    else
                    {
                        File.Move(tmpPath, recordPath);
                    }
                    return 0;
                }
                finally
                {
                    try { if (File.Exists(tmpPath)) File.Delete(tmpPath); } catch { }
                }
            }
            if (operation == "delete")
            {
                if (File.Exists(recordPath))
                {
                    if (!IsPrivatePath(recordPath, false)) return 1;
                    File.Delete(recordPath);
                }
                return 0;
            }
            return 2;
        }

        private static bool HasSafeAncestors(string path)
        {
            string parent = Path.GetDirectoryName(path);
            while (!string.IsNullOrEmpty(parent))
            {
                if (!Directory.Exists(parent) || (File.GetAttributes(parent) & FileAttributes.ReparsePoint) != 0) return false;
                parent = Path.GetDirectoryName(parent);
            }
            return true;
        }

        private static bool IsPrivatePath(string path, bool directory)
        {
            if (!HasSafeAncestors(path)) return false;
            var attrs = File.GetAttributes(path);
            if ((attrs & FileAttributes.ReparsePoint) != 0 || ((attrs & FileAttributes.Directory) != 0) != directory)
                return false;
            FileSystemSecurity security = directory
                ? (FileSystemSecurity)Directory.GetAccessControl(path) : File.GetAccessControl(path);
            var me = WindowsIdentity.GetCurrent().User;
            var system = new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null);
            var owner = security.GetOwner(typeof(SecurityIdentifier));
            // Elevated Windows sessions can default new object ownership to
            // Builtin Administrators. DACL grants remain owner-user/SYSTEM only.
            var admins = new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null);
            if (!me.Equals(owner) && !(admins.Equals(owner) && new WindowsPrincipal(WindowsIdentity.GetCurrent()).IsInRole(admins))) return false;
            bool ownerHasAccess = false;
            foreach (FileSystemAccessRule rule in security.GetAccessRules(true, true, typeof(SecurityIdentifier)))
            {
                if (rule.AccessControlType != AccessControlType.Allow) continue;
                if (me.Equals(rule.IdentityReference)) ownerHasAccess = true;
                else if (!system.Equals(rule.IdentityReference)) return false;
            }
            return ownerHasAccess;
        }

        private static void EnsurePrivateDirectory(string path)
        {
            if (!HasSafeAncestors(path)) throw new IOException("Unsafe private directory ancestors.");
            if (!Directory.Exists(path))
            {
                var me = WindowsIdentity.GetCurrent().User;
                var system = new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null);
                var security = new DirectorySecurity();
                security.SetOwner(me);
                security.SetAccessRuleProtection(true, false);
                var inherit = InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit;
                security.AddAccessRule(new FileSystemAccessRule(me, FileSystemRights.FullControl,
                    inherit, PropagationFlags.None, AccessControlType.Allow));
                security.AddAccessRule(new FileSystemAccessRule(system, FileSystemRights.FullControl,
                    inherit, PropagationFlags.None, AccessControlType.Allow));
                Directory.CreateDirectory(path, security);
            }
            if (!IsPrivatePath(path, true)) throw new IOException("Unsafe private directory permissions.");
        }

        // --- Mode 4: Win32 AppContainer + JobObject Sandbox Runner ---
        private sealed class ProtectedEntryState
        {
            public string Path;
            public bool IsDir;
            public bool WasProtected;
        }

        private sealed class ProtectedRootRecord
        {
            public string Key;
            public string RootPath;
            public List<ProtectedEntryState> Touched;
            public bool CreatedPlaceholder;
        }

        private sealed class MandatoryLabelState
        {
            public string Key;
            public string Path;
            public string PriorSddl;
            public IntPtr PriorSd;
            public IntPtr PriorSacl;
        }

        private sealed class LeaseHolder
        {
            public int Pid { get; set; }
            public string Created { get; set; }
        }

        private sealed class LabelLeaseEntry
        {
            public string PriorSddl { get; set; }
            public List<LeaseHolder> Holders { get; set; }
        }

        private sealed class ProtectedLeaseEntry
        {
            public bool CreatedPlaceholder { get; set; }
            public List<string> OrigProtected { get; set; }
            public List<LeaseHolder> Holders { get; set; }
        }

        private sealed class SandboxLeaseStore
        {
            public Dictionary<string, LabelLeaseEntry> Labels { get; set; }
            public Dictionary<string, ProtectedLeaseEntry> Protected { get; set; }
        }

        private static string NormalizeLeaseKey(string rawPath)
        {
            string full = Path.GetFullPath(rawPath);
            string trimmed = full.TrimEnd('\\', '/');
            if (trimmed.Length == 2 && trimmed[1] == ':') return (trimmed + "\\").ToLowerInvariant();
            return trimmed.ToLowerInvariant();
        }

        private static long GetProcessCreationFileTime(int pid)
        {
            if (pid <= 0) return 0;
            IntPtr h = OpenProcess(SYNCHRONIZE | 0x1000 /* QUERY_LIMITED_INFORMATION */, false, pid);
            if (h == IntPtr.Zero) return 0;
            try
            {
                long created, exited, kernel, user;
                if (!GetProcessTimes(h, out created, out exited, out kernel, out user)) return 0;
                return created;
            }
            finally
            {
                CloseHandle(h);
            }
        }

        private static bool IsLeaseHolderAlive(LeaseHolder holder, int selfPid, long selfCreated)
        {
            if (holder == null || holder.Pid <= 0) return false;
            long expectedCreated;
            if (!long.TryParse(holder.Created ?? "", out expectedCreated) || expectedCreated <= 0) return false;
            if (holder.Pid == selfPid && expectedCreated == selfCreated) return true;
            IntPtr h = OpenProcess(SYNCHRONIZE | 0x1000 /* QUERY_LIMITED_INFORMATION */, false, holder.Pid);
            if (h == IntPtr.Zero) return false;
            try
            {
                if (WaitForSingleObject(h, 0) != WAIT_TIMEOUT) return false;
                long created, exited, kernel, user;
                if (!GetProcessTimes(h, out created, out exited, out kernel, out user)) return false;
                return created == expectedCreated;
            }
            finally
            {
                CloseHandle(h);
            }
        }

        private static void PruneLeaseHolders(List<LeaseHolder> holders, int selfPid, long selfCreated, bool removeSelf)
        {
            if (holders == null) return;
            for (int i = holders.Count - 1; i >= 0; i--)
            {
                var h = holders[i];
                if (h == null) { holders.RemoveAt(i); continue; }
                long c;
                bool isSelf = h.Pid == selfPid && long.TryParse(h.Created ?? "", out c) && c == selfCreated;
                if (removeSelf && isSelf) { holders.RemoveAt(i); continue; }
                if (!isSelf && !IsLeaseHolderAlive(h, selfPid, selfCreated)) holders.RemoveAt(i);
            }
        }

        private static void AddSelfLeaseHolder(List<LeaseHolder> holders, int selfPid, long selfCreated)
        {
            string createdStr = selfCreated.ToString();
            for (int i = 0; i < holders.Count; i++)
            {
                if (holders[i].Pid == selfPid && holders[i].Created == createdStr) return;
            }
            holders.Add(new LeaseHolder { Pid = selfPid, Created = createdStr });
        }

        private static string TryGetLeaseFilePath()
        {
            try
            {
                string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
                if (string.IsNullOrEmpty(localAppData)) return null;
                string rootDir = Path.Combine(localAppData, "G0DM0D3");
                if (!Directory.Exists(rootDir)) Directory.CreateDirectory(rootDir);
                string stateDir = Path.Combine(rootDir, "sandbox-state");
                EnsurePrivateDirectory(stateDir);
                return Path.Combine(stateDir, "acl-leases-v1.json");
            }
            catch
            {
                return null;
            }
        }

        private static SandboxLeaseStore LoadLeaseStore(string leasePath)
        {
            var empty = new SandboxLeaseStore
            {
                Labels = new Dictionary<string, LabelLeaseEntry>(StringComparer.OrdinalIgnoreCase),
                Protected = new Dictionary<string, ProtectedLeaseEntry>(StringComparer.OrdinalIgnoreCase),
            };
            if (string.IsNullOrEmpty(leasePath) || !File.Exists(leasePath)) return empty;
            try
            {
                if (!IsPrivatePath(leasePath, false)) return empty;
                string json = File.ReadAllText(leasePath, Encoding.UTF8);
                if (string.IsNullOrEmpty(json) || json.Length <= 2) return empty;
                var ser = new JavaScriptSerializer { MaxJsonLength = 2 * 1024 * 1024 };
                var loaded = ser.Deserialize<SandboxLeaseStore>(json);
                if (loaded == null) return empty;
                var store = new SandboxLeaseStore
                {
                    Labels = new Dictionary<string, LabelLeaseEntry>(StringComparer.OrdinalIgnoreCase),
                    Protected = new Dictionary<string, ProtectedLeaseEntry>(StringComparer.OrdinalIgnoreCase),
                };
                if (loaded.Labels != null)
                {
                    foreach (var kv in loaded.Labels)
                    {
                        if (kv.Value == null) continue;
                        if (kv.Value.Holders == null) kv.Value.Holders = new List<LeaseHolder>();
                        store.Labels[kv.Key] = kv.Value;
                    }
                }
                if (loaded.Protected != null)
                {
                    foreach (var kv in loaded.Protected)
                    {
                        if (kv.Value == null) continue;
                        if (kv.Value.Holders == null) kv.Value.Holders = new List<LeaseHolder>();
                        if (kv.Value.OrigProtected == null) kv.Value.OrigProtected = new List<string>();
                        store.Protected[kv.Key] = kv.Value;
                    }
                }
                return store;
            }
            catch
            {
                return empty;
            }
        }

        private static void SaveLeaseStore(string leasePath, SandboxLeaseStore store)
        {
            if (string.IsNullOrEmpty(leasePath) || store == null) return;
            try
            {
                if ((File.Exists(leasePath) || IsReparsePoint(leasePath)) && !IsPrivatePath(leasePath, false)) return;
                // Update in place while holding LockSandboxAcls() mutex to avoid per-call
                // temp-file creation, ReplaceFileW NTFS flush stalls, and AV scan storms.
                string json;
                if (store.Labels.Count == 0 && store.Protected.Count == 0)
                {
                    if (!File.Exists(leasePath)) return;
                    json = "{}";
                }
                else
                {
                    var ser = new JavaScriptSerializer { MaxJsonLength = 2 * 1024 * 1024 };
                    json = ser.Serialize(store);
                }
                byte[] bytes = new UTF8Encoding(false).GetBytes(json);
                using (var fs = new FileStream(leasePath, FileMode.OpenOrCreate, FileAccess.Write, FileShare.None))
                {
                    fs.Position = 0;
                    fs.Write(bytes, 0, bytes.Length);
                    fs.SetLength(bytes.Length);
                }
            }
            catch { }
        }

        private static string ReadLabelSddl(IntPtr sd, IntPtr sacl)
        {
            if (sd == IntPtr.Zero || sacl == IntPtr.Zero) return "";
            IntPtr strPtr;
            uint strLen;
            if (!ConvertSecurityDescriptorToStringSecurityDescriptorW(
                sd, SDDL_REVISION_1, LABEL_SECURITY_INFORMATION, out strPtr, out strLen))
            {
                return "";
            }
            try
            {
                return Marshal.PtrToStringUni(strPtr) ?? "";
            }
            finally
            {
                if (strPtr != IntPtr.Zero) LocalFree(strPtr);
            }
        }

        private static void RestoreLabelFromSddl(string targetPath, string priorSddl)
        {
            if (IsReparsePoint(targetPath) || !Directory.Exists(targetPath)) return;
            if (string.IsNullOrEmpty(priorSddl))
            {
                SetNamedSecurityInfoW(targetPath, SE_FILE_OBJECT, LABEL_SECURITY_INFORMATION,
                    IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);
                return;
            }
            IntPtr sd;
            uint sdSize;
            if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(priorSddl, SDDL_REVISION_1, out sd, out sdSize))
                return;
            try
            {
                bool saclPresent, saclDefaulted;
                IntPtr sacl;
                if (GetSecurityDescriptorSacl(sd, out saclPresent, out sacl, out saclDefaulted))
                {
                    SetNamedSecurityInfoW(targetPath, SE_FILE_OBJECT, LABEL_SECURITY_INFORMATION,
                        IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, saclPresent ? sacl : IntPtr.Zero);
                }
            }
            finally
            {
                if (sd != IntPtr.Zero) LocalFree(sd);
            }
        }

        private static bool ApplyLowMandatoryLabel(string targetPath, List<MandatoryLabelState> states,
            SandboxLeaseStore leaseStore, int selfPid, long selfCreated)
        {
            if (IsReparsePoint(targetPath) || !Directory.Exists(targetPath)) return false;
            IntPtr owner, group, dacl, priorSacl, priorSd;
            uint getErr = GetNamedSecurityInfoW(targetPath, SE_FILE_OBJECT, LABEL_SECURITY_INFORMATION,
                out owner, out group, out dacl, out priorSacl, out priorSd);
            if (getErr != 0) return false;

            IntPtr lowSd;
            uint lowSdSize;
            if (!ConvertStringSecurityDescriptorToSecurityDescriptorW("S:(ML;OICI;NW;;;LW)", SDDL_REVISION_1, out lowSd, out lowSdSize))
            {
                if (priorSd != IntPtr.Zero) LocalFree(priorSd);
                return false;
            }
            try
            {
                bool saclPresent, saclDefaulted;
                IntPtr lowSacl;
                if (!GetSecurityDescriptorSacl(lowSd, out saclPresent, out lowSacl, out saclDefaulted) || !saclPresent)
                {
                    if (priorSd != IntPtr.Zero) LocalFree(priorSd);
                    return false;
                }
                uint setErr = SetNamedSecurityInfoW(targetPath, SE_FILE_OBJECT, LABEL_SECURITY_INFORMATION,
                    IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, lowSacl);
                if (setErr != 0)
                {
                    if (priorSd != IntPtr.Zero) LocalFree(priorSd);
                    return false;
                }
                string key = NormalizeLeaseKey(targetPath);
                string priorSddl = ReadLabelSddl(priorSd, priorSacl);
                if (leaseStore != null && selfCreated > 0)
                {
                    LabelLeaseEntry existing;
                    if (!leaseStore.Labels.TryGetValue(key, out existing) || existing == null)
                    {
                        existing = new LabelLeaseEntry
                        {
                            PriorSddl = priorSddl,
                            Holders = new List<LeaseHolder>(),
                        };
                        leaseStore.Labels[key] = existing;
                    }
                    else
                    {
                        PruneLeaseHolders(existing.Holders, selfPid, selfCreated, false);
                    }
                    AddSelfLeaseHolder(existing.Holders, selfPid, selfCreated);
                    if (priorSd != IntPtr.Zero) LocalFree(priorSd);
                    states.Add(new MandatoryLabelState { Key = key, Path = targetPath, PriorSddl = existing.PriorSddl, PriorSd = IntPtr.Zero, PriorSacl = IntPtr.Zero });
                }
                else
                {
                    states.Add(new MandatoryLabelState { Key = key, Path = targetPath, PriorSddl = priorSddl, PriorSd = priorSd, PriorSacl = priorSacl });
                }
                return true;
            }
            finally
            {
                if (lowSd != IntPtr.Zero) LocalFree(lowSd);
            }
        }

        private static void RestoreMandatoryLabels(List<MandatoryLabelState> states,
            SandboxLeaseStore leaseStore, int selfPid, long selfCreated)
        {
            for (int i = states.Count - 1; i >= 0; i--)
            {
                var st = states[i];
                try
                {
                    if (leaseStore != null && selfCreated > 0)
                    {
                        LabelLeaseEntry entry;
                        if (leaseStore.Labels.TryGetValue(st.Key, out entry) && entry != null)
                        {
                            PruneLeaseHolders(entry.Holders, selfPid, selfCreated, true);
                            if (entry.Holders.Count > 0) continue;
                            leaseStore.Labels.Remove(st.Key);
                            RestoreLabelFromSddl(st.Path, entry.PriorSddl);
                        }
                        else
                        {
                            RestoreLabelFromSddl(st.Path, st.PriorSddl);
                        }
                    }
                    else if (!IsReparsePoint(st.Path) && Directory.Exists(st.Path))
                    {
                        SetNamedSecurityInfoW(st.Path, SE_FILE_OBJECT, LABEL_SECURITY_INFORMATION,
                            IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, st.PriorSacl);
                    }
                }
                catch { }
                finally
                {
                    if (st.PriorSd != IntPtr.Zero) LocalFree(st.PriorSd);
                }
            }
        }

        private static void AddNamedCapabilitySids(string capabilityName, List<IntPtr> dest)
        {
            IntPtr groupSids, capSids;
            uint groupCount, capCount;
            if (!DeriveCapabilitySidsFromName(capabilityName, out groupSids, out groupCount, out capSids, out capCount))
                return;
            try
            {
                if (groupSids != IntPtr.Zero)
                {
                    for (uint i = 0; i < groupCount; i++)
                    {
                        IntPtr p = Marshal.ReadIntPtr(groupSids, (int)i * IntPtr.Size);
                        if (p != IntPtr.Zero) LocalFree(p);
                    }
                    LocalFree(groupSids);
                }
                if (capSids != IntPtr.Zero)
                {
                    for (uint i = 0; i < capCount; i++)
                    {
                        IntPtr p = Marshal.ReadIntPtr(capSids, (int)i * IntPtr.Size);
                        if (p != IntPtr.Zero) dest.Add(p);
                    }
                    LocalFree(capSids);
                }
            }
            catch { }
        }

        private static List<string> ReadStringList(IDictionary<string, object> dict, string key)
        {
            var list = new List<string>();
            object val;
            if (!dict.TryGetValue(key, out val) || val == null) return list;
            var arr = val as IEnumerable;
            if (arr == null || val is string) return list;
            foreach (object item in arr)
            {
                var s = item as string;
                if (!string.IsNullOrEmpty(s)) list.Add(s);
            }
            return list;
        }

        private static bool ReadBool(IDictionary<string, object> dict, string key, bool fallback)
        {
            object val;
            if (dict.TryGetValue(key, out val) && val is bool) return (bool)val;
            return fallback;
        }

        private static int ReadInt(IDictionary<string, object> dict, string key, int fallback)
        {
            object val;
            if (!dict.TryGetValue(key, out val) || val == null) return fallback;
            if (val is int) return (int)val;
            if (val is long) return (int)(long)val;
            if (val is double) return (int)(double)val;
            return fallback;
        }

        private static string ReadString(IDictionary<string, object> dict, string key, string fallback)
        {
            object val;
            if (dict.TryGetValue(key, out val) && val is string) return (string)val;
            return fallback;
        }

        private static string QuoteWinArg(string arg)
        {
            if (arg == null) return "\"\"";
            if (arg.Length == 0) return "\"\"";
            bool needsQuotes = false;
            for (int i = 0; i < arg.Length; i++)
            {
                char c = arg[i];
                if (c == ' ' || c == '\t' || c == '"') { needsQuotes = true; break; }
            }
            if (!needsQuotes) return arg;
            var sb = new StringBuilder();
            sb.Append('"');
            int backslashes = 0;
            for (int i = 0; i < arg.Length; i++)
            {
                char c = arg[i];
                if (c == '\\')
                {
                    backslashes++;
                }
                else if (c == '"')
                {
                    sb.Append('\\', backslashes * 2 + 1);
                    sb.Append('"');
                    backslashes = 0;
                }
                else
                {
                    if (backslashes > 0) { sb.Append('\\', backslashes); backslashes = 0; }
                    sb.Append(c);
                }
            }
            if (backslashes > 0) sb.Append('\\', backslashes * 2);
            sb.Append('"');
            return sb.ToString();
        }

        private static IntPtr BuildUnicodeEnvBlock(IDictionary<string, object> envDict)
        {
            // A null pointer inherits the helper's full host environment.
            // Always send an explicit block, even for an empty allowlist.
            var sorted = new SortedDictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            foreach (var kv in envDict)
            {
                if (string.IsNullOrEmpty(kv.Key) || kv.Value == null) continue;
                string val = Convert.ToString(kv.Value);
                if (kv.Key.IndexOf('\0') >= 0 || kv.Key.IndexOf('=') >= 0 || val.IndexOf('\0') >= 0) continue;
                sorted[kv.Key] = val;
            }
            var sb = new StringBuilder();
            foreach (var kv in sorted)
            {
                sb.Append(kv.Key).Append('=').Append(kv.Value).Append('\0');
            }
            if (sorted.Count == 0) sb.Append('\0');
            sb.Append('\0');
            byte[] bytes = Encoding.Unicode.GetBytes(sb.ToString());
            IntPtr ptr = Marshal.AllocHGlobal(bytes.Length);
            Marshal.Copy(bytes, 0, ptr, bytes.Length);
            return ptr;
        }

        private static bool AddAclRule(string targetPath, bool isDir, SecurityIdentifier sid, FileSystemRights rights)
        {
            if (IsReparsePoint(targetPath)) return false;
            try
            {
                if (isDir)
                {
                    if (!Directory.Exists(targetPath)) return false;
                    var ds = Directory.GetAccessControl(targetPath);
                    ds.AddAccessRule(new FileSystemAccessRule(
                        sid, rights,
                        InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit,
                        PropagationFlags.None, AccessControlType.Allow));
                    Directory.SetAccessControl(targetPath, ds);
                    return true;
                }
                else
                {
                    if (!File.Exists(targetPath)) return false;
                    var fs = File.GetAccessControl(targetPath);
                    fs.AddAccessRule(new FileSystemAccessRule(sid, rights, AccessControlType.Allow));
                    File.SetAccessControl(targetPath, fs);
                    return true;
                }
            }
            catch
            {
                return false;
            }
        }

        private static void RemoveAclRule(string targetPath, bool isDir, SecurityIdentifier sid)
        {
            if (IsReparsePoint(targetPath)) return;
            try
            {
                if (isDir)
                {
                    if (!Directory.Exists(targetPath)) return;
                    var ds = Directory.GetAccessControl(targetPath);
                    ds.PurgeAccessRules(sid);
                    Directory.SetAccessControl(targetPath, ds);
                }
                else
                {
                    if (!File.Exists(targetPath)) return;
                    var fs = File.GetAccessControl(targetPath);
                    fs.PurgeAccessRules(sid);
                    File.SetAccessControl(targetPath, fs);
                }
            }
            catch { }
        }

        // Break inheritance while preserving all pre-existing ACEs (including any
        // ALL APPLICATION PACKAGES ACEs), then remove only this run's ephemeral acSid.
        // Windows AppContainer access checks do not reliably block inherited acSid Allow
        // with a Deny ACE alone, so protected subtrees must not inherit acSid Allow.
        private static void ApplyProtectedOverride(string targetPath, SecurityIdentifier acSid,
            bool allowReadOnly, List<ProtectedEntryState> touched)
        {
            if (IsReparsePoint(targetPath)) throw new IOException("Reparse point in protected metadata.");
            bool isDir = Directory.Exists(targetPath);
            if (!isDir && !File.Exists(targetPath)) throw new IOException("Protected metadata path is unavailable.");
            if (isDir)
            {
                var security = Directory.GetAccessControl(targetPath);
                bool wasProtected = security.AreAccessRulesProtected;
                touched.Add(new ProtectedEntryState { Path = targetPath, IsDir = true, WasProtected = wasProtected });
                security.SetAccessRuleProtection(true, true);
                Directory.SetAccessControl(targetPath, security);
                security = Directory.GetAccessControl(targetPath);
                security.PurgeAccessRules(acSid);
                if (allowReadOnly)
                {
                    security.AddAccessRule(new FileSystemAccessRule(
                        acSid, FileSystemRights.ReadAndExecute | FileSystemRights.Synchronize,
                        InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit,
                        PropagationFlags.None, AccessControlType.Allow));
                }
                Directory.SetAccessControl(targetPath, security);
                foreach (string child in Directory.EnumerateFileSystemEntries(targetPath))
                    ApplyProtectedOverride(child, acSid, allowReadOnly, touched);
            }
            else
            {
                var security = File.GetAccessControl(targetPath);
                bool wasProtected = security.AreAccessRulesProtected;
                touched.Add(new ProtectedEntryState { Path = targetPath, IsDir = false, WasProtected = wasProtected });
                security.SetAccessRuleProtection(true, true);
                File.SetAccessControl(targetPath, security);
                security = File.GetAccessControl(targetPath);
                security.PurgeAccessRules(acSid);
                if (allowReadOnly)
                {
                    security.AddAccessRule(new FileSystemAccessRule(
                        acSid, FileSystemRights.ReadAndExecute | FileSystemRights.Synchronize,
                        AccessControlType.Allow));
                }
                File.SetAccessControl(targetPath, security);
            }
        }

        private static void RestoreProtectedOverride(ProtectedEntryState st, SecurityIdentifier acSid, bool restoreInheritance)
        {
            if (IsReparsePoint(st.Path)) return;
            try
            {
                if (st.IsDir)
                {
                    if (!Directory.Exists(st.Path)) return;
                    var security = Directory.GetAccessControl(st.Path);
                    security.PurgeAccessRules(acSid);
                    if (restoreInheritance) security.SetAccessRuleProtection(false, false);
                    Directory.SetAccessControl(st.Path, security);
                }
                else
                {
                    if (!File.Exists(st.Path)) return;
                    var security = File.GetAccessControl(st.Path);
                    security.PurgeAccessRules(acSid);
                    if (restoreInheritance) security.SetAccessRuleProtection(false, false);
                    File.SetAccessControl(st.Path, security);
                }
            }
            catch { }
        }

        private static bool ContainsPathIgnoreCase(List<string> items, string candidate)
        {
            string norm = NormalizeLeaseKey(candidate);
            for (int i = 0; i < items.Count; i++)
            {
                if (NormalizeLeaseKey(items[i]) == norm) return true;
            }
            return false;
        }

        private static void ApplyLeasedProtectedOverride(string targetPath, SecurityIdentifier acSid,
            bool allowReadOnly, HashSet<string> newlyCreatedPlaceholders, List<ProtectedRootRecord> acquiredRoots,
            SandboxLeaseStore leaseStore, int selfPid, long selfCreated)
        {
            string fullRoot = Path.GetFullPath(targetPath);
            string key = NormalizeLeaseKey(fullRoot);
            bool createdHere = newlyCreatedPlaceholders.Contains(key);
            var touched = new List<ProtectedEntryState>();
            var rec = new ProtectedRootRecord
            {
                Key = key,
                RootPath = fullRoot,
                Touched = touched,
                CreatedPlaceholder = createdHere,
            };
            acquiredRoots.Add(rec);
            bool isNewLease = false;
            ProtectedLeaseEntry leaseEntry = null;
            if (leaseStore != null && selfCreated > 0)
            {
                if (!leaseStore.Protected.TryGetValue(key, out leaseEntry) || leaseEntry == null)
                {
                    isNewLease = true;
                    leaseEntry = new ProtectedLeaseEntry
                    {
                        CreatedPlaceholder = createdHere,
                        OrigProtected = new List<string>(),
                        Holders = new List<LeaseHolder>(),
                    };
                    leaseStore.Protected[key] = leaseEntry;
                }
                else
                {
                    PruneLeaseHolders(leaseEntry.Holders, selfPid, selfCreated, false);
                    if (leaseEntry.Holders.Count == 0)
                    {
                        // Previous holders exited without cleanup; do not delete a directory
                        // that the current caller observed as pre-existing on disk.
                        leaseEntry.CreatedPlaceholder = createdHere;
                    }
                    else if (createdHere)
                    {
                        leaseEntry.CreatedPlaceholder = true;
                    }
                }
                AddSelfLeaseHolder(leaseEntry.Holders, selfPid, selfCreated);
            }
            try
            {
                ApplyProtectedOverride(fullRoot, acSid, allowReadOnly, touched);
            }
            finally
            {
                if (isNewLease && leaseEntry != null)
                {
                    for (int i = 0; i < touched.Count; i++)
                    {
                        if (touched[i].WasProtected)
                        {
                            leaseEntry.OrigProtected.Add(NormalizeLeaseKey(touched[i].Path));
                        }
                    }
                }
            }
        }

        private static Mutex LockSandboxAcls()
        {
            var mutex = new Mutex(false, @"Local\G0DM0D3_SandboxAcl_v1");
            try
            {
                try
                {
                    if (!mutex.WaitOne(30000)) throw new IOException("Windows sandbox ACL coordination timed out.");
                }
                catch (AbandonedMutexException) { }
                return mutex;
            }
            catch
            {
                mutex.Dispose();
                throw;
            }
        }

        private static bool ModifyLoopbackExemption(IntPtr sid, bool add)
        {
            Mutex mutex = null;
            bool acquired = false;
            try
            {
                mutex = new Mutex(false, @"Local\G0DM0D3_LoopbackExemption_v1");
                try { acquired = mutex.WaitOne(5000); }
                catch (AbandonedMutexException) { acquired = true; }
                if (!acquired) return false;

                uint count;
                IntPtr existingPtr;
                uint getRes = NetworkIsolationGetAppContainerConfig(out count, out existingPtr);
                if (getRes != 0) return false;

                int elemSize = Marshal.SizeOf(typeof(SID_AND_ATTRIBUTES));
                var keep = new List<SID_AND_ATTRIBUTES>();
                bool alreadyPresent = false;
                for (int i = 0; i < count; i++)
                {
                    var item = (SID_AND_ATTRIBUTES)Marshal.PtrToStructure(
                        IntPtr.Add(existingPtr, i * elemSize), typeof(SID_AND_ATTRIBUTES));
                    if (item.Sid != IntPtr.Zero && EqualSid(item.Sid, sid))
                    {
                        alreadyPresent = true;
                        if (add) keep.Add(item);
                    }
                    else if (item.Sid != IntPtr.Zero)
                    {
                        keep.Add(item);
                    }
                }
                if (add && !alreadyPresent)
                {
                    keep.Add(new SID_AND_ATTRIBUTES { Sid = sid, Attributes = 0 });
                }
                if (add && alreadyPresent) return true;
                if (!add && !alreadyPresent) return true;

                IntPtr arr = keep.Count > 0 ? Marshal.AllocHGlobal(elemSize * keep.Count) : IntPtr.Zero;
                try
                {
                    for (int i = 0; i < keep.Count; i++)
                    {
                        Marshal.StructureToPtr(keep[i], IntPtr.Add(arr, i * elemSize), false);
                    }
                    uint setRes = NetworkIsolationSetAppContainerConfig((uint)keep.Count, arr);
                    return setRes == 0;
                }
                finally
                {
                    if (arr != IntPtr.Zero) Marshal.FreeHGlobal(arr);
                }
            }
            catch
            {
                return false;
            }
            finally
            {
                if (acquired && mutex != null) { try { mutex.ReleaseMutex(); } catch { } }
                if (mutex != null) { try { mutex.Dispose(); } catch { } }
            }
        }

        private static IntPtr CreateSandboxJob(bool allowChildProcesses, int memoryLimitMb)
        {
            IntPtr job = CreateJobObjectW(IntPtr.Zero, null);
            if (job == IntPtr.Zero) return IntPtr.Zero;

            var ext = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
            uint flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION;
            if (!allowChildProcesses)
            {
                flags |= JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
                ext.BasicLimitInformation.ActiveProcessLimit = 1;
            }
            if (memoryLimitMb > 0)
            {
                flags |= JOB_OBJECT_LIMIT_PROCESS_MEMORY;
                ext.ProcessMemoryLimit = (UIntPtr)((ulong)memoryLimitMb * 1024UL * 1024UL);
            }
            ext.BasicLimitInformation.LimitFlags = flags;

            int extSize = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
            IntPtr extPtr = Marshal.AllocHGlobal(extSize);
            try
            {
                Marshal.StructureToPtr(ext, extPtr, false);
                if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, extPtr, (uint)extSize))
                {
                    CloseHandle(job);
                    return IntPtr.Zero;
                }
            }
            finally
            {
                Marshal.FreeHGlobal(extPtr);
            }

            var ui = new JOBOBJECT_BASIC_UI_RESTRICTIONS { UIRestrictionsClass = JOB_OBJECT_UILIMIT_ALL };
            int uiSize = Marshal.SizeOf(typeof(JOBOBJECT_BASIC_UI_RESTRICTIONS));
            IntPtr uiPtr = Marshal.AllocHGlobal(uiSize);
            try
            {
                Marshal.StructureToPtr(ui, uiPtr, false);
                SetInformationJobObject(job, JobObjectBasicUIRestrictions, uiPtr, (uint)uiSize);
            }
            finally
            {
                Marshal.FreeHGlobal(uiPtr);
            }
            return job;
        }

        private static int RunSandbox(string manifestPath, string expectedCredentialedGhExe)
        {
            string fullManifestPath = Path.GetFullPath(manifestPath);
            if (!IsPrivatePath(fullManifestPath, false))
            {
                Console.Error.WriteLine("Sandbox manifest permissions are not private to the current user.");
                return 126;
            }
            string rawJson = File.ReadAllText(fullManifestPath, Encoding.UTF8);
            var serializer = new JavaScriptSerializer { MaxJsonLength = 4 * 1024 * 1024 };
            var spec = serializer.Deserialize<Dictionary<string, object>>(rawJson);
            if (spec == null)
            {
                Console.Error.WriteLine("Invalid sandbox manifest.");
                return 2;
            }

            string exe = ReadString(spec, "exe", null);
            if (string.IsNullOrEmpty(exe) || !File.Exists(exe))
            {
                Console.Error.WriteLine("Sandbox executable not found: " + exe);
                return 2;
            }
            string rawCommandLine = ReadString(spec, "rawCommandLine", null);
            List<string> args = ReadStringList(spec, "args");
            string cwd = ReadString(spec, "cwd", Path.GetDirectoryName(exe));
            bool network = ReadBool(spec, "network", false);
            bool allowLoopback = ReadBool(spec, "allowLoopback", false);
            bool allowChildProcesses = ReadBool(spec, "allowChildProcesses", true);
            bool reportDaemonReady = ReadBool(spec, "reportDaemonReady", false);
            int memoryLimitMb = ReadInt(spec, "memoryLimitMb", 0);
            int timeoutMs = ReadInt(spec, "timeoutMs", 0);
            int supervisorPid = ReadInt(spec, "supervisorPid", 0);
            long supervisorIssuedAt, supervisorStartedAt;
            if (!long.TryParse(ReadString(spec, "supervisorIssuedAt", ""), out supervisorIssuedAt) ||
                !long.TryParse(ReadString(spec, "supervisorStartedAt", ""), out supervisorStartedAt)) return 126;
            string stdinMode = ReadString(spec, "stdinMode", "ignore");
            string cancelEventName = ReadString(spec, "cancelEvent", null);

            List<string> rwDirs = ReadStringList(spec, "rwDirs");
            List<string> roDirs = ReadStringList(spec, "roDirs");
            List<string> roFiles = ReadStringList(spec, "roFiles");
            List<string> denyDirs = ReadStringList(spec, "denyDirs");
            List<string> denyFiles = ReadStringList(spec, "denyFiles");
            List<string> readOnlyOverrideDirs = ReadStringList(spec, "readOnlyOverrideDirs");
            List<string> placeholderDirs = ReadStringList(spec, "placeholderDirs");
            var suppliedEnv = spec.ContainsKey("env") ? spec["env"] as IDictionary<string, object> : null;
            var envDict = new Dictionary<string, object>(StringComparer.OrdinalIgnoreCase);
            if (suppliedEnv != null) foreach (var entry in suppliedEnv) envDict[entry.Key] = entry.Value;
            foreach (string tokenName in new[] { "GH_TOKEN", "GITHUB_TOKEN" }) envDict.Remove(tokenName);
            if (!string.IsNullOrEmpty(expectedCredentialedGhExe))
            {
                if (!network || !string.IsNullOrEmpty(rawCommandLine) || !Path.IsPathRooted(exe) ||
                    !Path.IsPathRooted(expectedCredentialedGhExe) ||
                    !Path.GetFileName(exe).Equals("gh.exe", StringComparison.OrdinalIgnoreCase) ||
                    !Path.GetFullPath(exe).Equals(Path.GetFullPath(expectedCredentialedGhExe), StringComparison.OrdinalIgnoreCase)) return 2;
                foreach (string tokenName in new[] { "GH_TOKEN", "GITHUB_TOKEN" })
                {
                    var value = Environment.GetEnvironmentVariable(tokenName);
                    if (!string.IsNullOrEmpty(value)) envDict[tokenName] = value;
                }
            }

            string profileName = "G0DM0D3.SB." + Guid.NewGuid().ToString("N");
            IntPtr acSidPtr = IntPtr.Zero;
            int hr = CreateAppContainerProfile(profileName, "G0DM0D3 Sandbox", "Ephemeral G0DM0D3 execution sandbox", IntPtr.Zero, 0, out acSidPtr);
            if (hr != 0 || acSidPtr == IntPtr.Zero)
            {
                Console.Error.WriteLine("CreateAppContainerProfile failed (HRESULT 0x" + hr.ToString("X8") + ").");
                return 126;
            }

            var grantedDirs = new List<string>();
            var grantedFiles = new List<string>();
            var protectedRoots = new List<ProtectedRootRecord>();
            var mandatoryLabels = new List<MandatoryLabelState>();
            var newlyCreatedPlaceholders = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var createdPlaceholderPaths = new List<string>();
            int selfPid = Process.GetCurrentProcess().Id;
            long selfCreated = GetProcessCreationFileTime(selfPid);
            string leasePath = selfCreated > 0 ? TryGetLeaseFilePath() : null;
            bool loopbackAdded = false;
            IntPtr hJob = IntPtr.Zero;
            IntPtr envBlock = IntPtr.Zero;
            IntPtr capArrayPtr = IntPtr.Zero;
            var rawCapSids = new List<IntPtr>();
            IntPtr attrList = IntPtr.Zero;
            IntPtr capsPtr = IntPtr.Zero;
            IntPtr packagePolicyPtr = IntPtr.Zero;
            IntPtr handlesPtr = IntPtr.Zero;
            IntPtr hOutR = IntPtr.Zero, hOutW = IntPtr.Zero;
            IntPtr hErrR = IntPtr.Zero, hErrW = IntPtr.Zero;
            IntPtr hInR = IntPtr.Zero, hInW = IntPtr.Zero;
            IntPtr hNul = IntPtr.Zero;
            EventWaitHandle cancelEvent = null;
            IntPtr supervisor = IntPtr.Zero;

            try
            {
                if (supervisorPid <= 0 || (supervisor = OpenProcess(SYNCHRONIZE | 0x1000 /* QUERY_LIMITED_INFORMATION */, false, supervisorPid)) == IntPtr.Zero)
                {
                    Console.Error.WriteLine("Windows sandbox supervisor is unavailable.");
                    return 126;
                }
                long created, exited, kernel, user;
                if (!GetProcessTimes(supervisor, out created, out exited, out kernel, out user)) return 126;
                var epochTicks = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc).Ticks;
                long supervisorCreation = (DateTime.FromFileTimeUtc(created).Ticks - epochTicks) / TimeSpan.TicksPerMillisecond;
                // Runtime uptime is a coarse lower bound; a newly reused PID
                // cannot have a creation time newer than the manifest itself.
                if (supervisorCreation < supervisorStartedAt - 5000 || supervisorCreation > supervisorIssuedAt)
                {
                    Console.Error.WriteLine("Windows sandbox supervisor identity changed.");
                    return 126;
                }
                IntPtr sidStrPtr;
                if (!ConvertSidToStringSid(acSidPtr, out sidStrPtr))
                {
                    Console.Error.WriteLine("ConvertSidToStringSid failed.");
                    return 126;
                }
                string sidStr = Marshal.PtrToStringUni(sidStrPtr);
                LocalFree(sidStrPtr);
                var acSid = new SecurityIdentifier(sidStr);

                using (var aclLock = LockSandboxAcls())
                {
                SandboxLeaseStore setupLeases = !string.IsNullOrEmpty(leasePath) ? LoadLeaseStore(leasePath) : null;
                try
                {
                // 1. Create protected placeholders for non-existent .git/.g0dc0d3/.claude/.opencode
                foreach (string ph in placeholderDirs)
                {
                    if (string.IsNullOrEmpty(ph)) continue;
                    string fullPh = Path.GetFullPath(ph);
                    if (!Directory.Exists(fullPh) && !File.Exists(fullPh))
                    {
                        Directory.CreateDirectory(fullPh);
                        newlyCreatedPlaceholders.Add(NormalizeLeaseKey(fullPh));
                        createdPlaceholderPaths.Add(fullPh);
                    }
                    if (!ContainsPathIgnoreCase(denyDirs, fullPh)) denyDirs.Add(fullPh);
                }

                // 2. Grant scoped read-write and read-only NTFS ACLs for this ephemeral AppContainer SID
                foreach (string d in rwDirs)
                {
                    grantedDirs.Add(d);
                    if (!AddAclRule(d, true, acSid, FileSystemRights.Modify | FileSystemRights.Synchronize))
                        throw new IOException("Could not grant required Windows sandbox write access.");
                    ApplyLowMandatoryLabel(d, mandatoryLabels, setupLeases, selfPid, selfCreated);
                }
                foreach (string d in roDirs)
                {
                    // Less-privileged AppContainer does not inherit ALL APPLICATION PACKAGES grants.
                    if (AddAclRule(d, true, acSid, FileSystemRights.ReadAndExecute | FileSystemRights.Synchronize))
                        grantedDirs.Add(d);
                }
                string fullTargetExe = Path.GetFullPath(exe);
                foreach (string f in roFiles)
                {
                    if (HasRestrictedAppPackagesRx(f)) continue;
                    if (!AddAclRule(f, false, acSid, FileSystemRights.ReadAndExecute | FileSystemRights.Synchronize))
                    {
                        // Require effective executable access for the launched binary;
                        // auxiliary shims (e.g. immutable Program Files npm.cmd) must not block unrelated commands.
                        if (Path.GetFullPath(f).Equals(fullTargetExe, StringComparison.OrdinalIgnoreCase))
                            throw new IOException("Required Windows sandbox file read grant failed.");
                        continue;
                    }
                    grantedFiles.Add(f);
                }

                // 3. Apply Protected DACL overrides on .git / .g0dc0d3 (deny all) and .claude / .opencode (read-only)
                foreach (string d in denyDirs)
                    ApplyLeasedProtectedOverride(d, acSid, false, newlyCreatedPlaceholders, protectedRoots, setupLeases, selfPid, selfCreated);
                foreach (string f in denyFiles)
                    ApplyLeasedProtectedOverride(f, acSid, false, newlyCreatedPlaceholders, protectedRoots, setupLeases, selfPid, selfCreated);
                foreach (string d in readOnlyOverrideDirs)
                    ApplyLeasedProtectedOverride(d, acSid, true, newlyCreatedPlaceholders, protectedRoots, setupLeases, selfPid, selfCreated);
                }
                finally
                {
                    if (setupLeases != null) SaveLeaseStore(leasePath, setupLeases);
                    aclLock.ReleaseMutex();
                }
                }

                // 4. Configure LPAC registryRead (required by Winsock2/WSAStartup in LPAC) + WFP network capabilities
                AddNamedCapabilitySids("registryRead", rawCapSids);

                var capSidStrings = new List<string>();
                if (network)
                {
                    capSidStrings.Add("S-1-15-3-1"); // internetClient
                    capSidStrings.Add("S-1-15-3-3"); // privateNetworkClientServer
                    loopbackAdded = ModifyLoopbackExemption(acSidPtr, true);
                }
                else if (allowLoopback)
                {
                    // Loopback-only exemption + privateNetworkClientServer (without internetClient)
                    // permits binding a local loopback listener while keeping external internet blocked.
                    capSidStrings.Add("S-1-15-3-3"); // privateNetworkClientServer
                    loopbackAdded = ModifyLoopbackExemption(acSidPtr, true);
                }

                if (allowLoopback && !loopbackAdded)
                {
                    Console.Error.WriteLine("Could not apply the Windows AppContainer loopback exemption. Check local Windows policy and permissions.");
                    return 126;
                }

                for (int i = 0; i < capSidStrings.Count; i++)
                {
                    IntPtr cSid;
                    if (ConvertStringSidToSid(capSidStrings[i], out cSid))
                        rawCapSids.Add(cSid);
                }
                if (rawCapSids.Count > 0)
                {
                    int elemSize = Marshal.SizeOf(typeof(SID_AND_ATTRIBUTES));
                    capArrayPtr = Marshal.AllocHGlobal(elemSize * rawCapSids.Count);
                    for (int i = 0; i < rawCapSids.Count; i++)
                    {
                        Marshal.StructureToPtr(
                            new SID_AND_ATTRIBUTES { Sid = rawCapSids[i], Attributes = SE_GROUP_ENABLED },
                            IntPtr.Add(capArrayPtr, i * elemSize), false);
                    }
                }

                // 5. Create Win32 JobObject (enforced before child runs via CREATE_SUSPENDED)
                hJob = CreateSandboxJob(allowChildProcesses, memoryLimitMb);
                if (hJob == IntPtr.Zero)
                {
                    Console.Error.WriteLine("CreateJobObjectW failed (Win32 error " + Marshal.GetLastWin32Error() + ").");
                    return 126;
                }

                // 6. Create explicit inheritable stdio pipes
                var sa = new SECURITY_ATTRIBUTES { nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES)), bInheritHandle = true };
                if (!CreatePipe(out hOutR, out hOutW, ref sa, 0) || !CreatePipe(out hErrR, out hErrW, ref sa, 0))
                {
                    Console.Error.WriteLine("CreatePipe failed.");
                    return 126;
                }
                SetHandleInformation(hOutR, HANDLE_FLAG_INHERIT, 0);
                SetHandleInformation(hErrR, HANDLE_FLAG_INHERIT, 0);

                IntPtr childStdinHandle;
                if (stdinMode == "pipe" || stdinMode == "pipe-cancel-on-eof")
                {
                    if (!CreatePipe(out hInR, out hInW, ref sa, 0))
                    {
                        Console.Error.WriteLine("CreatePipe(stdin) failed.");
                        return 126;
                    }
                    SetHandleInformation(hInW, HANDLE_FLAG_INHERIT, 0);
                    childStdinHandle = hInR;
                }
                else
                {
                    hNul = CreateFileW("NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, ref sa, OPEN_EXISTING, 0, IntPtr.Zero);
                    childStdinHandle = hNul;
                }

                // 7. Build PROC_THREAD_ATTRIBUTE_LIST (SECURITY_CAPABILITIES + explicit HANDLE_LIST)
                IntPtr attrSize = IntPtr.Zero;
                InitializeProcThreadAttributeList(IntPtr.Zero, 3, 0, ref attrSize);
                attrList = Marshal.AllocHGlobal(attrSize);
                if (!InitializeProcThreadAttributeList(attrList, 3, 0, ref attrSize))
                {
                    Console.Error.WriteLine("InitializeProcThreadAttributeList failed.");
                    return 126;
                }

                var secCaps = new SECURITY_CAPABILITIES
                {
                    AppContainerSid = acSidPtr,
                    Capabilities = capArrayPtr,
                    CapabilityCount = (uint)rawCapSids.Count,
                    Reserved = 0
                };
                capsPtr = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(SECURITY_CAPABILITIES)));
                Marshal.StructureToPtr(secCaps, capsPtr, false);
                if (!UpdateProcThreadAttribute(attrList, 0, (IntPtr)PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES,
                    capsPtr, (IntPtr)Marshal.SizeOf(typeof(SECURITY_CAPABILITIES)), IntPtr.Zero, IntPtr.Zero))
                {
                    Console.Error.WriteLine("UpdateProcThreadAttribute(SECURITY_CAPABILITIES) failed.");
                    return 126;
                }

                // Opt out of ambient ALL APPLICATION PACKAGES read grants. Only
                // the sandbox's explicit package SID and restricted OS ACLs apply.
                packagePolicyPtr = Marshal.AllocHGlobal(sizeof(int));
                Marshal.WriteInt32(packagePolicyPtr, PROCESS_CREATION_ALL_APPLICATION_PACKAGES_OPT_OUT);
                if (!UpdateProcThreadAttribute(attrList, 0, (IntPtr)PROC_THREAD_ATTRIBUTE_ALL_APPLICATION_PACKAGES_POLICY,
                    packagePolicyPtr, (IntPtr)sizeof(int), IntPtr.Zero, IntPtr.Zero))
                {
                    Console.Error.WriteLine("Could not enforce less-privileged AppContainer policy.");
                    return 126;
                }

                var inheritHandles = new List<IntPtr> { hOutW, hErrW };
                if (childStdinHandle != IntPtr.Zero && childStdinHandle != new IntPtr(-1))
                {
                    inheritHandles.Insert(0, childStdinHandle);
                }
                handlesPtr = Marshal.AllocHGlobal(IntPtr.Size * inheritHandles.Count);
                Marshal.Copy(inheritHandles.ToArray(), 0, handlesPtr, inheritHandles.Count);
                if (!UpdateProcThreadAttribute(attrList, 0, (IntPtr)PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                    handlesPtr, (IntPtr)(IntPtr.Size * inheritHandles.Count), IntPtr.Zero, IntPtr.Zero))
                {
                    Console.Error.WriteLine("UpdateProcThreadAttribute(HANDLE_LIST) failed.");
                    return 126;
                }

                string commandLine;
                if (!string.IsNullOrEmpty(rawCommandLine))
                {
                    commandLine = rawCommandLine;
                }
                else
                {
                    var cmdParts = new List<string> { QuoteWinArg(exe) };
                    foreach (string a in args) cmdParts.Add(QuoteWinArg(a));
                    commandLine = string.Join(" ", cmdParts);
                }

                envBlock = BuildUnicodeEnvBlock(envDict);

                var si = new STARTUPINFOEX();
                si.StartupInfo.cb = Marshal.SizeOf(typeof(STARTUPINFOEX));
                // Use WinSta0\Default so AppContainer processes linking user32.dll initialize cleanly
                // even when spawned from a non-default desktop (CI runners, isolated sessions).
                si.StartupInfo.lpDesktop = @"WinSta0\Default";
                si.StartupInfo.dwFlags = (int)STARTF_USESTDHANDLES;
                si.StartupInfo.hStdInput = childStdinHandle;
                si.StartupInfo.hStdOutput = hOutW;
                si.StartupInfo.hStdError = hErrW;
                si.lpAttributeList = attrList;

                uint creationFlags = EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW | CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT;
                PROCESS_INFORMATION pi;
                bool started = CreateProcessW(
                    exe, commandLine, IntPtr.Zero, IntPtr.Zero, true,
                    creationFlags, envBlock, cwd, ref si, out pi);
                if (!started)
                {
                    int winErr = Marshal.GetLastWin32Error();
                    Console.Error.WriteLine("CreateProcessW in AppContainer failed (Win32 error " + winErr + ").");
                    return 126;
                }

                // Close child-side pipe handles in parent so EOF propagates cleanly.
                CloseHandle(hOutW); hOutW = IntPtr.Zero;
                CloseHandle(hErrW); hErrW = IntPtr.Zero;
                if (hInR != IntPtr.Zero) { CloseHandle(hInR); hInR = IntPtr.Zero; }
                if (hNul != IntPtr.Zero) { CloseHandle(hNul); hNul = IntPtr.Zero; }

                // Fail closed before any untrusted code executes if Windows did
                // not create the requested restricted token.
                if (!IsAppContainerProcess(pi.hProcess))
                {
                    TerminateProcess(pi.hProcess, 126);
                    WaitForSingleObject(pi.hProcess, 5000);
                    CloseHandle(pi.hThread);
                    CloseHandle(pi.hProcess);
                    Console.Error.WriteLine("Child token is not a verified Windows AppContainer token.");
                    return 126;
                }

                // Bind to JobObject BEFORE resuming the child's main thread.
                if (!AssignProcessToJobObject(hJob, pi.hProcess))
                {
                    int winErr = Marshal.GetLastWin32Error();
                    TerminateProcess(pi.hProcess, 126);
                    WaitForSingleObject(pi.hProcess, 5000);
                    CloseHandle(pi.hThread);
                    CloseHandle(pi.hProcess);
                    Console.Error.WriteLine("AssignProcessToJobObject failed (Win32 error " + winErr + ").");
                    return 126;
                }

                // Prepare cancel listener (named event + stdin EOF when stdinMode == "ignore")
                int cancelledFlag = 0;
                if (!string.IsNullOrEmpty(cancelEventName))
                {
                    try
                    {
                        bool createdNew;
                        cancelEvent = new EventWaitHandle(false, EventResetMode.ManualReset, cancelEventName, out createdNew);
                    }
                    catch { cancelEvent = null; }
                }

                Console.CancelKeyPress += (s, e) =>
                {
                    e.Cancel = true;
                    Interlocked.Exchange(ref cancelledFlag, 1);
                    try { TerminateJobObject(hJob, 137); } catch { }
                };

                // Pump stdout & stderr concurrently so pipes never deadlock.
                var stdoutStream = Console.OpenStandardOutput();
                var stderrStream = Console.OpenStandardError();
                var tOut = new Thread(() => PumpPipeToStream(hOutR, stdoutStream)) { IsBackground = true };
                var tErr = new Thread(() => PumpPipeToStream(hErrR, stderrStream)) { IsBackground = true };
                tOut.Start();
                tErr.Start();

                Thread tIn = null;
                if ((stdinMode == "pipe" || stdinMode == "pipe-cancel-on-eof") && hInW != IntPtr.Zero)
                {
                    tIn = new Thread(() =>
                    {
                        try
                        {
                            var parentIn = Console.OpenStandardInput();
                            byte[] buf = new byte[16384];
                            int n;
                            while ((n = parentIn.Read(buf, 0, buf.Length)) > 0)
                            {
                                uint written;
                                if (!WriteFile(hInW, buf, (uint)n, out written, IntPtr.Zero)) break;
                            }
                        }
                        catch { }
                        finally
                        {
                            if (hInW != IntPtr.Zero) { CloseHandle(hInW); hInW = IntPtr.Zero; }
                            if (stdinMode == "pipe-cancel-on-eof") Interlocked.Exchange(ref cancelledFlag, 1);
                        }
                    }) { IsBackground = true };
                    tIn.Start();
                }
                else if (stdinMode == "cancel-on-eof")
                {
                    // Parent keeps stdin open while running; closing stdin triggers immediate JobObject teardown + ACL cleanup.
                    var tCancel = new Thread(() =>
                    {
                        try
                        {
                            var parentIn = Console.OpenStandardInput();
                            byte[] buf = new byte[64];
                            while (parentIn.Read(buf, 0, buf.Length) > 0) { }
                        }
                        catch { }
                        if (Interlocked.Exchange(ref cancelledFlag, 1) == 0)
                        {
                            try { TerminateJobObject(hJob, 137); } catch { }
                        }
                    }) { IsBackground = true };
                    tCancel.Start();
                }

                // Do not dispatch if the supervising runtime exited during setup.
                if (WaitForSingleObject(supervisor, 0) != WAIT_TIMEOUT)
                {
                    TerminateJobObject(hJob, 137);
                    CloseHandle(pi.hThread);
                    CloseHandle(pi.hProcess);
                    return 137;
                }
                if (ResumeThread(pi.hThread) == uint.MaxValue)
                {
                    TerminateJobObject(hJob, 126);
                    CloseHandle(pi.hThread);
                    CloseHandle(pi.hProcess);
                    return 126;
                }
                CloseHandle(pi.hThread);
                if (reportDaemonReady)
                {
                    // Only the host helper can create this marker; the child
                    // gets its home/temp subdirectories, not the manifest parent.
                    string marker = Path.Combine(Path.GetDirectoryName(Path.GetFullPath(manifestPath)), "daemon-ready.flag");
                    using (new FileStream(marker, FileMode.CreateNew, FileAccess.Write, FileShare.Read)) { }
                }

                // Wait for child exit, timeout, or cancelEvent.
                var sw = Stopwatch.StartNew();
                bool timedOut = false;
                while (true)
                {
                    uint w = WaitForSingleObject(pi.hProcess, 50);
                    if (w == WAIT_OBJECT_0) break;
                    if (WaitForSingleObject(supervisor, 0) != WAIT_TIMEOUT || (cancelEvent != null && cancelEvent.WaitOne(0)) ||
                        (stdinMode == "pipe-cancel-on-eof" && Volatile.Read(ref cancelledFlag) != 0))
                    {
                        Interlocked.Exchange(ref cancelledFlag, 1);
                        TerminateJobObject(hJob, 137);
                        WaitForSingleObject(pi.hProcess, 2000);
                        break;
                    }
                    if (timeoutMs > 0 && sw.ElapsedMilliseconds >= timeoutMs)
                    {
                        timedOut = true;
                        TerminateJobObject(hJob, 124);
                        WaitForSingleObject(pi.hProcess, 2000);
                        break;
                    }
                }

                uint exitCode = 1;
                GetExitCodeProcess(pi.hProcess, out exitCode);
                CloseHandle(pi.hProcess);

                // Kill any remaining descendant processes in the JobObject immediately.
                TerminateJobObject(hJob, exitCode);

                // Drain stdout/stderr threads (bounded so stray handles can never hang cleanup).
                tOut.Join(1500);
                tErr.Join(1500);
                try { stdoutStream.Flush(); } catch { }
                try { stderrStream.Flush(); } catch { }

                if (timedOut) return 124;
                if (Volatile.Read(ref cancelledFlag) != 0) return 137;
                return unchecked((int)exitCode);
            }
            finally
            {
                if (hJob != IntPtr.Zero) { try { TerminateJobObject(hJob, 137); } catch { } CloseHandle(hJob); }
                if (supervisor != IntPtr.Zero) CloseHandle(supervisor);
                if (hOutR != IntPtr.Zero) CloseHandle(hOutR);
                if (hOutW != IntPtr.Zero) CloseHandle(hOutW);
                if (hErrR != IntPtr.Zero) CloseHandle(hErrR);
                if (hErrW != IntPtr.Zero) CloseHandle(hErrW);
                if (hInR != IntPtr.Zero) CloseHandle(hInR);
                if (hInW != IntPtr.Zero) CloseHandle(hInW);
                if (hNul != IntPtr.Zero) CloseHandle(hNul);
                if (cancelEvent != null) { try { cancelEvent.Dispose(); } catch { } }
                if (attrList != IntPtr.Zero) { DeleteProcThreadAttributeList(attrList); Marshal.FreeHGlobal(attrList); }
                if (capsPtr != IntPtr.Zero) Marshal.FreeHGlobal(capsPtr);
                if (packagePolicyPtr != IntPtr.Zero) Marshal.FreeHGlobal(packagePolicyPtr);
                if (handlesPtr != IntPtr.Zero) Marshal.FreeHGlobal(handlesPtr);
                if (capArrayPtr != IntPtr.Zero) Marshal.FreeHGlobal(capArrayPtr);
                foreach (IntPtr p in rawCapSids) { if (p != IntPtr.Zero) LocalFree(p); }
                if (envBlock != IntPtr.Zero) Marshal.FreeHGlobal(envBlock);

                // Clean up loopback exemption, ACLs, placeholders, and ephemeral AppContainer profile.
                if (loopbackAdded) ModifyLoopbackExemption(acSidPtr, false);

                try
                {
                    IntPtr sidStrPtr;
                    if (ConvertSidToStringSid(acSidPtr, out sidStrPtr))
                    {
                        string sidStr = Marshal.PtrToStringUni(sidStrPtr);
                        LocalFree(sidStrPtr);
                        var acSid = new SecurityIdentifier(sidStr);

                        using (var aclLock = LockSandboxAcls())
                        {
                            SandboxLeaseStore cleanupLeases = !string.IsNullOrEmpty(leasePath) ? LoadLeaseStore(leasePath) : null;
                            try
                            {
                                foreach (string d in grantedDirs) RemoveAclRule(d, true, acSid);
                                foreach (string f in grantedFiles) RemoveAclRule(f, false, acSid);
                                var handledPlaceholderKeys = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                                for (int r = protectedRoots.Count - 1; r >= 0; r--)
                                {
                                    var rec = protectedRoots[r];
                                    handledPlaceholderKeys.Add(rec.Key);
                                    bool isLastHolder = true;
                                    bool deletePlaceholder = rec.CreatedPlaceholder;
                                    HashSet<string> origProtectedSet = null;
                                    if (cleanupLeases != null && selfCreated > 0)
                                    {
                                        ProtectedLeaseEntry entry;
                                        if (cleanupLeases.Protected.TryGetValue(rec.Key, out entry) && entry != null)
                                        {
                                            PruneLeaseHolders(entry.Holders, selfPid, selfCreated, true);
                                            if (entry.Holders.Count > 0)
                                            {
                                                isLastHolder = false;
                                                deletePlaceholder = false;
                                            }
                                            else
                                            {
                                                deletePlaceholder = entry.CreatedPlaceholder || rec.CreatedPlaceholder;
                                                origProtectedSet = new HashSet<string>(entry.OrigProtected ?? new List<string>(), StringComparer.OrdinalIgnoreCase);
                                                cleanupLeases.Protected.Remove(rec.Key);
                                            }
                                        }
                                    }
                                    for (int i = rec.Touched.Count - 1; i >= 0; i--)
                                    {
                                        var st = rec.Touched[i];
                                        bool restoreInh = false;
                                        if (isLastHolder)
                                        {
                                            restoreInh = origProtectedSet != null
                                                ? !origProtectedSet.Contains(NormalizeLeaseKey(st.Path))
                                                : !st.WasProtected;
                                        }
                                        RestoreProtectedOverride(st, acSid, restoreInh);
                                    }
                                    if (isLastHolder && deletePlaceholder &&
                                        Directory.Exists(rec.RootPath) && !IsReparsePoint(rec.RootPath) &&
                                        Directory.GetFileSystemEntries(rec.RootPath).Length == 0)
                                    {
                                        try { Directory.Delete(rec.RootPath, false); } catch { }
                                    }
                                }
                                RestoreMandatoryLabels(mandatoryLabels, cleanupLeases, selfPid, selfCreated);
                                foreach (string placeholder in createdPlaceholderPaths)
                                {
                                    string pKey = NormalizeLeaseKey(placeholder);
                                    if (handledPlaceholderKeys.Contains(pKey)) continue;
                                    if (cleanupLeases != null && cleanupLeases.Protected.ContainsKey(pKey)) continue;
                                    if (!Directory.Exists(placeholder) || IsReparsePoint(placeholder)) continue;
                                    if (Directory.GetFileSystemEntries(placeholder).Length == 0)
                                    {
                                        try { Directory.Delete(placeholder, false); } catch { }
                                    }
                                }
                            }
                            finally
                            {
                                if (cleanupLeases != null) SaveLeaseStore(leasePath, cleanupLeases);
                                aclLock.ReleaseMutex();
                            }
                        }
                    }
                }
                catch { }

                FreeSid(acSidPtr);
                DeleteAppContainerProfile(profileName);
            }
        }

        private static void PumpPipeToStream(IntPtr hPipe, Stream target)
        {
            byte[] buf = new byte[16384];
            uint read;
            while (ReadFile(hPipe, buf, (uint)buf.Length, out read, IntPtr.Zero) && read > 0)
            {
                try { target.Write(buf, 0, (int)read); target.Flush(); }
                catch { break; }
            }
        }
    }
}
