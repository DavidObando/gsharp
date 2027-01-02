param(
    [Parameter(Mandatory = $true)]
    [string]$Publisher
)

# VsixPublisher's own -oidc token exchange sends no api-version and the Marketplace rejects it
# (microsoft/vsmarketplace#2310). This does the exchange as the pinned @vscode/vsce does (out/oidc.js)
# and returns the short-lived credential for VsixPublisher -personalAccessToken.
$ErrorActionPreference = "Stop"

if (-not $env:ACTIONS_ID_TOKEN_REQUEST_URL -or -not $env:ACTIONS_ID_TOKEN_REQUEST_TOKEN) {
    throw "GitHub Actions did not provide an OIDC token request URL and token. The job needs 'id-token: write'."
}

$separator = if ($env:ACTIONS_ID_TOKEN_REQUEST_URL.Contains("?")) { "&" } else { "?" }
$oidc = (Invoke-RestMethod -Method Get `
    -Uri "$($env:ACTIONS_ID_TOKEN_REQUEST_URL)${separator}audience=marketplace.visualstudio.com" `
    -Headers @{ Accept = "application/json"; Authorization = "Bearer $($env:ACTIONS_ID_TOKEN_REQUEST_TOKEN)" }).value
if (-not $oidc) {
    throw "The GitHub Actions OIDC token response has no token."
}
Write-Host "::add-mask::$oidc"

$credential = (Invoke-RestMethod -Method Post `
    -Uri "https://marketplace.visualstudio.com/_apis/gallery/token?api-version=7.2-preview.1" `
    -Headers @{ Accept = "application/json"; Authorization = "FederatedToken $oidc" } `
    -ContentType "application/json" `
    -Body (@{ publisherName = $Publisher } | ConvertTo-Json -Compress)).credential
if (-not $credential) {
    throw "The Marketplace OIDC token exchange response has no credential."
}
Write-Host "::add-mask::$credential"
return $credential
