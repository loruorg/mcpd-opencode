# Presses Ctrl+C in the console of another process. Windows has no signal that a program can send for it.
# Programs that start in an SSH session ignore Ctrl+C, and so do their children. There, call
# SetConsoleCtrlHandler(NULL, FALSE) in the shell before the tests.
param([Parameter(Mandatory)][uint32]$Id)
$ErrorActionPreference = 'Stop'
$console = Add-Type -PassThru -Namespace Test -Name Console -MemberDefinition @'
[DllImport("kernel32.dll", SetLastError = true)] public static extern bool FreeConsole();
[DllImport("kernel32.dll", SetLastError = true)] public static extern bool AttachConsole(uint id);
[DllImport("kernel32.dll", SetLastError = true)] public static extern bool SetConsoleCtrlHandler(IntPtr handler, bool add);
[DllImport("kernel32.dll", SetLastError = true)] public static extern bool GenerateConsoleCtrlEvent(uint key, uint group);
'@
$output = [Console]::Out
[void]$console::FreeConsole()
if (-not $console::AttachConsole($Id)) { throw "Process $Id has no console" }
# This process is now in that console too, and must not stop itself.
[void]$console::SetConsoleCtrlHandler([IntPtr]::Zero, $true)
$output.WriteLine('now')
$output.Flush()
if (-not $console::GenerateConsoleCtrlEvent(0, 0)) { throw 'Windows did not send Ctrl+C' }
