import fs from 'node:fs';
let f='src/autopilot.ts', s=fs.readFileSync(f,'utf8');
s=s.replace("${stage}: ${outcome}`);","${stage}: ${outcome}${typeof extra.reason === 'string' ? ` (${extra.reason.slice(0, 300)})` : ''}`);");
fs.writeFileSync(f,s);
