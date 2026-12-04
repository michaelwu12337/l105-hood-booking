import json, os, subprocess, sys
def run(*args): return subprocess.check_output(args,text=True)
data=json.loads(run('xcrun','simctl','list','devices','available','--json'))['devices']
devices=[d for k, group in sorted(data.items(),reverse=True) if 'iOS' in k for d in group if d['name'].startswith('iPhone')]
assert devices,'No iOS simulator runtime installed'
device=devices[0]
udid=device['udid']; print('Booting',device['name'],flush=True)
subprocess.run(['xcrun','simctl','boot',udid],check=True)
subprocess.run(['xcrun','simctl','bootstatus',udid,'-b'],check=True)
subprocess.run(['xcrun','simctl','spawn',udid,'defaults','write','com.apple.mobilesafari','AllowRemoteAutomation','-bool','YES'],check=True)
subprocess.run(['xcrun','simctl','spawn',udid,'defaults','write','com.apple.webinspectord','RemoteInspectorEnabled','-bool','YES'],check=True)
with open(os.environ['GITHUB_ENV'],'a') as out:out.write('IOS_SIMULATOR_UDID='+udid+'\n')
