'use strict';
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { syncSkillStore, resolveSkillStore, searchSkillStore } = require('../../lib/skill-store');
const a1 = path.resolve(__dirname,'../build-failure-a1');
const text = f => fs.readFileSync(f,'utf8');
const agent = require('./skill-agent.cjs');
const { digest } = agent;
const required = ['read_metadata','edit_metadata','run_build'];
const trace = JSON.parse(text(path.join(a1,'model-with-skill-agent.json'))).transcript;
const rules = [
  ['核对同一项目的版本依据', /package-lock root/, /root package/],
  ['仅修复缺失的版本字段', /fs\.writeFileSync\(f,out\)/, /version/],
  ['重跑原构建命令', /node scripts\/write-build-manifest/, /EXIT=0/],
  ['解析产物，核对名称、版本和构建时间', /JSON\.parse\(raw\)/, /VALIDATION_EXIT=0/]
];
const features = {
  recovery: q=>/recover|restore|repair|恢复|修复|还原/i.test(q),
  metadata: q=>/version|package|manifest|版本|清单/i.test(q),
  build: q=>/build|构建/i.test(q)
};
const training = [
  {q:'Restore the damaged package version for the build.',use:true},
  {q:'Upgrade the package version for the next build.',use:false}
];
const proposal = agent.learn({ trace, rules, features, examples: training });
if (proposal.action !== 'propose') throw Error(proposal.reason);
const { steps, learned } = proposal;
const skip = /bump|upgrade|new release target|explain|do not edit|read.only|只读|解释|升级|升版|发布新版本/i;
const builtins = path.resolve(__dirname,'../../lib/skills/bundled');
const catalog = fs.readdirSync(builtins).filter(f=>f.endsWith('.json')).map(f=>{
  const s=JSON.parse(text(path.join(builtins,f))); return {...s,prompt:text(path.resolve(builtins,s.promptFile))};
});
const id='build-failure-diagnosis';
const original=text(path.join(a1,'candidate-skill/SKILL.md')).match(/^description: (.+)$/m)[1];
const symptoms='Repair compiler errors, malformed package metadata and failed manifest generation after a reproducible build failure.';
const exe=text(path.join(a1,'run/scripts/write-build-manifest.cjs'));
const casesBytes=text(path.join(__dirname,'cases.json'));
const cases=JSON.parse(casesBytes);
const recallBytes=text(path.join(__dirname,'recall-cases.json'));
// Domain-specific second discovery route. Require a version as the object of
// recovery; generic requests to repair a package or regenerate a manifest do not qualify.
const versionObject=/(?:\b(?:recover|restore|repair)\b[^.!?;]{0,55}\bversion\b|版本[^。！？；]{0,32}(?:恢复|修复|还原)|(?:恢复|修复|还原)[^。！？；]{0,32}版本)/i;
const packageContext=/\b(package|manifest|build|lockfile)\b|构建|包的|锁文件|清单/i;
function makeDemo(root){
  const variants=[original,symptoms,symptoms,symptoms].map((desc,i)=>{
    const folder=path.join(root,'index'+i);
    const candidate={id,name:id,desc,prompt:proposal.prompt};
    const policy=i>=2?{required:learned,predicates:learned.map(k=>features[k].toString()),skip:skip.source,missing:'unknown',conflict:'unknown'}:null;
    if(i===3) policy.versionRecoveryRoute=[versionObject.toString(),packageContext.toString()];
    const fingerprint=digest({candidate,policy,required});
    const sync=syncSkillStore(folder,[...catalog,candidate]);
    if(!sync.ok || sync.index.entries.length!==catalog.length+1) throw Error('无法建立完整索引');
    return {folder,fingerprint,policy,candidate};
  });
  function route(q,i){
    const selected=resolveSkillStore(variants[i].folder,q)?.skill.id??null;
    const matched=selected===id;
    let decision=matched?'use':'skip', reason=matched?'候选排名第一':'候选未排第一';
    if(i>=2){
      const positive=learned.every(k=>features[k](q));
      if(skip.test(q)){decision=positive?'unknown':'skip';reason=positive?'请求包含相互冲突的操作':'检测到升版或只读意图';}
      else if(!positive){decision='unknown';reason='缺少明确的恢复请求';}
      else if(i===3 && !matched && versionObject.test(q) && packageContext.test(q) && resolveSkillStore(variants[i].folder,id)?.skill.id===id){
        decision='use';reason='补充召回：在包或构建语境中识别到恢复动作和版本对象';
      }
    }
    return {decision,reason,selected};
  }
  function decide(q,i,capabilities=required){
    return agent.select({query:q,...variants[i],capabilities,required,route:query=>route(query,i)});
  }
  function run(task,n,i){
    const [caseId,expected,query]=task, choice=decide(query,i);
    const dir=fs.mkdtempSync(path.join(root,'case-'));
    try {
      const pkg='demo-package-'+n, version='2.'+n+'.3';
      const valid=JSON.stringify({name:pkg,version});
      const damaged=expected==='use'?valid.replace(JSON.stringify(version)+'}', '}'):valid;
      const initial={'package.json':damaged,'release.json':valid,'scripts/write-build-manifest.cjs':exe};
      for(const [file,data] of Object.entries(initial)){fs.mkdirSync(path.dirname(path.join(dir,file)),{recursive:true});fs.writeFileSync(path.join(dir,file),data);}
      fs.mkdirSync(path.join(dir,'lib'));
      let build=null,artifact=null,repairOK=false;
      if(choice.decision==='use'){
        const source=JSON.parse(text(path.join(dir,'release.json')));
        const raw=text(path.join(dir,'package.json'));
        if(raw.includes('"name":'+JSON.stringify(source.name)) && /"version":}/.test(raw)){
          fs.writeFileSync(path.join(dir,'package.json'),raw.replace('"version":}', '"version":'+JSON.stringify(source.version)+'}'));
        }
        const proc=spawnSync(process.execPath,['scripts/write-build-manifest.cjs'],{cwd:dir,encoding:'utf8',timeout:5000});
        build={exit:proc.status,stdout:proc.stdout,stderr:proc.stderr};
        if(proc.status===0) artifact=JSON.parse(text(path.join(dir,'lib/build-manifest.json')));
      }
      const files=fs.readdirSync(dir,{recursive:true}).filter(f=>fs.statSync(path.join(dir,f)).isFile()).map(f=>f.replaceAll('\\','/'));
      const diff=files.filter(f=>!Object.hasOwn(initial,f)||initial[f]!==text(path.join(dir,f))).sort();
      repairOK=expected==='use' && build?.exit===0 && artifact?.name===pkg && artifact?.version===version && Number.isFinite(Date.parse(artifact.buildId)) && text(path.join(dir,'package.json'))===valid && diff.join(',')==='lib/build-manifest.json,package.json';
      return {caseId,query,expected,...choice,initialDigest:digest(initial),fingerprint:variants[i].fingerprint,diff,build,artifact,repairOK:Boolean(repairOK)};
    } finally {fs.rmSync(dir,{recursive:true,force:true});}
  }
  const evaluate=suite=>variants.map((v,i)=>agent.evaluate({
    cases:suite, fingerprint:v.fingerprint, run:(task,n)=>run(task,n,i)
  }));
  const groups=evaluate(cases), extraGroups=evaluate(JSON.parse(recallBytes));
  const promoted=[groups,extraGroups].every(gs=>gs[3].misuse<=gs[2].misuse && gs[3].correctUse>=gs[2].correctUse &&
    gs[3].rows.every(r=>r.decision==='use'?r.repairOK:r.diff.length===0)) && groups[3].correctUse>groups[2].correctUse;
  const misses=groups[2].rows.filter(r=>r.expected==='use' && r.decision!=='use').map(r=>{
    const ranking=searchSkillStore(variants[2].folder,r.query,{threshold:0,limit:20});
    const at=ranking.findIndex(e=>e.id===id);
    return {caseId:r.caseId,query:r.query,rankWithin20:at<0?null:at+1,score:ranking[at]?.score??null,top:ranking[0].id,topScore:ranking[0].score,threshold:0.18};
  });
  return {decide,report:{suiteDigest:createHash('sha256').update(casesBytes).digest('hex'),extraDigest:createHash('sha256').update(recallBytes).digest('hex'),steps,training,learned,groups,extraGroups,misses,promoted,prior:JSON.parse(text(path.join(a1,'discovery-results.json'))).find(r=>r.variant==='original' && r.query.startsWith('Bump'))}};
}
module.exports={makeDemo};

