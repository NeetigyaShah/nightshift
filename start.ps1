# NightCrew in one command on Windows. Sets up Ubuntu in WSL if needed, then runs start.sh inside it.
#   powershell -ExecutionPolicy Bypass -File start.ps1 [OWNER/REPO] [--status] [--change]
$ErrorActionPreference = 'Stop'
$env:WSL_UTF8 = '1'
$distro = 'Ubuntu-24.04'
$installed = @(wsl.exe --list --quiet 2>$null) | ForEach-Object { $_.Trim() }
if ($installed -notcontains $distro) {
  Write-Host 'Installing Ubuntu. Windows may ask for permission. Choose a Linux user name and password when asked.'
  wsl.exe --install -d $distro --no-launch
  if ($LASTEXITCODE -ne 0) { throw 'Ubuntu did not install. Restart Windows and run this command again.' }
  Write-Host 'After you choose the user name and password, type  exit  to continue here.'
  wsl.exe -d $distro
}
if ((wsl.exe -d $distro -- id -u).Trim() -eq '0') { throw "Ubuntu has no normal user yet. Run 'wsl -d $distro' once, create one, then run this again." }

# Windows must not sleep while NightCrew is working.
Add-Type -Namespace NightCrew -Name Power -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint flags);'
[void][NightCrew.Power]::SetThreadExecutionState([uint32]2147483649)
try {
  $source = (wsl.exe -d $distro -- wslpath -a ($PSScriptRoot -replace '\\', '/')).Trim()
  wsl.exe -d $distro -- bash "$source/scripts/from-windows.sh" @args
  exit $LASTEXITCODE
} finally { [void][NightCrew.Power]::SetThreadExecutionState([uint32]2147483648) }
