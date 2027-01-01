# Smoke test for a built twanagent-server: version, ctl, install, serve, run_command, and project ops.
# Installs into a throwaway data folder and uses the live port 8731.
#
#   pwsh scripts/smoke-server.ps1 <path to twanagent-server.exe>
param([Parameter(Mandatory = $true)][string]$Binary)
$ErrorActionPreference = 'Stop'

$Binary = (Resolve-Path -LiteralPath $Binary).Path
$manifest = Get-Content -Raw (Join-Path $PSScriptRoot '..\src-tauri\service\Cargo.toml')
if ($manifest -notmatch '(?m)^version = "([^"]+)"') { throw 'No version in the service Cargo.toml' }
$version = $Matches[1]

function Assert($ok, $what) { if (-not $ok) { throw "Smoke test failed: $what" } }

# Runs the program with bytes on stdin. Stdin stays open, so nothing may wait for EOF.
function Invoke-Server([string]$exe, [string[]]$arguments, [byte[]]$stdin) {
  $info = [Diagnostics.ProcessStartInfo]::new($exe)
  if ($fakeHome) { $info.Environment['USERPROFILE'] = $fakeHome; $info.Environment['HOME'] = $fakeHome }
  foreach ($arg in $arguments) { $info.ArgumentList.Add($arg) }
  $info.UseShellExecute = $false
  $info.RedirectStandardInput = $true
  $info.RedirectStandardOutput = $true
  $info.RedirectStandardError = $true
  $process = [Diagnostics.Process]::Start($info)
  $out = [IO.MemoryStream]::new()
  $reading = $process.StandardOutput.BaseStream.CopyToAsync($out)
  $errors = $process.StandardError.ReadToEndAsync()
  if ($stdin) {
    $process.StandardInput.BaseStream.Write($stdin, 0, $stdin.Length)
    $process.StandardInput.BaseStream.Flush()
  }
  if (-not $process.WaitForExit(180000)) { $process.Kill($true); throw "Timed out: $($arguments -join ' ')" }
  $process.WaitForExit()
  $null = $reading.Wait(10000)
  [pscustomobject]@{ Code = $process.ExitCode; Out = $out.ToArray(); Err = $errors.Result }
}

function Invoke-Ctl([string]$exe, [string]$op, $request = @{}, [switch]$Fails) {
  $body = [Text.Encoding]::UTF8.GetBytes(($request | ConvertTo-Json -Compress -Depth 10))
  $frame = [Text.Encoding]::ASCII.GetBytes($body.Length.ToString('x8')) + $body
  $run = Invoke-Server $exe @('ctl', $op, '--data', $data) $frame
  $text = [Text.Encoding]::ASCII.GetString($run.Out)
  if ($text -notmatch 'TWANCTL:([0-9a-f]{8})(\{.*\})') { throw "ctl $op gave no reply: $text $($run.Err)" }
  $reply = $Matches[2] | ConvertFrom-Json
  if ($Fails) {
    Assert (-not $reply.ok) "ctl $op should have failed"
    Write-Host "ctl $op refused ok"
    return $reply
  }
  if (-not $reply.ok) { throw "ctl $op failed: $($reply.error)" }
  Write-Host "ctl $op ok"
  $reply
}

$reported = (& $Binary --version).Trim()
Assert ($reported -eq "twanagent-server $version") "--version printed '$reported'"
$image = [Text.Encoding]::Latin1.GetString([IO.File]::ReadAllBytes($Binary))
Assert ($image.Contains('twanagent-ctl-version:')) 'the ctl mark is missing from the binary'
$fakeHome = $null

$root = Join-Path ([IO.Path]::GetTempPath()) ("twanagent smoke " + [guid]::NewGuid().ToString('N'))
$data = Join-Path $root 'data'
$project = Join-Path $root 'project'
New-Item -ItemType Directory -Force -Path $project | Out-Null
$installed = Join-Path $data (Join-Path 'bin' ('twanagent-server' + [IO.Path]::GetExtension($Binary)))
$token = 'ab' * 32
$call = @{ project = $project; token = $token; frame = @{ type = 'list_conversations' } }

