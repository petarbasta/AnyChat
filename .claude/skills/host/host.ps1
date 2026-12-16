# Runs AnyChat on emulator data (never production) for this PC and, over Tailscale, a phone.
# Run from the checkout to serve. -Stop shuts the servers and forwards down.
param([switch]$Stop)

function Fail($message) { Write-Output "ERROR: $message"; exit 1 }

$root = git rev-parse --show-toplevel
if (-not $root) { Fail 'not inside a git checkout' }
$root = $root.Replace('/', '\')
$main = (git worktree list --porcelain | Select-Object -First 1).Substring(9).Replace('/', '\')
$temp = Join-Path $env:TEMP 'anychat-host'
$stateFile = Join-Path $temp 'forwards.txt'
New-Item -ItemType Directory -Force $temp | Out-Null

$tailscale = (Get-Command tailscale -ErrorAction SilentlyContinue).Source

function Get-Listeners($port) {
    Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue |
        Where-Object { -not $port -or $_.LocalPort -eq $port } |
        ForEach-Object {
            $process = Get-CimInstance Win32_Process -Filter "ProcessId=$($_.OwningProcess)"
            # Tailscale's own forwards listen on the same ports; they are not servers
            if ($process.Name -eq 'tailscaled.exe') { return }
            [pscustomobject]@{ Port = $_.LocalPort; Id = $_.OwningProcess; Command = "$($process.CommandLine)".Replace('/', '\') }
        }
}

# The AnyChat checkout a command line points into, or $null
function Get-Checkout($command) {
    if ($command -match ([regex]::Escape("$main\.claude\worktrees\") + '([^\\"]+)')) { return "$main\.claude\worktrees\$($Matches[1])" }
    if ($command -like "*$main\*") { return $main }
    return $null
}

function Test-DevServer($listener) { $listener.Command -match 'vite\.js' -and (Get-Checkout $listener.Command) }
# The Auth emulator's command line has no path, only the demo project's name
function Test-Emulator($listener) { $listener.Command -match 'demo-anychat' }

function Stop-Tree($id) {
    if (Get-Process -Id $id -ErrorAction SilentlyContinue) { taskkill /T /F /PID $id 2>$null | Out-Null }
}

# Where Tailscale forwards this port to, or $null
function Get-Forward($port) {
    if (-not $tailscale) { return $null }
    $config = & $tailscale serve status --json | Out-String | ConvertFrom-Json
    if ($config.TCP."$port") { return "$($config.TCP."$port".TCPForward)" }
    return $null
}

function Test-ForwardFree($port) {
    $target = Get-Forward $port
    return ($null -eq $target) -or ($target -eq "127.0.0.1:$port")
}

if ($Stop) {
    if (Test-Path $stateFile) {
        foreach ($port in Get-Content $stateFile) {
            if ((Get-Forward $port) -eq "127.0.0.1:$port") { & $tailscale serve "--tcp=$port" off | Out-Null }
        }
        Remove-Item $stateFile
    }
    $ours = @(Get-Listeners | Where-Object { (Test-DevServer $_) -or (Test-Emulator $_) })
    $ours | ForEach-Object { Stop-Tree $_.Id }
    Write-Output $(if ($ours) { 'Stopped the servers and removed the forwards.' } else { 'No servers were running.' })
    exit 0
}

# 0. Update from main
git fetch -q origin
if ($LASTEXITCODE) { Write-Output 'Could not fetch; continuing with what is here.' }
else {
    $branch = git branch --show-current
    $behind = [int](git rev-list --count 'HEAD..origin/main')
    if (-not $behind) { Write-Output 'Already up to date with origin/main.' }
    elseif ($branch -eq 'main') {
        git pull -q --ff-only
        Write-Output $(if ($LASTEXITCODE) { 'Could not fast-forward main; continuing as is.' } else { "Pulled $behind commit(s) into main." })
    } else {
        git merge -q --no-edit origin/main
        if ($LASTEXITCODE) {
            git merge --abort
            Write-Output 'Merging origin/main failed; continuing with the branch as is.'
        } else { Write-Output "Merged $behind commit(s) from origin/main." }
    }
}

# 1. Tailscale address (never the Wi-Fi/LAN one)
$ip = (Get-NetIPAddress -InterfaceAlias Tailscale -AddressFamily IPv4 -ErrorAction SilentlyContinue).IPAddress
if (-not $tailscale) { $ip = $null }

# 2. Emulators: reuse this checkout's, restart another checkout's
$auth = @(Get-Listeners 9099)
$store = @(Get-Listeners 8080)
$foreign = @($auth + $store | Where-Object { -not (Test-Emulator $_) })
if ($foreign) { Fail "port $($foreign[0].Port) is held by an unrelated program (process $($foreign[0].Id)): $($foreign[0].Command)" }
$reuse = $auth -and $store -and ((Get-Checkout $store[0].Command) -eq $root)
if (-not $reuse) {
    if ($auth -or $store) {
        Write-Output 'Restarting the emulators from this checkout.'
        $auth + $store | ForEach-Object { Stop-Tree $_.Id }
        Start-Sleep 2
    }
    $hosts = (Get-Content "$root\firebase.lan.json" -Raw | ConvertFrom-Json).emulators
    if ($hosts.firestore.host -ne '127.0.0.1' -or $hosts.auth.host -ne '127.0.0.1') { Fail 'firebase.lan.json must bind both emulators to 127.0.0.1' }
    $env:JAVA_TOOL_OPTIONS = '-Djdk.net.unixdomain.tmpdir=C:/nonexistent'
    Start-Process cmd -WindowStyle Hidden -WorkingDirectory $root -ArgumentList "/c npx --yes firebase-tools@latest emulators:start --only firestore,auth --project demo-anychat --config firebase.lan.json > `"$temp\emulators.log`" 2>&1"
}

# 3. Dev server: reuse this checkout's, stop other checkouts', move off a port something else holds
$port = $null
foreach ($server in @(Get-Listeners | Where-Object { Test-DevServer $_ })) {
    if ((Get-Checkout $server.Command) -eq $root -and -not $port) { $port = $server.Port }
    else { Write-Output "Stopping another AnyChat dev server on port $($server.Port)."; Stop-Tree $server.Id }
}
if (-not $port) {
    Start-Sleep 1
    $port = 5180
    while ((Get-Listeners $port) -or -not (Test-ForwardFree $port)) { $port++ }
    if ($port -ne 5180) { Write-Output "Port 5180 is taken by something else, so using $port." }
    # Worktrees sit inside the main checkout, so they can use its dependencies without a copy or a link.
    # One whose lockfile differs gets its own install instead.
    $install = $root
    if (-not (Test-Path "$root\node_modules\vite") -and
        (Get-Content "$root\package-lock.json" -Raw) -eq (Get-Content "$main\package-lock.json" -Raw -ErrorAction SilentlyContinue)) {
        $install = $main
    }
    if (-not (Test-Path "$install\node_modules\vite")) {
        Write-Output "Installing dependencies in $install."
        npm --prefix "$install" ci --silent
        if ($LASTEXITCODE) { Fail 'npm ci failed' }
    }
    Start-Process cmd -WindowStyle Hidden -WorkingDirectory $root -ArgumentList "/c node `"$install\node_modules\vite\bin\vite.js`" `"$root\.`" --host 127.0.0.1 --port $port --strictPort > `"$temp\vite.log`" 2>&1"
}

# Wait for all three ports
$deadline = (Get-Date).AddSeconds(120)
while (-not ((Get-Listeners 8080) -and (Get-Listeners 9099) -and (Get-Listeners $port))) {
    if ((Get-Date) -gt $deadline) { Fail "servers did not start; see the logs in $temp" }
    Start-Sleep 1
}

# 3b. Tailnet-only forwards, leaving any other serve config alone
if ($ip) {
    foreach ($forward in $port, 8080, 9099) {
        if (-not (Test-ForwardFree $forward)) { Fail "Tailscale already forwards port $forward somewhere else" }
        if (-not (Get-Forward $forward)) {
            & $tailscale serve --bg --tcp $forward "tcp://127.0.0.1:$forward" | Out-Null
            if ($LASTEXITCODE) { Fail "tailscale serve failed for port $forward" }
        }
        if (-not (Test-Path $stateFile) -or $forward -notin (Get-Content $stateFile)) { Add-Content $stateFile $forward }
    }
}

# 4. Check and print
$addresses = @('127.0.0.1') + @($ip | Where-Object { $_ })
foreach ($address in $addresses) {
    try { Invoke-WebRequest "http://${address}:$port/" -UseBasicParsing -TimeoutSec 30 | Out-Null }
    catch { Fail "http://${address}:$port/ did not answer: $($_.Exception.Message)" }
}
Write-Output ''
Write-Output "This PC: http://localhost:$port/"
if ($ip) { Write-Output "Phone:   http://${ip}:$port/  (Tailscale on, same account)" }
else { Write-Output 'Phone:   not available, no Tailscale adapter' }
Write-Output ''
Write-Output "This is fake data that resets when the emulators stop. If the phone gets stuck, Windows Firewall may be blocking ports $port, 8080 or 9099 on the Tailscale adapter."
Write-Output 'To shut it down, say "stop the server".'
