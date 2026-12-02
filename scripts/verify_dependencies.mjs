import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const config = JSON.parse(readFileSync(new URL('../build.json', import.meta.url), 'utf8'));
const app = resolve(process.argv[2]);
const req = createRequire(join(app, 'package.json'));
const installed = [];
function visit(modules) {
  for (const entry of readdirSync(modules, {withFileTypes:true})) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    if (entry.name.startsWith('@')) {
      for (const child of readdirSync(join(modules,entry.name), {withFileTypes:true})) if (child.isDirectory()) check(join(modules,entry.name,child.name));
    } else check(join(modules,entry.name));
  }
}
function check(dir) {
  const pkg = JSON.parse(readFileSync(join(dir,'package.json'),'utf8'));
  installed.push({dir,...pkg});
  try { visit(join(dir,'node_modules')); } catch(error) { if(error.code!=='ENOENT') throw error; }
}
visit(join(app,'node_modules'));
assert.equal(installed.filter(p=>p.name==='@deepseek-ai/cordis').length,1,'Exactly one physical Cordis required');
for(const [name,version] of [['@deepseek-ai/dsh',config.dsh],['@deepseek-ai/dsh-base',config.dsh],['@deepseek-harness-tui/dsh-tui',config.tui],[config.reviewerPackage,config.reviewer]]) {
  assert.equal(req(`${name}/package.json`).version,version,name);
}
await import(pathToFileURL(req.resolve('@deepseek-ai/dsh-app-boot')));
const tuiManifest = req.resolve('@deepseek-harness-tui/dsh-tui/package.json');
const tuiPackage = req(tuiManifest);
const tuiEntry = join(dirname(tuiManifest),tuiPackage.exports['.'].import);
await import(pathToFileURL(tuiEntry));
await import(pathToFileURL(req.resolve(config.reviewerPackage)));
const tui = createRequire(tuiManifest);
const reviewer = createRequire(req.resolve(config.reviewerPackage));
assert.equal(reviewer.resolve('react'),tui.resolve('react'),'Reviewer shares host React');
// Chimney ships its own Ink renderer through this public host module; it does
// not install an unrelated bare `ink` package.
const ui = await import(pathToFileURL(join(dirname(req.resolve('@deepseek-harness-tui/dsh-tui/package.json')),'lib/types/ui.js')));
assert.equal(typeof ui.renderSync,'function','Chimney host Ink renderer');
const boot = createRequire(req.resolve('@deepseek-ai/dsh-app-boot'));
const resolver = boot.resolve('resolve.exports').replace(/index\.js$/, 'index.mjs');
assert.equal(typeof (await import(pathToFileURL(resolver))).imports,'function','Exact boot-resolved ESM resolver must export imports');
const pty=req('node-pty');assert.equal(typeof pty.spawn,'function');
const koffi=req('koffi');assert.equal(typeof koffi.load,'function');
await req('sharp')({create:{width:1,height:1,channels:3,background:'black'}}).png().toBuffer();
const workspace=[];
for(const pkg of installed) for(const [name,spec] of Object.entries(pkg.dependencies??{})) if(spec.startsWith('workspace:')) {
  const peer = createRequire(join(pkg.dir,'package.json'));
  const resolved = peer.resolve(name);
  assert(resolved.startsWith(join(app,'node_modules/@deepseek-harness-tui/dsh-tui/node_modules/')),name);
  workspace.push({from:pkg.name,name,spec,resolved});
}
assert.equal(workspace.length,10,'All ten unchanged Chimney workspace references resolve natively');
process.stdout.write(JSON.stringify({ok:true,packages:installed.length,cordisPhysicalInstallations:1,dshVersion:config.dsh,tuiVersion:config.tui,reviewerVersion:config.reviewer,workspaceReferences:workspace.length,nativeModules:['node-pty','koffi','sharp']})+'\n');
