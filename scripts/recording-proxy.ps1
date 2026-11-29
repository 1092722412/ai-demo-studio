function Initialize-RecordingProxyApi {
    if ('StudioRecordingProxy' -as [type]) { return }
    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class StudioRecordingProxy {
    private const int ProxyBypass = 3;
    private const int PerConnectionOption = 75;
    private const int ProxySettingsChanged = 95;
    private const int Refresh = 37;

    [StructLayout(LayoutKind.Explicit)]
    private struct OptionValue {
        [FieldOffset(0)] public IntPtr String;
        [FieldOffset(4)] private int fileTimeHigh;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Option {
        public int Id;
        public OptionValue Value;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct OptionList {
        public int Size;
        public IntPtr Connection;
        public int Count;
        public int Error;
        public IntPtr Options;
    }

    [DllImport("wininet.dll", ExactSpelling = true, SetLastError = true)]
    private static extern bool InternetQueryOptionW(IntPtr handle, int option, IntPtr value, ref int length);

    [DllImport("wininet.dll", ExactSpelling = true, SetLastError = true)]
    private static extern bool InternetSetOptionW(IntPtr handle, int option, IntPtr value, int length);

    [DllImport("kernel32.dll")]
    private static extern IntPtr GlobalFree(IntPtr pointer);

    public static string Read() { return Access(null); }

    public static void Write(string bypass) { Access(bypass); }

    private static string Access(string bypass) {
        var data = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(Option)));
        var input = bypass == null ? IntPtr.Zero : Marshal.StringToHGlobalUni(bypass);
        var list = new OptionList { Size = Marshal.SizeOf(typeof(OptionList)), Count = 1, Options = data };
        var buffer = Marshal.AllocHGlobal(list.Size);
        try {
            // WinINet 也检查原生结构中的填充字节。
            Marshal.Copy(new byte[Marshal.SizeOf(typeof(Option))], 0, data, Marshal.SizeOf(typeof(Option)));
            Marshal.Copy(new byte[list.Size], 0, buffer, list.Size);
            Marshal.StructureToPtr(new Option { Id = ProxyBypass, Value = new OptionValue { String = input } }, data, false);
            Marshal.StructureToPtr(list, buffer, false);
            if (bypass != null) {
                if (!InternetSetOptionW(IntPtr.Zero, PerConnectionOption, buffer, list.Size)) throw new Win32Exception();
                InternetSetOptionW(IntPtr.Zero, ProxySettingsChanged, IntPtr.Zero, 0);
                InternetSetOptionW(IntPtr.Zero, Refresh, IntPtr.Zero, 0);
                return null;
            }
            int length = list.Size;
            if (!InternetQueryOptionW(IntPtr.Zero, PerConnectionOption, buffer, ref length)) {
                int lastError = Marshal.GetLastWin32Error();
                throw new Win32Exception(lastError, "WinINet query failed: " + lastError + ", length: " + length +
                    ", option: " + ((OptionList)Marshal.PtrToStructure(buffer, typeof(OptionList))).Error);
            }
            var value = ((Option)Marshal.PtrToStructure(data, typeof(Option))).Value.String;
            if (value == IntPtr.Zero) return "";
            try { return Marshal.PtrToStringUni(value); }
            finally { GlobalFree(value); }
        } finally {
            if (input != IntPtr.Zero) Marshal.FreeHGlobal(input);
            Marshal.FreeHGlobal(data);
            Marshal.FreeHGlobal(buffer);
        }
    }
}
'@
}

function Add-RecordingProxyRule([string] $Current, [string] $Rule) {
    if (($Current -split ';').Trim() -contains $Rule) { return $Current }
    if (!$Current -or $Current.EndsWith(';')) { return $Current + $Rule }
    return $Current + ';' + $Rule
}

function Remove-RecordingProxyRule([string] $Current, [string] $Rule, [string] $Original, [string] $Applied) {
    if ($Current -ceq $Applied) { return $Original }
    return (($Current -split ';' | Where-Object { $_.Trim() -ne $Rule }) -join ';')
}

function Test-RecordingManualProxy {
    return (Get-ItemPropertyValue 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings' -Name ProxyEnable -ErrorAction SilentlyContinue) -eq 1
}

function Read-RecordingProxyBypass {
    Initialize-RecordingProxyApi
    return [StudioRecordingProxy]::Read()
}

function Write-RecordingProxyBypass([string] $Value) {
    [StudioRecordingProxy]::Write($Value)
}
