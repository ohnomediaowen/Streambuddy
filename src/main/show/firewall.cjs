'use strict';
// Windows Firewall for Cue Stream's network remotes (iPad, phone cameras, Companion).
// Windows blocks incoming connections unless the app is allowed. Clicking Cancel on Windows' first
// "allow access" prompt even adds rules that BLOCK the app, and block rules win over allow rules.
// status() reports what's there; fix() (one admin prompt) removes Cue Stream's inbound rules,
// block rules included, and adds one rule allowing it on every network type.
const { execFile } = require('node:child_process');

function powershell(script, timeout = 20000) {
  return new Promise((resolve) => {
    const enc = Buffer.from(script, 'utf16le').toString('base64');
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', enc], { windowsHide: true, timeout }, (err, stdout, stderr) => {
      resolve({ ok: !err, out: String(stdout || '').trim(), err: String(stderr || (err && err.message) || '').trim() });
    });
  });
}

const q = (s) => `'${String(s).replace(/'/g, "''")}'`;

function statusScript(exe) {
  return `
$ErrorActionPreference = 'SilentlyContinue'
$rules = @(Get-NetFirewallApplicationFilter -Program ${q(exe)} | Get-NetFirewallRule | Where-Object { [string]$_.Direction -eq 'Inbound' -and [string]$_.Enabled -eq 'True' })
$nets = @(Get-NetConnectionProfile | ForEach-Object { @{ name = [string]$_.Name; alias = [string]$_.InterfaceAlias; category = [string]$_.NetworkCategory } })
$allow = @($rules | Where-Object { [string]$_.Action -eq 'Allow' } | ForEach-Object { [string]$_.Profile })
$block = @($rules | Where-Object { [string]$_.Action -eq 'Block' } | ForEach-Object { [string]$_.Profile })
ConvertTo-Json -Depth 4 -Compress -InputObject @{ allow = $allow; block = $block; networks = $nets }`;
}

function fixScript(exe) {
  return `
$ErrorActionPreference = 'Stop'
Get-NetFirewallApplicationFilter -Program ${q(exe)} -ErrorAction SilentlyContinue | Get-NetFirewallRule -ErrorAction SilentlyContinue | Where-Object { [string]$_.Direction -eq 'Inbound' } | Remove-NetFirewallRule
New-NetFirewallRule -DisplayName 'Cue Stream' -Description 'Lets the Cue Stream iPad remote, phone cameras and Companion connect' -Direction Inbound -Action Allow -Program ${q(exe)} -Profile Any | Out-Null`;
}

// Runs fixScript as administrator: Windows shows its "allow changes" prompt once.
function elevatedScript(inner) {
  const enc = Buffer.from(inner, 'utf16le').toString('base64');
  return `try { $p = Start-Process powershell.exe -Verb RunAs -Wait -PassThru -WindowStyle Hidden -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-EncodedCommand','${enc}'; exit $p.ExitCode } catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }`;
}

async function status(exe) {
  const r = await powershell(statusScript(exe));
  try {
    const j = JSON.parse(r.out);
    const arr = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);
    return { supported: true, allow: arr(j.allow), block: arr(j.block), networks: arr(j.networks) };
  } catch { return { supported: true, error: r.err || 'Couldn’t read the firewall settings' }; }
}

async function fix(exe, { elevate = true } = {}) {
  const r = await powershell(elevate ? elevatedScript(fixScript(exe)) : fixScript(exe), 60000);
  if (!r.ok) return { ok: false, error: /cancel/i.test(r.err) ? 'Windows asked for permission and it wasn’t given.' : (r.err || 'Couldn’t change the firewall') };
  return { ok: true };
}

module.exports = { status, fix, statusScript, fixScript, elevatedScript };
