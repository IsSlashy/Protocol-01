# Test tooling (WP10f, devnet only, not product code): start the local worker (Railway role) detached and hidden.
# Args: tag, port, log dir (Windows path). Runs scripts/bench/wp10d/worker.sh of the tree this script is in.
param([string]$Tag, [string]$Port, [string]$LogDir)
$bash = "C:\Program Files\Git\bin\bash.exe"
$out = Join-Path $LogDir "worker-start-$Tag.out"
$unix = $LogDir.Replace('\', '/')
$worker = (Join-Path $PSScriptRoot "..\wp10d\worker.sh" | Resolve-Path).Path.Replace('\', '/')
Start-Process -FilePath $bash -ArgumentList @('-l', '-c', "bash '$worker' $Tag $Port '$unix'") -WindowStyle Hidden -RedirectStandardOutput $out -RedirectStandardError "$out.err"
