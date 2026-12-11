# Sets DATABASE_URL for THIS PowerShell window only, without showing it on screen or saving it anywhere.
# Run it with a leading dot and a space so the variable stays in your window:
#     . .\scripts\use-database.ps1
$secure = Read-Host "Paste the Supabase connection string (your typing is hidden)" -AsSecureString
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try { $value = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
if ($value -notmatch '^postgres(ql)?://') {
  Write-Host "That does not look like a Postgres connection string (it should start with postgresql://). Nothing was set." -ForegroundColor Red
  return
}
$env:DATABASE_URL = $value
Write-Host "DATABASE_URL is set for this window only. Close the window when you are done." -ForegroundColor Green
