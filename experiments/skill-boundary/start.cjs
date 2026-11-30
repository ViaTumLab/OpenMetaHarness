const http=require('node:http'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'yan-skill-demo-'));
process.on('exit',()=>fs.rmSync(root,{recursive:true,force:true}));
const {report,decide}=require('./demo.cjs').makeDemo(root);
fs.writeFileSync(path.join(__dirname,'results.json'),JSON.stringify(report,null,2)+'\n');
console.table(report.groups.map(({correctUse,misuse,fixed})=>({correctUse,misuse,fixed})));
if(!process.argv.includes('--evaluate')){
  const server=http.createServer((req,res)=>{
    const url=new URL(req.url,'http://localhost');
    res.setHeader('Cache-Control','no-store');
    if(url.pathname==='/'){res.setHeader('Content-Type','text/html; charset=utf-8');return res.end(fs.readFileSync(path.join(__dirname,'index.html')));}
    res.setHeader('Content-Type','application/json; charset=utf-8');
    if(url.pathname==='/report')return res.end(JSON.stringify(report));
    if(url.pathname==='/preview'){
      const q=(url.searchParams.get('q')||'').trim();
      if(q && q.length<=2000)return res.end(JSON.stringify(report.groups.map((_,i)=>decide(q,i))));
      res.statusCode=400;return res.end('{}');
    }
    res.statusCode=404;res.end('{}');
  });
  server.listen(Number(process.env.PORT||4178),'127.0.0.1',()=>console.log('打开 http://127.0.0.1:'+server.address().port));
  for(const signal of ['SIGINT','SIGTERM'])process.once(signal,()=>server.close(()=>process.exit()));
}

