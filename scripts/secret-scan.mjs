import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
const rule=/(?:sk-ant-(?:api03|usr|sid01)-[A-Za-z0-9_-]{32,}|sb_secret_[A-Za-z0-9_-]{20,}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----)/;
const files=execFileSync('git',['ls-files','-z'],{encoding:'utf8'}).split('\0').filter(Boolean);
let failed=false;
for(const file of files){if(fs.existsSync(file)&&rule.test(fs.readFileSync(file,'utf8'))){console.error('Possible secret in tracked file: '+file);failed=true;}}
if(failed)process.exit(1);console.log('Tracked files contain no recognized private key pattern.');
