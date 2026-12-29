import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { collectSource, auditBytes, hash, readTar } from './lib/release-files.mjs';
import { checkPackageBoundaries, checkExportList, checkInstallContents } from './lib/package-boundaries.mjs';
import { ACCEPTANCE_REPORTS, buildRecordedAcceptance } from './lib/recorded-acceptance.mjs';
const root=fileURLToPath(new URL('../',import.meta.url));
const fail=()=>{throw Error('release_check_failed');};
export async function checkRelease(directory=root) {
  const pkg=JSON.parse(await fs.readFile(path.join(directory,'package.json'),'utf8'));
  const lock=JSON.parse(await fs.readFile(path.join(directory,'package-lock.json'),'utf8'));
  if(pkg.name!=='imapy-service'||pkg.private!==true||pkg.bin['ima-local']!=='bin/ima.mjs'||pkg.bin.imapy!=='bin/imapy.mjs'
    ||['preinstall','install','postinstall','prepare'].some(name=>Object.hasOwn(pkg.scripts,name))
    ||lock.name!==pkg.name||lock.version!==pkg.version||lock.packages[''].version!==pkg.version)fail();
  createRequire(import.meta.url)('../packages/ima-service/scripts/release-version.cjs').validateReleaseVersion('v'+pkg.version,pkg.version);
  const policy=JSON.parse(await fs.readFile(path.join(directory,'release/source-policy.json'),'utf8'));
  const boundaries=[...(await checkPackageBoundaries(directory)).problems,...await checkExportList(directory,policy)];
  if(boundaries.length)throw Error('release_package_boundary:'+boundaries[0]);
  const source=await collectSource(directory);
  for(const name of ['ima-core','ima-login','ima-runtime','ima-agent','ima-dispatch','ima-service'])if(JSON.parse(await fs.readFile(path.join(directory,'packages',name,'package.json'))).version!==pkg.version)fail();
  const build=JSON.parse(await fs.readFile(path.join(directory,'dist/build.json')));
  if(build.version!==pkg.version||build.providerRequired!==false||build.containsUserState!==false)fail();
  for(const item of [...build.sourceFiles,...build.outputs,build.notices])if(hash(await fs.readFile(path.join(directory,item.file)))!==item.sha256)fail();
  const report=JSON.parse(await fs.readFile(path.join(directory,'artifacts/package-report.json')));
  const archive=await fs.readFile(path.join(directory,'artifacts',report.filename));
  if(report.version!==pkg.version||report.filename!==`${pkg.name}-${pkg.version}.tgz`||report.sha256!==hash(archive))fail();
  const service='packages/ima-service';
  const serviceLock=JSON.parse(await fs.readFile(path.join(directory,service,'package-lock.json')));
  const dependencies=Object.entries(serviceLock.packages)
    .filter(([name,value])=>name&&name.startsWith('node_modules/')&&!value.dev&&!value.optional)
    .map(([name,value])=>[service+'/'+name,value.version]);
  const dependencyMember=file=>dependencies.some(([name])=>file.startsWith(name+'/')&&!file.slice(name.length+1).includes('node_modules/'));
  const members=readTar(archive,'package',(file,bytes)=>{if(!dependencyMember(file))auditBytes(file,bytes);});
  const expected=new Map(report.files.map(f=>[f.path,f]));
  const actual=new Map(members.map(file=>[file.file,file]));
  const metadata=file=>JSON.parse(actual.get(file)?.bytes.toString('utf8')||'null');
  const standalone=metadata('standalone.json'), descriptor=metadata('module.json');
  if(standalone?.name!==pkg.name||standalone.version!==pkg.version||standalone.schemaVersion!==1||standalone.withDependencies!==true
    || Object.keys(standalone.files).length!==members.length-1||descriptor?.name!==pkg.name||descriptor.version!==pkg.version
    || actual.get(descriptor.entry[1])===undefined||descriptor.actions.install.programSetup!==undefined)fail();
  for(const [name,version] of dependencies)if(metadata(name+'/package.json')?.version!==version)fail();
  if(members.length!==expected.size)fail();
  for(const m of members){if(!expected.has(m.file)||expected.get(m.file).size!==m.bytes.length)fail();
    if(m.file==='standalone.json')continue;
    if(standalone.files[m.file]!==m.sha256)fail();
    if(m.file==='module.json')continue;
    const allowed=pkg.files.some(f=>m.file===f||m.file.startsWith(f+'/'))||m.file==='package.json'
      ||m.file.startsWith('packages/ima-login/')||m.file.startsWith('packages/ima-dispatch/')
      ||m.file.startsWith(service+'/');
    if(!allowed||hash(await fs.readFile(path.join(directory,m.file)))!==m.sha256)fail();}
  const contents=checkInstallContents({packageMembers:members.map(m=>m.file),buildInputs:build.sourceFiles.map(f=>f.file),manifest:pkg});
  if(contents.length)throw Error('release_install_package:'+contents[0]);
  const acceptance=await buildRecordedAcceptance(file=>fs.readFile(path.join(directory,file)));
  if(acceptance.currentProfileValidated!==false||acceptance.candidateVersionValidated!==false)fail();
  const chat=JSON.parse(await fs.readFile(path.join(directory,'reports/public/chat-visibility.json')));
  if(chat.observedIndependentMcpTools!==11||chat.imaRequests!==0||chat.newReleaseInstalled!==false||chat.realAgentQuestionAcceptance!==false)fail();
  for(const name of ['README.md','CONTRIBUTING.md','docs/USAGE.md','docs/ACCEPTANCE.md','docs/KNOWN_LIMITATIONS.md','docs/PROVIDER_ADAPTER.md','docs/PRE_RELEASE.md','CHANGELOG.md']) {
    const text=await fs.readFile(path.join(directory,name),'utf8');
    for(const match of text.matchAll(/\]\(([^)#]+)(?:#[^)]*)?\)/gu)){
      const link=match[1];if(/^(?:https?:|mailto:)/u.test(link))continue;
      const target=path.posix.normalize(path.posix.join(path.posix.dirname(name),link));
      if(!source.some(e=>e.file===target))throw Error('release_document_link_missing:'+name);}
  }
  const value={schemaVersion:1,version:pkg.version,sourceFiles:source.length,packageFiles:members.length,
    packageSha256:hash(archive),publicHistoricalReports:Object.keys(ACCEPTANCE_REPORTS).length,chatVisibilityOnly:true,
    privacyChecks:'allowlist,UTF8,reviewed-artwork-digests,personal-path,credential-signatures,archive-members,public-evidence-schema',
    realImaRequests:0,productionChanged:false,githubWorkflow:'configured_not_remotely_run'};
  return {summary:value,source,members};
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))console.log(JSON.stringify((await checkRelease()).summary));
