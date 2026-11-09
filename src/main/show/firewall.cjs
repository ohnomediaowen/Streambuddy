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
# Block rules that name Cue Stream (older installs, other paths) also stop it.
$named = @(Get-NetFirewallRule -Direction Inbound -Action Block -Enabled True | Where-Object { $_.DisplayName -match 'cue ?stream|electron' } | ForEach-Object { [string]$_.DisplayName })
$ports = @(Get-NetFirewallRule -DisplayName 'Cue Stream remote ports' | Where-Object { [string]$_.Enabled -eq 'True' } | ForEach-Object { [string]$_.Profile })
# Antivirus suites (Norton, McAfee, Bitdefender, ESET, Kaspersky...) can take over the firewall; then Windows' rules don't decide.
$other = @(Get-CimInstance -Namespace root/SecurityCenter2 -ClassName FirewallProduct | Where-Object { $_.displayName -notmatch 'Windows' } | ForEach-Object { [string]$_.displayName })
$wf = @(Get-NetFirewallProfile | Where-Object { $_.Enabled } | ForEach-Object { [string]$_.Name })
ConvertTo-Json -Depth 4 -Compress -InputObject @{ allow = $allow; block = $block; named = $named; ports = $ports; other = $other; windowsOn = $wf; networks = $nets }`;
}

// ports: TCP ports to open as well (remote web port, phone cameras), so the rule holds even if
// Windows sees the app under a different path (updates, a portable copy).
function fixScript(exe, ports = []) {
  const tcp = [...new Set(ports.map(Number).filter((n) => n > 0 && n < 65536))];
  return `
$ErrorActionPreference = 'Stop'
Get-NetFirewallApplicationFilter -Program ${q(exe)} -ErrorAction SilentlyContinue | Get-NetFirewallRule -ErrorAction SilentlyContinue | Where-Object { [string]$_.Direction -eq 'Inbound' } | Remove-NetFirewallRule
Get-NetFirewallRule -Direction Inbound -Action Block -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -match 'cue ?stream|electron' } | Remove-NetFirewallRule
Get-NetFirewallRule -DisplayName 'Cue Stream remote ports' -ErrorAction SilentlyContinue | Remove-NetFirewallRule
New-NetFirewallRule -DisplayName 'Cue Stream' -Description 'Lets the Cue Stream iPad remote, phone cameras and Companion connect' -Direction Inbound -Action Allow -Program ${q(exe)} -Profile Any | Out-Null
${tcp.length ? `New-NetFirewallRule -DisplayName 'Cue Stream remote ports' -Description 'Cue Stream iPad remote and phone cameras' -Direction Inbound -Action Allow -Protocol TCP -LocalPort ${tcp.join(',')} -Profile Any | Out-Null` : ''}`;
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
    return { supported: true, allow: arr(j.allow), block: [...arr(j.block), ...arr(j.named)], ports: arr(j.ports), other: arr(j.other), windowsOn: arr(j.windowsOn), networks: arr(j.networks) };
  } catch { return { supported: true, error: r.err || 'Couldn’t read the firewall settings' }; }
}

async function fix(exe, { elevate = true, ports = [] } = {}) {
  const r = await powershell(elevate ? elevatedScript(fixScript(exe, ports)) : fixScript(exe, ports), 60000);
  if (!r.ok) return { ok: false, error: /cancel/i.test(r.err) ? 'Windows asked for permission and it wasn’t given.' : (r.err || 'Couldn’t change the firewall') };
  return { ok: true };
}

module.exports = { status, fix, statusScript, fixScript, elevatedScript };
