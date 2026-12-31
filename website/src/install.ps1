# Install 404-agent on Windows, or update it. In PowerShell:
#
#   irm https://404agent.dev/install.ps1 | iex
#   & ([scriptblock]::Create((irm https://404agent.dev/install.ps1))) link CODE     then runs: 404-agent link CODE
#
# It puts the latest release in %LOCALAPPDATA%\Programs\404-agent and adds that to your PATH. It never needs an administrator.
# If something is missing, it says what to install and stops.
# For Linux and macOS there's https://404agent.dev/install.sh

& {
	# Settings made here end here: the window it's run in stays as it was.
	$ErrorActionPreference = 'Stop'
	$ProgressPreference = 'SilentlyContinue' # the progress bar makes PowerShell 5 download many times slower
	[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

	try {
		if ([Environment]::OSVersion.Platform -ne 'Win32NT') { throw 'this is for Windows. On Linux and macOS:  curl -fsSL https://404agent.dev/install.sh | sh' }

		$app = if ($env:SP404_AGENT_APP) { $env:SP404_AGENT_APP } else { Join-Path $env:LOCALAPPDATA 'Programs\404-agent' }
		$from = if ($env:SP404_AGENT_DOWNLOAD) { $env:SP404_AGENT_DOWNLOAD } else { 'https://github.com/silvabyte/404-agent/releases/latest/download' }
		$pack = '404-agent-windows-x64.zip' # Windows on ARM runs it too
		$exe = Join-Path $app '404-agent.exe'
		$new = Join-Path ([IO.Path]::GetTempPath()) ('404-agent-' + [Guid]::NewGuid())

		if (-not (Get-Command git -ErrorAction SilentlyContinue)) { throw 'install git first, open a new terminal, then run this again:  winget install Git.Git' }
		if (-not (Get-Command ffmpeg -ErrorAction SilentlyContinue)) { Write-Host 'Note: install ffmpeg too, to load mp3 and flac:  winget install Gyan.FFmpeg' }
		if ((Test-Path $app) -and (Get-ChildItem $app -Force) -and -not (Test-Path $exe)) { throw "$app is in the way. Move it, then run this again." }

		New-Item -ItemType Directory -Force $new, $app | Out-Null
		Write-Host 'Downloading 404-agent...'
		foreach ($f in "$pack.sha256", $pack) {
			try { Invoke-WebRequest -UseBasicParsing "$from/$f" -OutFile (Join-Path $new $f) }
			catch { throw "can't download $from/$f. Is this computer online? If so, a new release may still be on its way: try again in a few minutes." }
		}
		$want = ((Get-Content (Join-Path $new "$pack.sha256") -Raw) -split '\s+')[0]
		# Not Get-FileHash and Expand-Archive: Windows PowerShell started from PowerShell 7 doesn't find those.
		$sha = [Security.Cryptography.SHA256]::Create()
		$got = [BitConverter]::ToString($sha.ComputeHash([IO.File]::ReadAllBytes((Join-Path $new $pack)))) -replace '-'
		if ($got -ne $want) { throw 'the download is damaged. Run this again.' }
		Add-Type -AssemblyName System.IO.Compression.FileSystem
		[IO.Compression.ZipFile]::ExtractToDirectory((Join-Path $new $pack), (Join-Path $new 'app'))
		$version = & (Join-Path $new 'app\404-agent.exe') --version
		if ($LASTEXITCODE -ne 0) { throw "this computer can't run 404-agent. It needs 64-bit Windows 10 or newer." }

		# Windows won't replace a program that's running, but it can be moved aside. What's left from last time goes now.
		Get-ChildItem $app -Filter '*.old' | Remove-Item -Force -ErrorAction SilentlyContinue
		foreach ($f in Get-ChildItem (Join-Path $new 'app')) {
			$old = Join-Path $app $f.Name
			if (Test-Path $old) { Move-Item $old "$old.$([Guid]::NewGuid().ToString('N').Substring(0, 8)).old" }
			Move-Item $f.FullName $old
		}
		Write-Host "Installed 404-agent $version."

		if (-not $env:SP404_AGENT_APP) {
			# Read and written as it is, with any %NAMES% in it: the usual way fills those in for good.
			$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
			$path = [string]$key.GetValue('Path', '', 'DoNotExpandEnvironmentNames')
			if (($path -split ';') -notcontains $app) {
				$key.SetValue('Path', ((@($path -split ';' | Where-Object { $_ }) + $app) -join ';'), 'ExpandString')
				# Tells programs that are open, like the one that starts new terminals.
				[Environment]::SetEnvironmentVariable('SP404_AGENT_INSTALLED', $null, 'User')
				Write-Host "Added $app to your PATH."
			}
			$key.Close()
		}
		if (($env:Path -split ';') -notcontains $app) { $env:Path += ";$app" }
	}
	catch {
		# Not `exit`: that would close the window it's run in.
		$global:LASTEXITCODE = 1
		Write-Host "404-agent: $($_.Exception.Message)" -ForegroundColor Red
		return
	}
	finally { if ($new) { Remove-Item $new -Recurse -Force -ErrorAction SilentlyContinue } }

	$home404 = if ($env:SP404_AGENT_HOME) { $env:SP404_AGENT_HOME } else { Join-Path $env:USERPROFILE '.404-agent' }
	if ($args.Count) { & $exe @args }
	# So the background link runs the new version.
	elseif (Test-Path (Join-Path $home404 'link.txt')) { & $exe restart }
	else { Write-Host 'Next: plug in the 404, then run 404-agent doctor' }
} @args
