# AI Brain Cloudflare Tunnel Launcher
# Keeps cloudflared running and writes URL to tunnel-url.txt
Set-Location $PSScriptRoot

# Kill any existing cloudflared
Get-Process -Name "cloudflared" -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Sleep -Seconds 1

# Remove old log
Remove-Item -Path "cloudflared.log" -ErrorAction SilentlyContinue
Remove-Item -Path "tunnel-url.txt" -ErrorAction SilentlyContinue

Write-Host "Starting cloudflared tunnel to http://127.0.0.1:4100..."
Write-Host "Logs: $PSScriptRoot\cloudflared.log"

# Start cloudflared in foreground so it stays alive
$proc = Start-Process -FilePath ".\cloudflared.exe" `
    -ArgumentList "tunnel --url http://127.0.0.1:4100 --logfile cloudflared.log" `
    -PassThru -WindowStyle Normal

Write-Host "PID: $($proc.Id)"

# Wait for URL to appear in log
$waited = 0
while ($waited -lt 30) {
    Start-Sleep -Seconds 2
    $waited += 2
    $urlLine = Get-Content cloudflared.log -ErrorAction SilentlyContinue |
               Select-String "trycloudflare\.com" |
               Select-Object -Last 1
    if ($urlLine) {
        $match = [regex]::Match($urlLine.Line, 'https://[a-z0-9\-]+\.trycloudflare\.com')
        if ($match.Success) {
            $url = $match.Value
            Write-Host ""
            Write-Host "============================================"
            Write-Host "  TUNNEL URL: $url"
            Write-Host "============================================"
            Write-Host ""
            Set-Content -Path "tunnel-url.txt" -Value $url
            Write-Host "URL saved to tunnel-url.txt"
            break
        }
    }
}

Write-Host "Tunnel is running. Press Ctrl+C to stop."
Wait-Process -Id $proc.Id
