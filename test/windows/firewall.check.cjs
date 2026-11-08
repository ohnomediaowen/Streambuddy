// Windows only (CI runs it on a Windows runner, which is an administrator): checks the firewall
// helper end to end against the real Windows Firewall with node.exe standing in for Cue Stream.
const assert = require('node:assert/strict');
const fw = require('../../src/main/show/firewall.cjs');
const { execFileSync } = require('node:child_process');

const ps = (s) => execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(s, 'utf16le').toString('base64')], { encoding: 'utf8' });

(async () => {
  const exe = process.execPath;
  // Every script parses as PowerShell.
  for (const [name, script] of Object.entries({ status: fw.statusScript(exe), fix: fw.fixScript(exe), elevated: fw.elevatedScript(fw.fixScript(exe)) })) {
    const b64 = Buffer.from(script, 'utf8').toString('base64');
    const out = ps(`$src = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}')); $t = $null; $e = $null; [void][System.Management.Automation.Language.Parser]::ParseInput($src, [ref]$t, [ref]$e); $e.Count`).trim();
    assert.equal(out, '0', `${name} script has PowerShell syntax errors`);
  }
  // What Cancel on Windows' first prompt leaves behind: a block rule for the app.
  ps(`New-NetFirewallRule -DisplayName 'cue stream test block' -Direction Inbound -Action Block -Program '${exe}' -Profile Public | Out-Null`);
  const before = await fw.status(exe);
  console.log('before', JSON.stringify(before));
  assert.ok(before.block.length >= 1, 'status should see the block rule');
  assert.ok(before.networks.length >= 1, 'status should list network profiles');
  const r = await fw.fix(exe, { elevate: false });
  assert.ok(r.ok, `fix failed: ${r.error}`);
  const after = await fw.status(exe);
  console.log('after', JSON.stringify(after));
  assert.equal(after.block.length, 0, 'block rules should be gone');
  assert.ok(after.allow.some((p) => /Any/.test(p)), 'an allow rule for every profile should exist');
  ps(`Get-NetFirewallApplicationFilter -Program '${exe}' | Get-NetFirewallRule | Remove-NetFirewallRule`);
  console.log('firewall helper OK');
})().catch((e) => { console.error(e); process.exit(1); });
