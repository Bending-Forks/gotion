# Installs Gotion on Windows: checks that WSL 2 and Docker Desktop are ready, then runs install.sh in a WSL
# distribution, with the same arguments (deploy/README.md). From the root of the repository:
#   powershell -ExecutionPolicy Bypass -File deploy\kubernetes\install.ps1 [install.sh options]
# GOTION_WSL_DISTRO names the distribution, the default one of WSL otherwise.

function Stop-Install([string]$Message) {
  [Console]::Error.WriteLine("install.ps1: $Message")
  exit 1
}

$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)

# bash in WSL refuses a script with Windows line endings, and install.sh does not parse a manifest with them:
# a checkout made before .gitattributes may keep them
$crlf = @(Get-ChildItem -Path $PSScriptRoot -Recurse -File -Include '*.sh', '*.yaml', '*.yml' |
    Where-Object { [IO.File]::ReadAllText($_.FullName).Contains("`r") } |
    ForEach-Object { 'deploy/kubernetes/' + $_.FullName.Substring($PSScriptRoot.Length + 1).Replace('\', '/') })
if ($crlf.Count -gt 0) {
  # git checks out again only a file that is missing, and then with the line endings of .gitattributes
  Stop-Install "$($crlf -join ' ') have Windows line endings, which install.sh does not read: commit your changes in deploy/kubernetes, then from the root of the repository run Remove-Item -Recurse deploy\kubernetes; git checkout -- deploy/kubernetes"
}

$distro = $env:GOTION_WSL_DISTRO
$target = @()
if ($distro) { $target = @('-d', $distro) }

# WSL 2 with a Linux distribution of its own: Docker Desktop reaches no WSL 1 distribution, and its own has no bash
$probe = @(& wsl @target --exec sh -c 'echo $WSL_DISTRO_NAME; uname -r' 2> $null)
if ($LASTEXITCODE -ne 0 -or $probe.Count -lt 2) {
  Stop-Install 'WSL 2 has no Linux distribution to run install.sh in: run wsl --install in a PowerShell as administrator and restart Windows, or wsl --install -d Ubuntu if WSL is already there'
}
$name = $probe[0].Trim()
if (-not $name) { $name = if ($distro) { $distro } else { '<distribution>' } }
if ($name -like 'docker-desktop*') {
  Stop-Install "the WSL distribution is $name, the one of Docker Desktop: set GOTION_WSL_DISTRO to a Linux distribution of wsl --list, or install one with wsl --install -d Ubuntu"
}
if ($probe[1] -notmatch 'WSL2') {
  Stop-Install "$name runs on WSL 1, which Docker Desktop does not reach: run wsl --set-version $name 2"
}

if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
  Stop-Install 'Docker Desktop is not installed: run winget install Docker.DockerDesktop, then start it'
}
& docker info *> $null
if ($LASTEXITCODE -ne 0) {
  Stop-Install 'Docker does not answer: start Docker Desktop and wait until its engine is running'
}
& wsl @target --exec docker info *> $null
if ($LASTEXITCODE -ne 0) {
  Stop-Install "Docker does not answer in $name`: in Docker Desktop, turn on Settings > Resources > WSL integration for $name"
}

# WSL takes from Windows only the variables WSLENV names
$forward = @('GHCR_USERNAME', 'GHCR_TOKEN', 'GOTION_ADMIN_EMAIL', 'GOTION_ADMIN_PASSWORD') | Where-Object { [Environment]::GetEnvironmentVariable($_) }
if ($forward) {
  $env:WSLENV = (@($env:WSLENV -split ':') + $forward | Where-Object { $_ }) -join ':'
}

& wsl @target --cd $root --exec bash deploy/kubernetes/install.sh @args
$status = $LASTEXITCODE
if ($status -eq 0) {
  Write-Host "The kubectl and kind commands above run in WSL: open it with wsl $($target -join ' ')"
}
exit $status