try {
  $hello = Invoke-Ctl $Binary 'hello'
  Assert ($hello.data.version -eq $version) 'ctl hello version'

  # Project ops run against a throwaway home.
  $fakeHome = Join-Path $root 'home'
  New-Item -ItemType Directory -Force -Path $fakeHome | Out-Null
  $homeDir = (Invoke-Ctl $Binary 'project.home').text
  if ($IsWindows) { Assert ($homeDir -match '^[A-Z]:/') "home is not a drive path: $homeDir" }
  $app = (Invoke-Ctl $Binary 'project.create' @{ path = "$homeDir/projects/my app" }).text
  Assert ((Invoke-Ctl $Binary 'project.list').text -match 'projects/my app') 'project.list'
  Assert (@((Invoke-Ctl $Binary 'project.browse' @{ path = "$homeDir/projects" }).data.folders) -contains 'my app') 'project.browse'

  $null = Invoke-Ctl $Binary 'fs.write' @{ root = $app; path = 'src/a.txt'; contents = "one`r`nneedle`r`n" }
  Assert ((Invoke-Ctl $Binary 'fs.read' @{ root = $app; path = 'src/a.txt' }).text -eq "one`r`nneedle`r`n") 'fs.read'
  Assert ((Invoke-Ctl $Binary 'fs.list' @{ root = $app }).text -eq 'src/') 'fs.list'
  Assert ((Invoke-Ctl $Binary 'fs.tree' @{ root = $app }).text -match 'src/a.txt') 'fs.tree'
  Assert ((Invoke-Ctl $Binary 'fs.grep' @{ root = $app; pattern = 'NEEDLE' }).text -match 'src/a.txt:2:') 'fs.grep'
  Assert ((Invoke-Ctl $Binary 'fs.glob' @{ root = $app; pattern = '*.txt' }).text -eq 'src/a.txt') 'fs.glob'
  $null = Invoke-Ctl $Binary 'fs.mkdir' @{ root = $app; path = 'lib' }
  $null = Invoke-Ctl $Binary 'fs.move' @{ root = $app; path = 'src/a.txt'; to = 'lib/b.txt' }
  $null = Invoke-Ctl $Binary 'fs.delete' @{ root = $app; paths = @('lib') }
  $null = Invoke-Ctl $Binary 'fs.read' @{ root = $app; path = '../outside' } -Fails

  $ran = (Invoke-Ctl $Binary 'exec.run' @{ root = $app; command = "echo first`necho second`nexit 3"; timeout = 30 }).data
  Assert ($ran.stdout -match 'first' -and $ran.stdout -match 'second' -and $ran.exit_code -eq 3) "exec.run: $($ran | ConvertTo-Json -Compress)"
  if ($IsWindows) {
    $null = Invoke-Ctl $Binary 'fs.write' @{ root = $app; path = 'src/shim.cmd'; contents = "@echo in-shim`r`n@exit /b 4`r`n" }
    $ran = (Invoke-Ctl $Binary 'exec.run' @{ root = $app; command = "cd src && shim`n(.\shim & echo after-shim)`nshim"; timeout = 30 }).data
    Assert ($ran.stdout -match 'in-shim' -and $ran.stdout -match 'after-shim' -and $ran.exit_code -eq 4) "batch shim: $($ran | ConvertTo-Json -Compress)"
    $null = Invoke-Ctl $Binary 'fs.delete' @{ root = $app; paths = @('src/shim.cmd') }
  }
  if ((Invoke-Ctl $Binary 'git.version').text -match 'git version') {
    $git = (Invoke-Ctl $Binary 'git.run' @{ root = $app; args = @('init', '-q') }).data
    Assert ($git.exit_code -eq 0) "git init: $($git.stderr)"
    $git = (Invoke-Ctl $Binary 'git.run' @{ root = $app; args = @('status', '--porcelain') }).data
    Assert ($git.exit_code -eq 0) "git status: $($git.stderr)"
  }

  $seed = (Invoke-Ctl $Binary 'seed.begin' @{ name = 'seeded' }).text
  $null = Invoke-Ctl $Binary 'seed.put' @{ name = 'seeded'; id = $seed; files = @(@{ path = 'a/b.txt'; data = 'aGk=' }) }
  $seeded = (Invoke-Ctl $Binary 'seed.finish' @{ name = 'seeded'; id = $seed }).text
  Assert ((Invoke-Ctl $Binary 'fs.read' @{ root = $seeded; path = 'a/b.txt' }).text -eq 'hi') 'seeded file'

  Assert ((Invoke-Ctl $Binary 'cli.probe').text -match '(?m)^xai\t') 'cli.probe'
  $null = Invoke-Ctl $Binary 'caps.write' @{ skills = @(@{ path = '.grok/skills/smoke/SKILL.md'; contents = 'smoke' }) }
  Assert (@((Invoke-Ctl $Binary 'caps.read').data.skills)[0].contents -eq 'smoke') 'caps.read'
  $fakeHome = $null

  $made = Invoke-Ctl $Binary 'install' @{ version = $version; sha256 = (Get-FileHash -LiteralPath $Binary).Hash }
  Write-Host "kept up by: $($made.data.keepalive)"
  Assert (Test-Path -LiteralPath $installed) 'the program was not installed'

  $null = Invoke-Ctl $installed 'pair' @{ token = $token; mode = 'add' }
  $null = Invoke-Ctl $installed 'identity' @{ fresh = '0123456789abcdef0123456789abcdef' }
  $null = Invoke-Ctl $installed 'keys.set' @{ keys = @{ xai = 'smoke-key' } }
  $seen = Invoke-Ctl $installed 'status'
  Assert $seen.data.running 'the server is not running'
  Assert ($seen.text -notmatch $token) 'status printed the token'

  if ($IsWindows) {
    $acl = Get-Acl -LiteralPath $data
    Assert $acl.AreAccessRulesProtected 'the data folder inherits access rules'
    $sids = @($acl.Access | ForEach-Object { $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value } | Sort-Object -Unique)
    $me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    Assert ($sids.Count -eq 2 -and $sids -contains $me -and $sids -contains 'S-1-5-18') "unexpected access list: $($sids -join ', ')"
  }

  $socket = [Net.WebSockets.ClientWebSocket]::new()
  $limit = [Threading.CancellationTokenSource]::new(15000)
  $null = $socket.ConnectAsync([uri]'ws://127.0.0.1:8731', $limit.Token).GetAwaiter().GetResult()
  $greeting = [Text.Encoding]::UTF8.GetBytes((@{ type = 'hello'; version = 1; token = $token } | ConvertTo-Json -Compress))
  $null = $socket.SendAsync([ArraySegment[byte]]::new($greeting), 'Text', $true, $limit.Token).GetAwaiter().GetResult()
  $buffer = [byte[]]::new(65536)
  $got = $socket.ReceiveAsync([ArraySegment[byte]]::new($buffer), $limit.Token).GetAwaiter().GetResult()
  $answer = [Text.Encoding]::UTF8.GetString($buffer, 0, $got.Count) | ConvertFrom-Json
  Assert ($answer.type -eq 'hello') 'the live socket refused hello'
  $socket.Dispose()

  $listed = Invoke-Ctl $installed 'call' $call
  Assert ($listed.data.type -eq 'conversations') 'ctl call'
  if ($IsWindows) {
    $forwarded = Invoke-Ctl $installed 'forward' $call
    Assert ($forwarded.data.type -eq 'conversations') 'ctl forward'
  }

  $body = [Text.Encoding]::UTF8.GetBytes(($call | ConvertTo-Json -Compress))
  $size = [BitConverter]::GetBytes([int]$body.Length)
  [Array]::Reverse($size)
  $once = Invoke-Server $installed @('--call', '--project', $project, '--data', $data) ($size + $body)
  Assert ($once.Code -eq 0 -and $once.Out.Length -gt 4) "--call: $($once.Err)"

  $check = Invoke-Ctl $installed 'selftest'
  Assert ($check.data.output -eq 'twanagent-ok') 'run_command output'

  # A second install swaps out the running program.
  $null = Invoke-Ctl $Binary 'install' @{ version = $version }
  $null = Invoke-Ctl $installed 'restart'
  $null = Invoke-Ctl $installed 'github.set' @{ token = 'github_pat_smoketest0123456789' }
  if ($IsWindows) {
    $filled = (Invoke-Ctl $installed 'exec.run' @{ root = $app; command = 'if defined GH_TOKEN echo has-token' }).data
    Assert ($filled.stdout -match 'has-token') 'GH_TOKEN was not passed on'
  }
  $null = Invoke-Ctl $installed 'github.clear'

  $null = Invoke-Ctl $installed 'stop'
  $held = Invoke-Server $installed @('--serve', '--keepalive', '--data', $data) $null
  Assert ($held.Code -eq 0) 'a held keepalive launch failed'
  $seen = Invoke-Ctl $installed 'status'
  Assert (-not $seen.data.running) 'the server did not stop'
  $null = Invoke-Ctl $installed 'forget'
  Write-Host 'twanagent-server smoke test passed'
}
finally {
  $fakeHome = $null
  if (Test-Path -LiteralPath $installed) { try { $null = Invoke-Ctl $installed 'stop' } catch { Write-Warning $_ } }
  if ($IsWindows) {
    $task = 'TwanAgent Server ' + [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    Unregister-ScheduledTask -TaskName $task -Confirm:$false -ErrorAction SilentlyContinue
  }
  Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue
}
